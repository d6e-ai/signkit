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
import { D1EnvelopeStore } from './d1-envelope-store';

interface AuditHeadRow {
	id: string;
	sequence: number;
	event_hash: string;
	event_type: string;
}

interface FieldCountRow {
	count: number;
}

interface IssueCommandRow {
	envelope_id: string;
	actor_type: string;
	actor_id: string;
	request_hash: string;
	expected_generation: number;
	commit_sha: string;
	document_set_hash: string;
	document_count: number;
	sent_documents_json: string;
	recipient_count: number;
	recipients_json: string;
	issued_at: string;
	previous_audit_hash: string;
	issue_audit_event_id: string;
	issue_audit_sequence: number;
	issue_audit_event_hash: string;
	issue_audit_payload_json: string;
	completed_audit_event_id: string;
	completed_audit_sequence: number;
	completed_audit_event_hash: string;
	completed_audit_payload_json: string;
	issue_evidence_event_id: string | null;
	issue_evidence_envelope_id: string | null;
	issue_evidence_sequence: number | null;
	issue_evidence_event_type: string | null;
	issue_evidence_actor_type: string | null;
	issue_evidence_actor_id: string | null;
	issue_evidence_payload_json: string | null;
	issue_evidence_previous_hash: string | null;
	issue_evidence_event_hash: string | null;
	issue_evidence_occurred_at: string | null;
	completed_evidence_event_id: string | null;
	completed_evidence_envelope_id: string | null;
	completed_evidence_sequence: number | null;
	completed_evidence_event_type: string | null;
	completed_evidence_actor_type: string | null;
	completed_evidence_actor_id: string | null;
	completed_evidence_payload_json: string | null;
	completed_evidence_previous_hash: string | null;
	completed_evidence_event_hash: string | null;
	completed_evidence_occurred_at: string | null;
}

export class D1EnvelopeIssueStore implements EnvelopeIssueStore {
	readonly #database: D1Database;
	readonly #envelopes: D1EnvelopeStore;

	constructor(database: D1Database) {
		this.#database = database;
		this.#envelopes = new D1EnvelopeStore(database);
	}

	async prepareIssue(key: IssueCommandKey, expectedGeneration: number): Promise<IssuePreparation> {
		const replay: IssuePreparation | null = await this.#resolveCommand(key);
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

		const fieldCount: number = await this.#countFields(key.envelopeId);
		if (fieldCount > 0) return { outcome: 'fields_present' };

		const auditHead: IssueAuditHead | null = await this.#readAuditHead(key.envelopeId);
		if (auditHead === null) return { outcome: 'integrity_error' };

		return { outcome: 'ready', envelope, auditHead };
	}

	async publishIssue(command: PublishIssuedEnvelopeCommand): Promise<PublishIssuedEnvelopeResult> {
		const replay: Exclude<IssuePreparation, { outcome: 'ready' }> | null =
			await this.#resolveCommand(command);
		if (replay !== null) return replay;

		const sentDocumentsJson: string = JSON.stringify(
			sentAuditDocuments(command.sentDocumentSet.documents)
		);
		const recipientsJson: string = JSON.stringify(command.recipients);

		const statements: D1PreparedStatement[] = [
			this.#database
				.prepare(
					`INSERT INTO envelope_issue_command (
						envelope_id, actor_type, actor_id, idempotency_key, request_hash,
						expected_generation, commit_sha, document_set_hash, document_count,
						sent_documents_json, recipient_count, recipients_json, issued_at,
						previous_audit_hash,
						issue_audit_event_id, issue_audit_sequence, issue_audit_event_hash, issue_audit_payload_json,
						completed_audit_event_id, completed_audit_sequence, completed_audit_event_hash, completed_audit_payload_json
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
				)
				.bind(
					command.envelopeId,
					command.actorType,
					command.actorId,
					command.idempotencyKey,
					command.requestFingerprint,
					command.expectedGeneration,
					command.commitSha,
					command.sentDocumentSet.documentSetHash,
					command.sentDocumentSet.documentCount,
					sentDocumentsJson,
					command.recipients.length,
					recipientsJson,
					command.issuedAt,
					command.previousAuditHash,
					command.issueAuditEventId,
					command.expectedAuditSequence + 1,
					command.issueAuditEventHash,
					command.issueAuditPayloadJson,
					command.completedAuditEventId,
					command.expectedAuditSequence + 2,
					command.completedAuditEventHash,
					command.completedAuditPayloadJson
				),
			this.#database
				.prepare(`DELETE FROM recipient WHERE envelope_id = ?`)
				.bind(command.envelopeId),
			...command.recipients.map((recipient: Recipient) =>
				this.#database
					.prepare(
						`INSERT INTO recipient (
							id, envelope_id, email, name, role, locale, routing_order, status,
							created_at, updated_at, signature_display_name, signer_change_allowed
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)`
					)
					.bind(
						recipient.id,
						command.envelopeId,
						recipient.email,
						recipient.name,
						recipient.role,
						recipient.locale,
						recipient.routingOrder,
						recipient.status,
						command.issuedAt,
						command.issuedAt
					)
			),
			...command.sentDocumentSet.documents.map((document) =>
				this.#database
					.prepare(
						`INSERT INTO envelope_sent_document (
							envelope_id, commit_sha, document_id, position, kind, title,
							object_key, sha256, byte_size, page_count, page_width, page_height, created_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT (envelope_id, commit_sha, document_id) DO NOTHING`
					)
					.bind(
						command.envelopeId,
						command.commitSha,
						document.documentId,
						document.position,
						document.kind,
						document.title,
						document.objectKey,
						document.sha256,
						document.byteSize,
						document.pageCount,
						document.pageWidth,
						document.pageHeight,
						command.issuedAt
					)
			),
			this.#database
				.prepare(
					`INSERT INTO envelope_issue_publish (
						actor_type, actor_id, idempotency_key
					) VALUES (?, ?, ?)`
				)
				.bind(command.actorType, command.actorId, command.idempotencyKey)
		];

		try {
			await this.#database.batch(statements);
			return { outcome: 'published', result: resultFromCommand(command) };
		} catch (error: unknown) {
			const raced: Exclude<IssuePreparation, { outcome: 'ready' }> | null =
				await this.#resolveCommand(command);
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
			throw error;
		}
	}

	async #resolveCommand(
		key: IssueCommandKey
	): Promise<Exclude<IssuePreparation, { outcome: 'ready' }> | null> {
		const row: IssueCommandRow | null = await this.#database
			.prepare(
				`SELECT command.*,
					issue_ev.id AS issue_evidence_event_id,
					issue_ev.envelope_id AS issue_evidence_envelope_id,
					issue_ev.sequence AS issue_evidence_sequence,
					issue_ev.event_type AS issue_evidence_event_type,
					issue_ev.actor_type AS issue_evidence_actor_type,
					issue_ev.actor_id AS issue_evidence_actor_id,
					issue_ev.payload_json AS issue_evidence_payload_json,
					issue_ev.previous_hash AS issue_evidence_previous_hash,
					issue_ev.event_hash AS issue_evidence_event_hash,
					issue_ev.occurred_at AS issue_evidence_occurred_at,
					comp_ev.id AS completed_evidence_event_id,
					comp_ev.envelope_id AS completed_evidence_envelope_id,
					comp_ev.sequence AS completed_evidence_sequence,
					comp_ev.event_type AS completed_evidence_event_type,
					comp_ev.actor_type AS completed_evidence_actor_type,
					comp_ev.actor_id AS completed_evidence_actor_id,
					comp_ev.payload_json AS completed_evidence_payload_json,
					comp_ev.previous_hash AS completed_evidence_previous_hash,
					comp_ev.event_hash AS completed_evidence_event_hash,
					comp_ev.occurred_at AS completed_evidence_occurred_at
				 FROM envelope_issue_command command
				 LEFT JOIN audit_event issue_ev ON issue_ev.id = command.issue_audit_event_id
				 LEFT JOIN audit_event comp_ev ON comp_ev.id = command.completed_audit_event_id
				 WHERE command.actor_type = ? AND command.actor_id = ? AND command.idempotency_key = ?
				 LIMIT 1`
			)
			.bind(key.actorType, key.actorId, key.idempotencyKey)
			.first<IssueCommandRow>();
		if (row === null) return null;
		if (row.envelope_id !== key.envelopeId || row.request_hash !== key.requestFingerprint) {
			return { outcome: 'idempotency_conflict' };
		}
		if (!validAuditEvidence(row)) return { outcome: 'integrity_error' };
		const recipients: readonly Recipient[] | null = parseRecipients(row.recipients_json);
		if (recipients === null || recipients.length !== row.recipient_count) {
			return { outcome: 'integrity_error' };
		}
		const validReceipt: boolean = await validStoredIssueReceipt(
			{
				envelopeId: row.envelope_id,
				expectedGeneration: row.expected_generation,
				commitSha: row.commit_sha,
				documentSetHash: row.document_set_hash,
				documentCount: row.document_count,
				sentDocumentsJson: row.sent_documents_json,
				requestHash: row.request_hash,
				issuedAt: row.issued_at,
				issueAuditEventId: row.issue_audit_event_id,
				issueAuditPayloadJson: row.issue_audit_payload_json,
				completedAuditPayloadJson: row.completed_audit_payload_json
			},
			recipients
		);
		if (!validReceipt) return { outcome: 'integrity_error' };
		return {
			outcome: 'replayed',
			result: {
				envelopeId: row.envelope_id,
				status: 'completed',
				generation: row.expected_generation,
				commitSha: row.commit_sha,
				documentSetHash: row.document_set_hash,
				recipients,
				completedAt: row.issued_at,
				issueAuditEventId: row.issue_audit_event_id,
				completedAuditEventId: row.completed_audit_event_id
			}
		};
	}

	async #countFields(envelopeId: string): Promise<number> {
		const row: FieldCountRow | null = await this.#database
			.prepare(`SELECT COUNT(*) AS count FROM envelope_field WHERE envelope_id = ?`)
			.bind(envelopeId)
			.first<FieldCountRow>();
		return row?.count ?? 0;
	}

	async #readAuditHead(envelopeId: string): Promise<IssueAuditHead | null> {
		const row: AuditHeadRow | null = await this.#database
			.prepare(
				`SELECT id, sequence, event_hash, event_type FROM audit_event
				 WHERE envelope_id = ? ORDER BY sequence DESC LIMIT 1`
			)
			.bind(envelopeId)
			.first<AuditHeadRow>();
		if (row === null || !Number.isSafeInteger(row.sequence) || row.sequence < 1) return null;
		if (row.event_hash.length === 0) return null;
		return {
			eventId: row.id,
			eventType: row.event_type,
			sequence: row.sequence,
			eventHash: row.event_hash
		};
	}
}

function validAuditEvidence(row: IssueCommandRow): boolean {
	return (
		row.issue_evidence_event_id === row.issue_audit_event_id &&
		row.issue_evidence_envelope_id === row.envelope_id &&
		row.issue_evidence_sequence === row.issue_audit_sequence &&
		row.issue_evidence_event_type === 'envelope.issued' &&
		row.issue_evidence_actor_type === row.actor_type &&
		row.issue_evidence_actor_id === row.actor_id &&
		row.issue_evidence_payload_json === row.issue_audit_payload_json &&
		row.issue_evidence_previous_hash === row.previous_audit_hash &&
		row.issue_evidence_event_hash === row.issue_audit_event_hash &&
		row.issue_evidence_occurred_at === row.issued_at &&
		row.completed_evidence_event_id === row.completed_audit_event_id &&
		row.completed_evidence_envelope_id === row.envelope_id &&
		row.completed_evidence_sequence === row.completed_audit_sequence &&
		row.completed_evidence_event_type === 'envelope.completed' &&
		row.completed_evidence_actor_type === row.actor_type &&
		row.completed_evidence_actor_id === row.actor_id &&
		row.completed_evidence_payload_json === row.completed_audit_payload_json &&
		row.completed_evidence_previous_hash === row.issue_audit_event_hash &&
		row.completed_evidence_event_hash === row.completed_audit_event_hash &&
		row.completed_evidence_occurred_at === row.issued_at
	);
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
