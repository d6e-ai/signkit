export interface SignerChangeCommandKey {
	/** SHA-256 of the presented capability; the one the change supersedes. */
	capabilityHash: string;
	expectedEnvelopeId: string;
	expectedRecipientId: string;
	idempotencyKey: string;
	requestFingerprint: string;
	newName: string;
	newEmail: string;
}

export interface SignerChangeAuditHead {
	sequence: number;
	eventHash: string;
}

export interface PublishedSignerChange {
	envelopeId: string;
	recipientId: string;
	changedAt: string;
}

/** Every refusal other than a replay; none of them writes anything. */
export type SignerChangeRefusal =
	| { outcome: 'not_found' }
	| { outcome: 'context_mismatch' }
	| { outcome: 'invalid_identity' }
	| { outcome: 'not_allowed' }
	| { outcome: 'already_opened' }
	| { outcome: 'limit_reached' }
	| { outcome: 'recipient_conflict' }
	| { outcome: 'delivery_in_flight' }
	| { outcome: 'idempotency_conflict' }
	| { outcome: 'audit_conflict' }
	| { outcome: 'integrity_error' };

export interface SignerChangeReady {
	outcome: 'ready';
	envelopeId: string;
	recipientId: string;
	routingOrder: number;
	sentCommitSha: string;
	previousName: string;
	previousEmail: string;
	/** Carried over unchanged: handing a request on never extends its deadline. */
	capabilityExpiresAt: string;
	auditHead: SignerChangeAuditHead;
}

export type SignerChangePreparation =
	SignerChangeReady | { outcome: 'replayed'; result: PublishedSignerChange } | SignerChangeRefusal;

export interface PublishSignerChangeCommand extends SignerChangeCommandKey {
	id: string;
	envelopeId: string;
	recipientId: string;
	routingOrder: number;
	sentCommitSha: string;
	previousName: string;
	previousEmail: string;
	newCapabilityHash: string;
	capabilityExpiresAt: string;
	sealedCapability: string;
	sealingKeyId: string;
	sealedCapabilitySha256: string;
	outboxId: string;
	updatedAt: string;
	expectedAuditSequence: number;
	previousAuditHash: string;
	auditEventId: string;
	auditEventHash: string;
	auditPayloadJson: string;
}

export type PublishSignerChangeResult =
	{ outcome: 'published' | 'replayed'; result: PublishedSignerChange } | SignerChangeRefusal;

export interface RecipientSignerChangeStore {
	prepareSignerChange(key: SignerChangeCommandKey, at: string): Promise<SignerChangePreparation>;
	publishSignerChange(command: PublishSignerChangeCommand): Promise<PublishSignerChangeResult>;
}
