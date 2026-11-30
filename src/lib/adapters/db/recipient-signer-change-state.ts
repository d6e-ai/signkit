import { MAX_SIGNER_CHANGES } from '$lib/domain/signer-change';
import type {
	PublishedSignerChange,
	SignerChangeCommandKey,
	SignerChangePreparation
} from '$lib/ports/recipient-signer-change-store';

/** The recipient that holds the presented capability, as either database reports it. */
export interface SignerChangeState {
	envelopeId: string;
	recipientId: string;
	role: string;
	recipientStatus: string;
	allowed: boolean;
	name: string;
	email: string;
	routingOrder: number;
	capabilityExpiresAt: string | null;
	capabilityRevoked: boolean;
	envelopeStatus: string;
	sentCommitSha: string | null;
	repositoryHead: string | null;
	changeCount: number;
	deliveryProcessing: boolean;
	deliveryBlocked: boolean;
	/** The latest delivered invitation, which must be earlier than the change. */
	lastDeliveredAt: string | null;
	emailTaken: boolean;
	auditSequence: number | null;
	auditEventHash: string | null;
}

/** A stored command together with the audit event it claims to have appended. */
export interface StoredSignerChange {
	envelopeId: string;
	recipientId: string;
	idempotencyKey: string;
	requestHash: string;
	updatedAt: string;
	auditEventHash: string;
	evidenceEventType: string | null;
	evidenceEventHash: string | null;
}

/** Shared by both stores so D1 and PostgreSQL refuse for the same reasons. */
export function classifySignerChange(
	state: SignerChangeState | null,
	key: SignerChangeCommandKey,
	at: string
): SignerChangePreparation {
	if (state === null) return { outcome: 'not_found' };
	if (
		state.envelopeId !== key.expectedEnvelopeId ||
		state.recipientId !== key.expectedRecipientId
	) {
		return { outcome: 'context_mismatch' };
	}
	if (
		state.capabilityRevoked ||
		state.capabilityExpiresAt === null ||
		Date.parse(state.capabilityExpiresAt) <= Date.parse(at) ||
		(state.recipientStatus !== 'pending' && state.recipientStatus !== 'viewed') ||
		(state.envelopeStatus !== 'sent' && state.envelopeStatus !== 'in_progress') ||
		state.sentCommitSha === null ||
		state.sentCommitSha !== state.repositoryHead ||
		state.deliveryBlocked
	) {
		return { outcome: 'not_found' };
	}
	if (state.role !== 'signer' || !state.allowed) return { outcome: 'not_allowed' };
	if (state.recipientStatus === 'viewed') return { outcome: 'already_opened' };
	if (state.changeCount >= MAX_SIGNER_CHANGES) return { outcome: 'limit_reached' };
	if (state.emailTaken) return { outcome: 'recipient_conflict' };
	if (
		state.deliveryProcessing ||
		(state.lastDeliveredAt !== null && Date.parse(state.lastDeliveredAt) >= Date.parse(at))
	) {
		return { outcome: 'delivery_in_flight' };
	}
	if (
		state.auditSequence === null ||
		!Number.isSafeInteger(state.auditSequence) ||
		state.auditSequence < 1 ||
		state.auditEventHash === null ||
		state.auditEventHash.length === 0
	) {
		return { outcome: 'integrity_error' };
	}
	return {
		outcome: 'ready',
		envelopeId: state.envelopeId,
		recipientId: state.recipientId,
		routingOrder: state.routingOrder,
		sentCommitSha: state.sentCommitSha,
		previousName: state.name,
		previousEmail: state.email,
		capabilityExpiresAt: state.capabilityExpiresAt,
		auditHead: { sequence: state.auditSequence, eventHash: state.auditEventHash }
	};
}

/**
 * The presented capability was already superseded by a signer change. Only the
 * exact same command is a replay; any other use of the old link finds nothing.
 */
export function classifyStoredSignerChange(
	stored: StoredSignerChange,
	key: SignerChangeCommandKey
): SignerChangePreparation {
	if (stored.idempotencyKey !== key.idempotencyKey) return { outcome: 'not_found' };
	if (
		stored.envelopeId !== key.expectedEnvelopeId ||
		stored.recipientId !== key.expectedRecipientId ||
		stored.requestHash !== key.requestFingerprint
	) {
		return { outcome: 'idempotency_conflict' };
	}
	if (
		stored.evidenceEventType !== 'recipient.signer_changed' ||
		stored.evidenceEventHash !== stored.auditEventHash
	) {
		return { outcome: 'integrity_error' };
	}
	const result: PublishedSignerChange = {
		envelopeId: stored.envelopeId,
		recipientId: stored.recipientId,
		changedAt: stored.updatedAt
	};
	return { outcome: 'replayed', result };
}
