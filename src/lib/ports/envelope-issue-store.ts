import type { SentDocumentSetArtifact } from '$lib/application/documents/sent-document-pdf';
import type { Envelope, Recipient } from '$lib/domain/envelope';

export interface IssueCommandKey {
	envelopeId: string;
	actorType: 'user' | 'agent';
	actorId: string;
	idempotencyKey: string;
	requestFingerprint: string;
}

export interface IssueAuditHead {
	eventId: string;
	eventType: string;
	sequence: number;
	eventHash: string;
}

export interface PublishedIssuedEnvelope {
	envelopeId: string;
	status: 'completed';
	generation: number;
	commitSha: string;
	documentSetHash: string;
	recipients: readonly Recipient[];
	completedAt: string;
	issueAuditEventId: string;
	completedAuditEventId: string;
}

export type IssuePreparation =
	| {
			outcome: 'ready';
			envelope: Envelope;
			auditHead: IssueAuditHead;
	  }
	| { outcome: 'replayed'; result: PublishedIssuedEnvelope }
	| { outcome: 'idempotency_conflict' }
	| { outcome: 'not_found' }
	| { outcome: 'immutable' }
	| { outcome: 'empty_draft' }
	| { outcome: 'generation_conflict' }
	| { outcome: 'fields_present' }
	| { outcome: 'audit_conflict' }
	| { outcome: 'integrity_error' };

export interface PublishIssuedEnvelopeCommand extends IssueCommandKey {
	sentDocumentSet: SentDocumentSetArtifact;
	expectedGeneration: number;
	commitSha: string;
	recipients: readonly Recipient[];
	issuedAt: string;
	expectedAuditSequence: number;
	previousAuditHash: string;
	issueAuditEventId: string;
	issueAuditEventHash: string;
	issueAuditPayloadJson: string;
	completedAuditEventId: string;
	completedAuditEventHash: string;
	completedAuditPayloadJson: string;
}

export type PublishIssuedEnvelopeResult =
	| { outcome: 'published'; result: PublishedIssuedEnvelope }
	| Exclude<IssuePreparation, { outcome: 'ready' }>;

export interface EnvelopeIssueStore {
	prepareIssue(key: IssueCommandKey, expectedGeneration: number): Promise<IssuePreparation>;
	publishIssue(command: PublishIssuedEnvelopeCommand): Promise<PublishIssuedEnvelopeResult>;
}
