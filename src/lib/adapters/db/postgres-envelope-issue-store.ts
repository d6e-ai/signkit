import postgres from 'postgres';
import { sentAuditDocuments } from '$lib/application/documents/sent-document-pdf';
import { validStoredIssueReceipt } from '$lib/domain/commands/issue';
import type { Envelope, Recipient } from '$lib/domain/envelope';
import type {
	EnvelopeIssueStore,
	IssueAuditHead,
	IssueCommandKey,
	IssuePreparation,
	PublishIssuedEnvelopeCommand,
	PublishIssuedEnvelopeResult,
	PublishedIssuedEnvelope
} from '$lib/ports/envelope-issue-store';
import { PostgresEnvelopeStore } from './postgres-envelope-store';

type Sql = ReturnType<typeof postgres> | postgres.TransactionSql;

class IssuePublicationIntegrityError extends Error {
	constructor() {
		super('Issue publication integrity check failed');
		this.name = 'IssuePublicationIntegrityError';
	}
}

interface AuditHeadRow {
	id: string;
	sequence: number | string;
	eventHash: string;
	eventType: string;
}

interface FieldCountRow {
	count: number | string;
}

interface IssueCommandRow {
	envelopeId: string;
	actorType: string;
	actorId: string;
	requestHash: string;
	expectedGeneration: number;
	commitSha: string;
	documentSetHash: string;
	documentCount: number;
	sentDocumentsJson: string;
	recipientCount: number;
	recipientsJson: string;
	issuedAt: Date | string;
	previousAuditHash: string;
	issueAuditEventId: string;
	issueAuditSequence: number | string;
	issueAuditEventHash: string;
	issueAuditPayloadJson: string;
	completedAuditEventId: string;
	completedAuditSequence: number | string;
	completedAuditEventHash: string;
	completedAuditPayloadJson: string;
	issueEvidenceEventId: string | null;
	issueEvidenceEnvelopeId: string | null;
	issueEvidenceSequence: number | string | null;
	issueEvidenceEventType: string | null;
	issueEvidenceActorType: string | null;
	issueEvidenceActorId: string | null;
	issueEvidencePayloadJson: string | null;
	issueEvidencePreviousHash: string | null;
	issueEvidenceEventHash: string | null;
	issueEvidenceOccurredAt: Date | string | null;
	completedEvidenceEventId: string | null;
	completedEvidenceEnvelopeId: string | null;
	completedEvidenceSequence: number | string | null;
	completedEvidenceEventType: string | null;
	completedEvidenceActorType: string | null;
	completedEvidenceActorId: string | null;
	completedEvidencePayloadJson: string | null;
	completedEvidencePreviousHash: string | null;
	completedEvidenceEventHash: string | null;
	completedEvidenceOccurredAt: Date | string | null;
}

export class PostgresEnvelopeIssueStore implements EnvelopeIssueStore {
	readonly #sql: ReturnType<typeof postgres>;
	readonly #envelopes: PostgresEnvelopeStore;

	constructor(sql: ReturnType<typeof postgres>) {
		this.#sql = sql;
		this.#envelopes = new PostgresEnvelopeStore(sql);
	}

	async prepareIssue(key: IssueCommandKey, expectedGeneration: number): Promise<IssuePreparation> {
		const replay: IssuePreparation | null = await this.#resolveCommand(this.#sql, key);
		if (replay !== null) return replay;

		const envelope: Envelope | null = await this.#envelopes.findEnvelope(key.envelopeId);
		if (envelope === null) return { outcome: 'not_found' };
		if (envelope.status !== 'draft') return { outcome: 'immutable' };
		if (envelope.repositoryHead === null || envelope.repositoryGeneration < 1) {
			return { outcome: 'empty_draft' };
		}
		if (envelope.repositoryGeneration !== expectedGeneration) {
			return { outcome: 'generation_conflict' };
		}
		if (envelope.sentCommitSha !== null) return { outcome: 'integrity_error' };

		const fieldCount: number = await this.#countFields(this.#sql, key.envelopeId);
		if (fieldCount > 0) return { outcome: 'fields_present' };

		const auditHead: IssueAuditHead | null = await this.#readAuditHead(this.#sql, key.envelopeId);
		if (auditHead === null) return { outcome: 'integrity_error' };

		return { outcome: 'ready', envelope, auditHead };
	}

	async publishIssue(command: PublishIssuedEnvelopeCommand): Promise<PublishIssuedEnvelopeResult> {
		const replay: Exclude<IssuePreparation, { outcome: 'ready' }> | null =
			await this.#resolveCommand(this.#sql, command);
		if (replay !== null) return replay;

		try {
			return await this.#sql.begin(async (transaction): Promise<PublishIssuedEnvelopeResult> => {
				const envelopeRows = await transaction<
					{
						status: string;
						repositoryGeneration: number;
						repositoryHead: string | null;
						sentCommitSha: string | null;
					}[]
				>`
					SELECT status, repository_generation AS "repositoryGeneration",
						repository_head AS "repositoryHead", sent_commit_sha AS "sentCommitSha"
					FROM envelope
					WHERE id = ${command.envelopeId}
					FOR UPDATE`;
				if (envelopeRows.length === 0) return { outcome: 'not_found' };

				const raced: Exclude<IssuePreparation, { outcome: 'ready' }> | null =
					await this.#resolveCommand(transaction, command);
				if (raced !== null) return raced;

				const envelope = envelopeRows[0];
				if (envelope.status !== 'draft') return { outcome: 'immutable' };
				if (envelope.repositoryHead === null || envelope.repositoryGeneration < 1) {
					return { outcome: 'empty_draft' };
				}
				if (envelope.repositoryGeneration !== command.expectedGeneration) {
					return { outcome: 'generation_conflict' };
				}
				if (envelope.repositoryHead !== command.commitSha || envelope.sentCommitSha !== null) {
					return { outcome: 'integrity_error' };
				}

				const fieldCount: number = await this.#countFields(transaction, command.envelopeId);
				if (fieldCount > 0) return { outcome: 'fields_present' };

				if (
					command.recipients.length > 50 ||
					command.recipients.some(
						(recipient: Recipient): boolean =>
							recipient.envelopeId !== command.envelopeId ||
							recipient.role !== 'cc' ||
							recipient.status !== 'pending' ||
							recipient.routingOrder !== 1
					)
				) {
					return { outcome: 'integrity_error' };
				}

				const auditHead: IssueAuditHead | null = await this.#readAuditHead(
					transaction,
					command.envelopeId
				);
				if (auditHead === null) return { outcome: 'integrity_error' };
				if (
					auditHead.sequence !== command.expectedAuditSequence ||
					auditHead.eventHash !== command.previousAuditHash
				) {
					return { outcome: 'audit_conflict' };
				}

				await transaction`DELETE FROM recipient WHERE envelope_id = ${command.envelopeId}`;

				for (const recipient of command.recipients) {
					await transaction`
						INSERT INTO recipient (
							id, envelope_id, email, name, role, locale, routing_order, status,
							created_at, updated_at, signature_display_name, signer_change_allowed
						) VALUES (
							${recipient.id}, ${command.envelopeId}, ${recipient.email}, ${recipient.name},
							${recipient.role}, ${recipient.locale}, ${recipient.routingOrder}, ${recipient.status},
							${command.issuedAt}, ${command.issuedAt}, NULL, FALSE
						)`;
				}

				for (const document of command.sentDocumentSet.documents) {
					await transaction`
						INSERT INTO envelope_sent_document (
							envelope_id, commit_sha, document_id, position, kind, title,
							object_key, sha256, byte_size, page_count, page_width, page_height, created_at
						) VALUES (
							${command.envelopeId}, ${command.commitSha}, ${document.documentId},
							${document.position}, ${document.kind}, ${document.title},
							${document.objectKey}, ${document.sha256}, ${document.byteSize},
							${document.pageCount}, ${document.pageWidth}, ${document.pageHeight},
							${command.issuedAt}
						)
						ON CONFLICT (envelope_id, commit_sha, document_id) DO NOTHING`;
				}

				const sentDocumentCountRows = await transaction<FieldCountRow[]>`
					SELECT COUNT(*)::int AS count FROM envelope_sent_document
					WHERE envelope_id = ${command.envelopeId} AND commit_sha = ${command.commitSha}`;
				if (
					Number(sentDocumentCountRows[0]?.count ?? 0) !== command.sentDocumentSet.documentCount
				) {
					throw new IssuePublicationIntegrityError();
				}

				await transaction`
					INSERT INTO envelope_sent_document_set (
						envelope_id, commit_sha, document_set_hash, document_count, created_at
					) VALUES (
						${command.envelopeId}, ${command.commitSha},
						${command.sentDocumentSet.documentSetHash}, ${command.sentDocumentSet.documentCount},
						${command.issuedAt}
					)`;

				const updatedEnvelopeRows = await transaction<{ id: string }[]>`
					UPDATE envelope
					SET status = 'completed',
						sent_commit_sha = ${command.commitSha},
						updated_at = ${command.issuedAt}
					WHERE id = ${command.envelopeId}
						AND status = 'draft'
						AND sent_commit_sha IS NULL
						AND repository_generation = ${command.expectedGeneration}
						AND repository_head = ${command.commitSha}
					RETURNING id`;
				if (updatedEnvelopeRows.length !== 1) {
					throw new IssuePublicationIntegrityError();
				}

				await transaction`
					INSERT INTO audit_event (
						id, envelope_id, sequence, event_type, actor_type,
						actor_id, payload_json, previous_hash, event_hash, occurred_at, hash_version
					) VALUES (
						${command.issueAuditEventId}, ${command.envelopeId},
						${command.expectedAuditSequence + 1}, 'envelope.issued',
						${command.actorType}, ${command.actorId},
						${command.issueAuditPayloadJson}, ${command.previousAuditHash},
						${command.issueAuditEventHash}, ${command.issuedAt}, 3
					)`;

				await transaction`
					INSERT INTO audit_event (
						id, envelope_id, sequence, event_type, actor_type,
						actor_id, payload_json, previous_hash, event_hash, occurred_at, hash_version
					) VALUES (
						${command.completedAuditEventId}, ${command.envelopeId},
						${command.expectedAuditSequence + 2}, 'envelope.completed',
						${command.actorType}, ${command.actorId},
						${command.completedAuditPayloadJson}, ${command.issueAuditEventHash},
						${command.completedAuditEventHash}, ${command.issuedAt}, 3
					)`;

				const sentDocumentsJson: string = JSON.stringify(
					sentAuditDocuments(command.sentDocumentSet.documents)
				);
				const recipientsJson: string = JSON.stringify(command.recipients);

				await transaction`
					INSERT INTO envelope_issue_command (
						envelope_id, actor_type, actor_id, idempotency_key, request_hash,
						expected_generation, commit_sha, document_set_hash, document_count,
						sent_documents_json, recipient_count, recipients_json, issued_at,
						previous_audit_hash,
						issue_audit_event_id, issue_audit_sequence, issue_audit_event_hash, issue_audit_payload_json,
						completed_audit_event_id, completed_audit_sequence, completed_audit_event_hash, completed_audit_payload_json
					) VALUES (
						${command.envelopeId}, ${command.actorType}, ${command.actorId},
						${command.idempotencyKey}, ${command.requestFingerprint},
						${command.expectedGeneration}, ${command.commitSha},
						${command.sentDocumentSet.documentSetHash}, ${command.sentDocumentSet.documentCount},
						${sentDocumentsJson}, ${command.recipients.length}, ${recipientsJson},
						${command.issuedAt}, ${command.previousAuditHash},
						${command.issueAuditEventId}, ${command.expectedAuditSequence + 1},
						${command.issueAuditEventHash}, ${command.issueAuditPayloadJson},
						${command.completedAuditEventId}, ${command.expectedAuditSequence + 2},
						${command.completedAuditEventHash}, ${command.completedAuditPayloadJson}
					)`;

				return { outcome: 'published', result: resultFromCommand(command) };
			});
		} catch (error: unknown) {
			if (error instanceof IssuePublicationIntegrityError) {
				return { outcome: 'integrity_error' };
			}
			if (isUniqueViolation(error)) {
				const raced: Exclude<IssuePreparation, { outcome: 'ready' }> | null =
					await this.#resolveCommand(this.#sql, command);
				if (raced !== null) return raced;
				const classified: IssuePreparation = await this.prepareIssue(
					command,
					command.expectedGeneration
				);
				if (classified.outcome !== 'ready') return publishFromPreparation(classified);
				if (
					classified.auditHead.sequence !== command.expectedAuditSequence ||
					classified.auditHead.eventHash !== command.previousAuditHash
				) {
					return { outcome: 'audit_conflict' };
				}
				if (classified.envelope.repositoryHead !== command.commitSha) {
					return { outcome: 'integrity_error' };
				}
			}
			throw error;
		}
	}

	async #resolveCommand(
		sql: Sql,
		key: IssueCommandKey
	): Promise<Exclude<IssuePreparation, { outcome: 'ready' }> | null> {
		const rows = await sql<IssueCommandRow[]>`
			SELECT
				command.envelope_id AS "envelopeId",
				command.actor_type AS "actorType",
				command.actor_id AS "actorId",
				command.request_hash AS "requestHash",
				command.expected_generation AS "expectedGeneration",
				command.commit_sha AS "commitSha",
				command.document_set_hash AS "documentSetHash",
				command.document_count AS "documentCount",
				command.sent_documents_json AS "sentDocumentsJson",
				command.recipient_count AS "recipientCount",
				command.recipients_json AS "recipientsJson",
				command.issued_at AS "issuedAt",
				command.previous_audit_hash AS "previousAuditHash",
				command.issue_audit_event_id AS "issueAuditEventId",
				command.issue_audit_sequence AS "issueAuditSequence",
				command.issue_audit_event_hash AS "issueAuditEventHash",
				command.issue_audit_payload_json AS "issueAuditPayloadJson",
				command.completed_audit_event_id AS "completedAuditEventId",
				command.completed_audit_sequence AS "completedAuditSequence",
				command.completed_audit_event_hash AS "completedAuditEventHash",
				command.completed_audit_payload_json AS "completedAuditPayloadJson",
				issue_ev.id AS "issueEvidenceEventId",
				issue_ev.envelope_id AS "issueEvidenceEnvelopeId",
				issue_ev.sequence AS "issueEvidenceSequence",
				issue_ev.event_type AS "issueEvidenceEventType",
				issue_ev.actor_type AS "issueEvidenceActorType",
				issue_ev.actor_id AS "issueEvidenceActorId",
				issue_ev.payload_json AS "issueEvidencePayloadJson",
				issue_ev.previous_hash AS "issueEvidencePreviousHash",
				issue_ev.event_hash AS "issueEvidenceEventHash",
				issue_ev.occurred_at AS "issueEvidenceOccurredAt",
				comp_ev.id AS "completedEvidenceEventId",
				comp_ev.envelope_id AS "completedEvidenceEnvelopeId",
				comp_ev.sequence AS "completedEvidenceSequence",
				comp_ev.event_type AS "completedEvidenceEventType",
				comp_ev.actor_type AS "completedEvidenceActorType",
				comp_ev.actor_id AS "completedEvidenceActorId",
				comp_ev.payload_json AS "completedEvidencePayloadJson",
				comp_ev.previous_hash AS "completedEvidencePreviousHash",
				comp_ev.event_hash AS "completedEvidenceEventHash",
				comp_ev.occurred_at AS "completedEvidenceOccurredAt"
			FROM envelope_issue_command command
			LEFT JOIN audit_event issue_ev ON issue_ev.id = command.issue_audit_event_id
			LEFT JOIN audit_event comp_ev ON comp_ev.id = command.completed_audit_event_id
			WHERE command.actor_type = ${key.actorType}
				AND command.actor_id = ${key.actorId}
				AND command.idempotency_key = ${key.idempotencyKey}
			LIMIT 1`;
		const row: IssueCommandRow | undefined = rows[0];
		if (row === undefined) return null;
		if (row.envelopeId !== key.envelopeId || row.requestHash !== key.requestFingerprint) {
			return { outcome: 'idempotency_conflict' };
		}
		if (!validAuditEvidence(row)) return { outcome: 'integrity_error' };
		const recipients: readonly Recipient[] | null = parseRecipients(row.recipientsJson);
		if (recipients === null || recipients.length !== row.recipientCount) {
			return { outcome: 'integrity_error' };
		}
		const issuedAt: string = toIsoTimestamp(row.issuedAt);
		const validReceipt: boolean = await validStoredIssueReceipt(
			{
				envelopeId: row.envelopeId,
				expectedGeneration: row.expectedGeneration,
				commitSha: row.commitSha,
				documentSetHash: row.documentSetHash,
				documentCount: row.documentCount,
				sentDocumentsJson: row.sentDocumentsJson,
				requestHash: row.requestHash,
				issuedAt,
				issueAuditEventId: row.issueAuditEventId,
				issueAuditPayloadJson: row.issueAuditPayloadJson,
				completedAuditPayloadJson: row.completedAuditPayloadJson
			},
			recipients
		);
		if (!validReceipt) return { outcome: 'integrity_error' };
		return {
			outcome: 'replayed',
			result: {
				envelopeId: row.envelopeId,
				status: 'completed',
				generation: row.expectedGeneration,
				commitSha: row.commitSha,
				documentSetHash: row.documentSetHash,
				recipients,
				completedAt: issuedAt,
				issueAuditEventId: row.issueAuditEventId,
				completedAuditEventId: row.completedAuditEventId
			}
		};
	}

	async #countFields(sql: Sql, envelopeId: string): Promise<number> {
		const rows = await sql<FieldCountRow[]>`
			SELECT COUNT(*)::int AS count FROM envelope_field WHERE envelope_id = ${envelopeId}`;
		return Number(rows[0]?.count ?? 0);
	}

	async #readAuditHead(sql: Sql, envelopeId: string): Promise<IssueAuditHead | null> {
		const rows = await sql<AuditHeadRow[]>`
			SELECT id, sequence, event_hash AS "eventHash", event_type AS "eventType"
			FROM audit_event
			WHERE envelope_id = ${envelopeId}
			ORDER BY sequence DESC
			LIMIT 1`;
		const row: AuditHeadRow | undefined = rows[0];
		if (row === undefined) return null;
		const sequence: number = Number(row.sequence);
		if (!Number.isSafeInteger(sequence) || sequence < 1 || row.eventHash.length === 0) return null;
		return {
			eventId: row.id,
			eventType: row.eventType,
			sequence,
			eventHash: row.eventHash
		};
	}
}

function validAuditEvidence(row: IssueCommandRow): boolean {
	const issuedAt: string = toIsoTimestamp(row.issuedAt);
	return (
		row.issueEvidenceEventId === row.issueAuditEventId &&
		row.issueEvidenceEnvelopeId === row.envelopeId &&
		Number(row.issueEvidenceSequence) === Number(row.issueAuditSequence) &&
		row.issueEvidenceEventType === 'envelope.issued' &&
		row.issueEvidenceActorType === row.actorType &&
		row.issueEvidenceActorId === row.actorId &&
		row.issueEvidencePayloadJson === row.issueAuditPayloadJson &&
		row.issueEvidencePreviousHash === row.previousAuditHash &&
		row.issueEvidenceEventHash === row.issueAuditEventHash &&
		row.issueEvidenceOccurredAt !== null &&
		toIsoTimestamp(row.issueEvidenceOccurredAt) === issuedAt &&
		row.completedEvidenceEventId === row.completedAuditEventId &&
		row.completedEvidenceEnvelopeId === row.envelopeId &&
		Number(row.completedEvidenceSequence) === Number(row.completedAuditSequence) &&
		row.completedEvidenceEventType === 'envelope.completed' &&
		row.completedEvidenceActorType === row.actorType &&
		row.completedEvidenceActorId === row.actorId &&
		row.completedEvidencePayloadJson === row.completedAuditPayloadJson &&
		row.completedEvidencePreviousHash === row.issueAuditEventHash &&
		row.completedEvidenceEventHash === row.completedAuditEventHash &&
		row.completedEvidenceOccurredAt !== null &&
		toIsoTimestamp(row.completedEvidenceOccurredAt) === issuedAt
	);
}

function toIsoTimestamp(value: Date | string): string {
	return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parseRecipients(raw: string): readonly Recipient[] | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed)) return null;
	const recipients: Recipient[] = [];
	for (const item of parsed) {
		if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
		const candidate = item as Record<string, unknown>;
		if (
			typeof candidate.id !== 'string' ||
			typeof candidate.envelopeId !== 'string' ||
			typeof candidate.email !== 'string' ||
			typeof candidate.name !== 'string' ||
			candidate.role !== 'cc' ||
			(candidate.locale !== 'en' && candidate.locale !== 'ja') ||
			candidate.routingOrder !== 1 ||
			candidate.status !== 'pending'
		) {
			return null;
		}
		recipients.push({
			id: candidate.id,
			envelopeId: candidate.envelopeId,
			email: candidate.email,
			name: candidate.name,
			role: 'cc',
			locale: candidate.locale,
			routingOrder: 1,
			status: 'pending'
		});
	}
	return recipients;
}

function isUniqueViolation(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'code' in error &&
		(error as { code?: unknown }).code === '23505'
	);
}

function resultFromCommand(command: PublishIssuedEnvelopeCommand): PublishedIssuedEnvelope {
	return {
		envelopeId: command.envelopeId,
		status: 'completed',
		generation: command.expectedGeneration,
		commitSha: command.commitSha,
		documentSetHash: command.sentDocumentSet.documentSetHash,
		recipients: command.recipients,
		completedAt: command.issuedAt,
		issueAuditEventId: command.issueAuditEventId,
		completedAuditEventId: command.completedAuditEventId
	};
}

function publishFromPreparation(
	preparation: Exclude<IssuePreparation, { outcome: 'ready' }>
): PublishIssuedEnvelopeResult {
	return preparation;
}
