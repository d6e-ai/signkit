import { normalizeSearchText } from '$lib/domain/search-text';
import type {
	PublishSignerChangeCommand,
	PublishSignerChangeResult,
	RecipientSignerChangeStore,
	SignerChangeCommandKey,
	SignerChangePreparation
} from '$lib/ports/recipient-signer-change-store';
import {
	classifySignerChange,
	classifyStoredSignerChange,
	type SignerChangeState
} from './recipient-signer-change-state';

interface StateRow {
	envelope_id: string;
	recipient_id: string;
	role: string;
	recipient_status: string;
	signer_change_allowed: number;
	name: string;
	email: string;
	routing_order: number;
	capability_expires_at: string | null;
	capability_revoked_at: string | null;
	envelope_status: string;
	sent_commit_sha: string | null;
	repository_head: string | null;
	change_count: number;
	delivery_processing: number;
	delivery_blocked: number;
	last_delivered_at: string | null;
	email_taken: number;
	audit_sequence: number | null;
	audit_event_hash: string | null;
}

interface CommandRow {
	envelope_id: string;
	recipient_id: string;
	idempotency_key: string;
	request_hash: string;
	updated_at: string;
	audit_event_hash: string;
	evidence_event_type: string | null;
	evidence_event_hash: string | null;
}

export class D1RecipientSignerChangeStore implements RecipientSignerChangeStore {
	readonly #database: D1Database;

	constructor(database: D1Database) {
		this.#database = database;
	}

	async prepareSignerChange(
		key: SignerChangeCommandKey,
		at: string
	): Promise<SignerChangePreparation> {
		const stored: CommandRow | null = await this.#database
			.prepare(
				`SELECT command.envelope_id, command.recipient_id, command.idempotency_key,
					command.request_hash, command.updated_at, command.audit_event_hash,
					evidence.event_type AS evidence_event_type,
					evidence.event_hash AS evidence_event_hash
				 FROM recipient_signer_change_command command
				 LEFT JOIN audit_event evidence
					ON evidence.id = command.audit_event_id
				 WHERE command.previous_capability_hash = ?
				 LIMIT 1`
			)
			.bind(key.capabilityHash)
			.first<CommandRow>();
		if (stored !== null) {
			return classifyStoredSignerChange(
				{
					envelopeId: stored.envelope_id,
					recipientId: stored.recipient_id,
					idempotencyKey: stored.idempotency_key,
					requestHash: stored.request_hash,
					updatedAt: stored.updated_at,
					auditEventHash: stored.audit_event_hash,
					evidenceEventType: stored.evidence_event_type,
					evidenceEventHash: stored.evidence_event_hash
				},
				key
			);
		}
		return classifySignerChange(await this.#readState(key), key, at);
	}

	async publishSignerChange(
		command: PublishSignerChangeCommand
	): Promise<PublishSignerChangeResult> {
		const statement: D1PreparedStatement = this.#database
			.prepare(
				`INSERT INTO recipient_signer_change_command (
					id, envelope_id, recipient_id, actor_type, actor_id, idempotency_key, request_hash,
					routing_order, sent_commit_sha, previous_name, previous_email, new_name, new_name_search,
					new_email, previous_capability_hash, new_capability_hash, capability_expires_at,
					sealed_capability, sealing_key_id, sealed_capability_sha256, outbox_id, updated_at,
					audit_event_id, audit_sequence, previous_audit_hash, audit_event_hash,
					audit_payload_json
				) VALUES (?, ?, ?, 'recipient', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.bind(
				command.id,
				command.envelopeId,
				command.recipientId,
				command.recipientId,
				command.idempotencyKey,
				command.requestFingerprint,
				command.routingOrder,
				command.sentCommitSha,
				command.previousName,
				command.previousEmail,
				command.newName,
				normalizeSearchText(command.newName),
				command.newEmail,
				command.capabilityHash,
				command.newCapabilityHash,
				command.capabilityExpiresAt,
				command.sealedCapability,
				command.sealingKeyId,
				command.sealedCapabilitySha256,
				command.outboxId,
				command.updatedAt,
				command.auditEventId,
				command.expectedAuditSequence + 1,
				command.previousAuditHash,
				command.auditEventHash,
				command.auditPayloadJson
			);
		try {
			await this.#database.batch([statement]);
			return {
				outcome: 'published',
				result: {
					envelopeId: command.envelopeId,
					recipientId: command.recipientId,
					changedAt: command.updatedAt
				}
			};
		} catch (error: unknown) {
			// The trigger only says that a predicate failed; re-read to learn which.
			const current: SignerChangePreparation = await this.prepareSignerChange(
				command,
				command.updatedAt
			);
			if (current.outcome !== 'ready') return current;
			if (
				current.auditHead.sequence !== command.expectedAuditSequence ||
				current.auditHead.eventHash !== command.previousAuditHash
			) {
				return { outcome: 'audit_conflict' };
			}
			throw error;
		}
	}

	async #readState(key: SignerChangeCommandKey): Promise<SignerChangeState | null> {
		const row: StateRow | null = await this.#database
			.prepare(
				`SELECT recipient.envelope_id, recipient.id AS recipient_id, recipient.role,
					recipient.status AS recipient_status, recipient.signer_change_allowed,
					recipient.name, recipient.email, recipient.routing_order,
					recipient.capability_expires_at, recipient.capability_revoked_at,
					envelope.status AS envelope_status, envelope.sent_commit_sha,
					envelope.repository_head,
					(SELECT COUNT(*) FROM recipient_signer_change_command change
						WHERE change.recipient_id = recipient.id) AS change_count,
					EXISTS (SELECT 1 FROM delivery_outbox delivery
						WHERE delivery.envelope_id = recipient.envelope_id
							AND delivery.recipient_id = recipient.id
							AND delivery.status = 'processing') AS delivery_processing,
					EXISTS (SELECT 1 FROM delivery_outbox delivery
						WHERE delivery.envelope_id = recipient.envelope_id
							AND delivery.recipient_id = recipient.id
							AND delivery.status = 'blocked') AS delivery_blocked,
					(SELECT MAX(delivery.delivered_at) FROM delivery_outbox delivery
						WHERE delivery.envelope_id = recipient.envelope_id
							AND delivery.recipient_id = recipient.id) AS last_delivered_at,
					EXISTS (SELECT 1 FROM recipient party
						WHERE party.envelope_id = recipient.envelope_id
							AND party.email = ?) AS email_taken,
					head.sequence AS audit_sequence, head.event_hash AS audit_event_hash
				 FROM recipient
				 INNER JOIN envelope ON envelope.id = recipient.envelope_id
				 LEFT JOIN audit_event head
					ON head.envelope_id = recipient.envelope_id
					AND head.sequence = (SELECT MAX(sequence) FROM audit_event
						WHERE envelope_id = recipient.envelope_id)
				 WHERE recipient.capability_hash = ?
				 LIMIT 1`
			)
			.bind(key.newEmail, key.capabilityHash)
			.first<StateRow>();
		if (row === null) return null;
		return {
			envelopeId: row.envelope_id,
			recipientId: row.recipient_id,
			role: row.role,
			recipientStatus: row.recipient_status,
			allowed: row.signer_change_allowed === 1,
			name: row.name,
			email: row.email,
			routingOrder: row.routing_order,
			capabilityExpiresAt: row.capability_expires_at,
			capabilityRevoked: row.capability_revoked_at !== null,
			envelopeStatus: row.envelope_status,
			sentCommitSha: row.sent_commit_sha,
			repositoryHead: row.repository_head,
			changeCount: row.change_count,
			deliveryProcessing: row.delivery_processing === 1,
			deliveryBlocked: row.delivery_blocked === 1,
			lastDeliveredAt: row.last_delivered_at,
			emailTaken: row.email_taken === 1,
			auditSequence: row.audit_sequence,
			auditEventHash: row.audit_event_hash
		};
	}
}
