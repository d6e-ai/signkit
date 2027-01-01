import postgres from 'postgres';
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
	type SignerChangeState,
	type StoredSignerChange
} from './recipient-signer-change-state';

type Sql = ReturnType<typeof postgres> | postgres.TransactionSql;

type StateRow = Omit<
	SignerChangeState,
	'capabilityExpiresAt' | 'changeCount' | 'lastDeliveredAt' | 'auditSequence'
> & {
	capabilityExpiresAt: Date | string | null;
	changeCount: number | string;
	lastDeliveredAt: Date | string | null;
	auditSequence: number | string | null;
};

type CommandRow = Omit<StoredSignerChange, 'updatedAt'> & { updatedAt: Date | string };

export class PostgresRecipientSignerChangeStore implements RecipientSignerChangeStore {
	readonly #sql: ReturnType<typeof postgres>;

	constructor(sql: ReturnType<typeof postgres>) {
		this.#sql = sql;
	}

	async prepareSignerChange(
		key: SignerChangeCommandKey,
		at: string
	): Promise<SignerChangePreparation> {
		return await this.#prepare(this.#sql, key, at);
	}

	async publishSignerChange(
		command: PublishSignerChangeCommand
	): Promise<PublishSignerChangeResult> {
		return await this.#sql.begin(async (transaction): Promise<PublishSignerChangeResult> => {
			// Envelope, recipients, outbox: the lock order of the other recipient
			// commands. Locking every party serializes the email uniqueness check.
			await transaction`
				SELECT id FROM envelope WHERE id = ${command.envelopeId} FOR UPDATE`;
			await transaction`
				SELECT id FROM recipient WHERE envelope_id = ${command.envelopeId}
				ORDER BY id FOR UPDATE`;
			await transaction`
				SELECT id FROM delivery_outbox
				WHERE envelope_id = ${command.envelopeId} AND recipient_id = ${command.recipientId}
				ORDER BY id FOR UPDATE`;

			const current: SignerChangePreparation = await this.#prepare(
				transaction,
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
			if (
				current.previousName !== command.previousName ||
				current.previousEmail !== command.previousEmail ||
				current.routingOrder !== command.routingOrder ||
				current.sentCommitSha !== command.sentCommitSha ||
				current.capabilityExpiresAt !== command.capabilityExpiresAt
			) {
				return { outcome: 'integrity_error' };
			}

			const newNameSearch: string = normalizeSearchText(command.newName);
			await transaction`
				INSERT INTO recipient_signer_change_command (
					id, envelope_id, recipient_id, actor_type, actor_id, idempotency_key, request_hash,
					routing_order, sent_commit_sha, previous_name, previous_email, new_name, new_name_search,
					new_email, previous_capability_hash, new_capability_hash, capability_expires_at,
					sealed_capability, sealing_key_id, sealed_capability_sha256, outbox_id, updated_at,
					audit_event_id, audit_sequence, previous_audit_hash, audit_event_hash,
					audit_payload_json
				) VALUES (
					${command.id}, ${command.envelopeId}, ${command.recipientId}, 'recipient',
					${command.recipientId}, ${command.idempotencyKey}, ${command.requestFingerprint},
					${command.routingOrder}, ${command.sentCommitSha}, ${command.previousName},
					${command.previousEmail}, ${command.newName}, ${newNameSearch}, ${command.newEmail},
					${command.capabilityHash}, ${command.newCapabilityHash},
					${command.capabilityExpiresAt}, ${command.sealedCapability},
					${command.sealingKeyId}, ${command.sealedCapabilitySha256}, ${command.outboxId},
					${command.updatedAt}, ${command.auditEventId}, ${command.expectedAuditSequence + 1},
					${command.previousAuditHash}, ${command.auditEventHash}, ${command.auditPayloadJson}
				)`;
			await transaction`
				UPDATE recipient_capability_issuance
				SET superseded_at = ${command.updatedAt}
				WHERE recipient_id = ${command.recipientId}
					AND capability_hash = ${command.capabilityHash}`;
			await transaction`
				INSERT INTO recipient_capability_issuance (
					envelope_id, recipient_id, capability_hash, predecessor_capability_hash, issued_at
				) VALUES (
					${command.envelopeId}, ${command.recipientId}, ${command.newCapabilityHash},
					${command.capabilityHash}, ${command.updatedAt}
				)`;
			await transaction`
				UPDATE recipient
				SET name = ${command.newName}, name_search = ${newNameSearch}, email = ${command.newEmail},
					capability_hash = ${command.newCapabilityHash}, updated_at = ${command.updatedAt}
				WHERE envelope_id = ${command.envelopeId} AND id = ${command.recipientId}`;
			await transaction`
				UPDATE delivery_outbox
				SET status = 'failed', claim_token = NULL, locked_at = NULL, retryable = false,
					sealed_capability = NULL, last_error = 'capability_superseded',
					updated_at = ${command.updatedAt}
				WHERE envelope_id = ${command.envelopeId}
					AND recipient_id = ${command.recipientId}
					AND (status = 'pending' OR (status = 'failed' AND retryable = true))`;
			await transaction`
				INSERT INTO delivery_outbox (
					id, envelope_id, recipient_id, kind, status,
					capability_hash, reserved_capability_expires_at, sealed_capability,
					sealing_key_id, sealed_capability_sha256, available_at, attempts,
					created_at, updated_at, retryable
				) VALUES (
					${command.outboxId}, ${command.envelopeId}, ${command.recipientId},
					'recipient_invitation', 'pending', ${command.newCapabilityHash},
					${command.capabilityExpiresAt}, ${command.sealedCapability},
					${command.sealingKeyId}, ${command.sealedCapabilitySha256}, ${command.updatedAt}, 0,
					${command.updatedAt}, ${command.updatedAt}, true
				)`;
			await transaction`
				INSERT INTO audit_event (
					id, envelope_id, sequence, event_type, actor_type,
					actor_id, payload_json, previous_hash, event_hash, occurred_at
				) VALUES (
					${command.auditEventId}, ${command.envelopeId},
					${command.expectedAuditSequence + 1}, 'recipient.signer_changed',
					'recipient', ${command.recipientId}, ${command.auditPayloadJson},
					${command.previousAuditHash}, ${command.auditEventHash}, ${command.updatedAt}
				)`;
			await transaction`
				UPDATE envelope SET updated_at = ${command.updatedAt}
				WHERE id = ${command.envelopeId}`;
			return {
				outcome: 'published',
				result: {
					envelopeId: command.envelopeId,
					recipientId: command.recipientId,
					changedAt: command.updatedAt
				}
			};
		});
	}

	async #prepare(
		sql: Sql,
		key: SignerChangeCommandKey,
		at: string
	): Promise<SignerChangePreparation> {
		const stored = await sql<CommandRow[]>`
			SELECT command.envelope_id AS "envelopeId", command.recipient_id AS "recipientId",
				command.idempotency_key AS "idempotencyKey", command.request_hash AS "requestHash",
				command.updated_at AS "updatedAt", command.audit_event_hash AS "auditEventHash",
				evidence.event_type AS "evidenceEventType",
				evidence.event_hash AS "evidenceEventHash"
			FROM recipient_signer_change_command command
			LEFT JOIN audit_event evidence ON evidence.id = command.audit_event_id
			WHERE command.previous_capability_hash = ${key.capabilityHash}
			LIMIT 1`;
		if (stored[0] !== undefined) {
			return classifyStoredSignerChange(
				{ ...stored[0], updatedAt: isoTimestamp(stored[0].updatedAt) },
				key
			);
		}
		const rows = await sql<StateRow[]>`
			SELECT recipient.envelope_id AS "envelopeId", recipient.id AS "recipientId",
				recipient.role, recipient.status AS "recipientStatus",
				recipient.signer_change_allowed AS allowed, recipient.name, recipient.email,
				recipient.routing_order AS "routingOrder",
				recipient.capability_expires_at AS "capabilityExpiresAt",
				(recipient.capability_revoked_at IS NOT NULL) AS "capabilityRevoked",
				envelope.status AS "envelopeStatus", envelope.sent_commit_sha AS "sentCommitSha",
				envelope.repository_head AS "repositoryHead",
				(SELECT COUNT(*) FROM recipient_signer_change_command change
					WHERE change.recipient_id = recipient.id) AS "changeCount",
				EXISTS (SELECT 1 FROM delivery_outbox delivery
					WHERE delivery.envelope_id = recipient.envelope_id
						AND delivery.recipient_id = recipient.id
						AND delivery.status = 'processing') AS "deliveryProcessing",
				EXISTS (SELECT 1 FROM delivery_outbox delivery
					WHERE delivery.envelope_id = recipient.envelope_id
						AND delivery.recipient_id = recipient.id
						AND delivery.status = 'blocked') AS "deliveryBlocked",
				(SELECT MAX(delivery.delivered_at) FROM delivery_outbox delivery
					WHERE delivery.envelope_id = recipient.envelope_id
						AND delivery.recipient_id = recipient.id) AS "lastDeliveredAt",
				EXISTS (SELECT 1 FROM recipient party
					WHERE party.envelope_id = recipient.envelope_id
						AND party.email = ${key.newEmail}) AS "emailTaken",
				head.sequence AS "auditSequence", head.event_hash AS "auditEventHash"
			FROM recipient
			INNER JOIN envelope ON envelope.id = recipient.envelope_id
			LEFT JOIN audit_event head
				ON head.envelope_id = recipient.envelope_id
				AND head.sequence = (SELECT MAX(sequence) FROM audit_event
					WHERE envelope_id = recipient.envelope_id)
			WHERE recipient.capability_hash = ${key.capabilityHash}
			LIMIT 1`;
		const row: StateRow | undefined = rows[0];
		return classifySignerChange(
			row === undefined
				? null
				: {
						...row,
						capabilityExpiresAt:
							row.capabilityExpiresAt === null ? null : isoTimestamp(row.capabilityExpiresAt),
						changeCount: Number(row.changeCount),
						lastDeliveredAt:
							row.lastDeliveredAt === null ? null : isoTimestamp(row.lastDeliveredAt),
						auditSequence: row.auditSequence === null ? null : Number(row.auditSequence)
					},
			key,
			at
		);
	}
}

function isoTimestamp(value: Date | string): string {
	return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
