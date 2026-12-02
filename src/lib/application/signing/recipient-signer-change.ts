import { hashAuditEventV3 } from '$lib/domain/audit';
import {
	isValidNewSignerName,
	isValidRecipientEmail,
	normalizeRecipientEmail,
	normalizeRecipientName
} from '$lib/domain/recipient-identity';
import { newUuidV7, type UuidV7Generator } from '$lib/ids/uuid-v7';
import type {
	PublishSignerChangeCommand,
	PublishSignerChangeResult,
	RecipientSignerChangeStore,
	SignerChangeCommandKey,
	SignerChangePreparation
} from '$lib/ports/recipient-signer-change-store';
import type { RecipientCapabilitySealer } from '$lib/security/delivery-capability';
import {
	hashRecipientCapability,
	issueRecipientCapability
} from '$lib/security/recipient-capability';

const MAX_AUDIT_ATTEMPTS: number = 3;

export interface RecipientSignerChangeInput {
	token: string;
	expectedEnvelopeId: string;
	expectedRecipientId: string;
	idempotencyKey: string;
	name: string;
	email: string;
}

export interface RecipientSignerChangeApplicationPort {
	change(input: RecipientSignerChangeInput): Promise<PublishSignerChangeResult>;
}

/**
 * Hands a signer's unopened request to someone else. The recipient row stays;
 * its name and email become the new signer's, the presented link stops working,
 * and the new signer receives their own. The caller never sees the new link.
 */
export class RecipientSignerChangeApplication implements RecipientSignerChangeApplicationPort {
	constructor(
		private readonly store: RecipientSignerChangeStore,
		private readonly sealer: RecipientCapabilitySealer,
		private readonly now: () => Date = (): Date => new Date(),
		private readonly newId: UuidV7Generator = newUuidV7
	) {}

	async change(input: RecipientSignerChangeInput): Promise<PublishSignerChangeResult> {
		const capabilityHash: string = await hashRecipientCapability(input.token);
		const newName: string = normalizeRecipientName(input.name);
		const newEmail: string = normalizeRecipientEmail(input.email);
		if (!isValidNewSignerName(newName) || !isValidRecipientEmail(newEmail)) {
			return { outcome: 'invalid_identity' };
		}
		const key: SignerChangeCommandKey = {
			capabilityHash,
			expectedEnvelopeId: input.expectedEnvelopeId,
			expectedRecipientId: input.expectedRecipientId,
			idempotencyKey: input.idempotencyKey,
			requestFingerprint: await sha256(
				JSON.stringify({
					envelopeId: input.expectedEnvelopeId,
					recipientId: input.expectedRecipientId,
					capabilityHash,
					name: newName,
					email: newEmail
				})
			),
			newName,
			newEmail
		};

		for (let attempt: number = 0; attempt < MAX_AUDIT_ATTEMPTS; attempt += 1) {
			const updatedAt: string = this.now().toISOString();
			const preparation: SignerChangePreparation = await this.store.prepareSignerChange(
				key,
				updatedAt
			);
			if (preparation.outcome !== 'ready') return preparation;

			const capability = await issueRecipientCapability();
			const outboxId: string = this.newId();
			const sealed = await this.sealer.seal(capability.token, {
				envelopeId: preparation.envelopeId,
				recipientId: preparation.recipientId,
				deliveryId: outboxId
			});
			const id: string = this.newId();
			const auditEventId: string = this.newId();
			// No name, address, or capability: the ledger row keeps who held it before.
			const auditPayloadJson: string = JSON.stringify({
				recipientId: preparation.recipientId,
				role: 'signer',
				routingOrder: preparation.routingOrder,
				sentCommitSha: preparation.sentCommitSha,
				signerChangeId: id,
				changedAt: updatedAt
			});
			const auditEventHash: string = await hashAuditEventV3(
				{
					sequence: preparation.auditHead.sequence + 1,
					eventType: 'recipient.signer_changed',
					actorType: 'recipient',
					actorId: preparation.recipientId,
					occurredAt: updatedAt,
					payload: JSON.parse(auditPayloadJson) as unknown,
					previousHash: preparation.auditHead.eventHash
				},
				{ envelopeId: preparation.envelopeId }
			);
			const command: PublishSignerChangeCommand = {
				...key,
				id,
				envelopeId: preparation.envelopeId,
				recipientId: preparation.recipientId,
				routingOrder: preparation.routingOrder,
				sentCommitSha: preparation.sentCommitSha,
				previousName: preparation.previousName,
				previousEmail: preparation.previousEmail,
				newCapabilityHash: capability.tokenHash,
				capabilityExpiresAt: preparation.capabilityExpiresAt,
				sealedCapability: sealed.sealedCapability,
				sealingKeyId: sealed.sealingKeyId,
				sealedCapabilitySha256: sealed.sealedCapabilitySha256,
				outboxId,
				updatedAt,
				expectedAuditSequence: preparation.auditHead.sequence,
				previousAuditHash: preparation.auditHead.eventHash,
				auditEventId,
				auditEventHash,
				auditPayloadJson
			};
			const published: PublishSignerChangeResult = await this.store.publishSignerChange(command);
			if (published.outcome === 'audit_conflict' && attempt + 1 < MAX_AUDIT_ATTEMPTS) continue;
			return published;
		}

		return { outcome: 'audit_conflict' };
	}
}

async function sha256(value: string): Promise<string> {
	const digest: ArrayBuffer = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(value)
	);
	return Array.from(new Uint8Array(digest), (byte: number): string =>
		byte.toString(16).padStart(2, '0')
	).join('');
}
