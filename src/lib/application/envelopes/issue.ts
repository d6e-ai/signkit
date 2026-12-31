import { hashAuditEventV3 } from '$lib/domain/audit';
import {
	canonicalizeIssueRecipients,
	fingerprintIssueRequest,
	issueAuditPayloadJson,
	issueCompletedAuditPayloadJson,
	type IssueAuditRecipientDeclaration,
	type IssueCanonicalRecipient,
	type IssueRecipientInput
} from '$lib/domain/commands/issue';
import type { Recipient } from '$lib/domain/envelope';
import {
	isValidRecipientEmail,
	isValidRecipientName,
	normalizeRecipientEmail,
	normalizeRecipientName
} from '$lib/domain/recipient-identity';
import { newUuidV7, type UuidV7Generator } from '$lib/ids/uuid-v7';
import type { ImmutableDraftRevision } from '$lib/application/drafts/draft-persistence';
import {
	sentAuditDocuments,
	type SentDocumentPdfPort,
	type SentDocumentSetArtifact
} from '$lib/application/documents/sent-document-pdf';
import type {
	EnvelopeIssueStore,
	IssuePreparation,
	PublishIssuedEnvelopeCommand,
	PublishIssuedEnvelopeResult,
	PublishedIssuedEnvelope
} from '$lib/ports/envelope-issue-store';
import { SendCompletionBudgetError } from './send-completion-budget';
import { envelopeActorType, type EnvelopeRequestActor } from './model';

export interface IssueEnvelopeInput {
	idempotencyKey: string;
	expectedGeneration: number;
	recipients: readonly IssueRecipientInput[];
}

export type IssueEnvelopeResult =
	| { outcome: 'published' | 'replayed'; result: PublishedIssuedEnvelope }
	| { outcome: 'idempotency_conflict' }
	| { outcome: 'not_found' }
	| { outcome: 'immutable' }
	| { outcome: 'empty_draft' }
	| { outcome: 'generation_conflict' }
	| { outcome: 'fields_present' }
	| { outcome: 'audit_conflict' }
	| { outcome: 'integrity_error' }
	| { outcome: 'document_render_failed' }
	| { outcome: 'send_budget_exceeded' };

export interface EnvelopeIssueApplicationPort {
	issue(
		actor: EnvelopeRequestActor,
		envelopeId: string,
		input: IssueEnvelopeInput
	): Promise<IssueEnvelopeResult>;
}

export class InvalidIssueCommandError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'InvalidIssueCommandError';
	}
}

export class EnvelopeIssueApplication implements EnvelopeIssueApplicationPort {
	readonly #store: EnvelopeIssueStore;
	readonly #documentPdf: SentDocumentPdfPort;
	readonly #newId: UuidV7Generator;

	constructor(
		store: EnvelopeIssueStore,
		documentPdf: SentDocumentPdfPort,
		newId: UuidV7Generator = newUuidV7
	) {
		this.#store = store;
		this.#documentPdf = documentPdf;
		this.#newId = newId;
	}

	async issue(
		actor: EnvelopeRequestActor,
		envelopeId: string,
		input: IssueEnvelopeInput
	): Promise<IssueEnvelopeResult> {
		assertIssueInput(input.expectedGeneration, input.recipients);
		const canonicalRecipients: readonly IssueCanonicalRecipient[] = canonicalizeIssueRecipients(
			input.recipients
		);
		const requestFingerprint: string = await fingerprintIssueRequest({
			expectedGeneration: input.expectedGeneration,
			recipients: canonicalRecipients
		});
		const actorType: 'user' | 'agent' = envelopeActorType(actor);
		const key = {
			envelopeId,
			actorType,
			actorId: actor.id,
			idempotencyKey: input.idempotencyKey,
			requestFingerprint
		};

		const preparation: IssuePreparation = await this.#store.prepareIssue(
			key,
			input.expectedGeneration
		);
		if (preparation.outcome !== 'ready') return preparation;

		const recipients: readonly Recipient[] = canonicalRecipients.map(
			(recipient: IssueCanonicalRecipient): Recipient => ({
				id: this.#newId(),
				envelopeId,
				email: recipient.email,
				name: recipient.name,
				role: 'cc',
				locale: recipient.locale,
				routingOrder: 1,
				status: 'pending'
			})
		);

		const revision: ImmutableDraftRevision | null = pinnedRevision(preparation.envelope);
		if (revision === null) return { outcome: 'integrity_error' };

		let sentDocumentSet: SentDocumentSetArtifact;
		try {
			sentDocumentSet = await this.#documentPdf.publish(revision, {
				title: preparation.envelope.title,
				fieldGeneration: preparation.envelope.fieldGeneration,
				recipients
			});
		} catch (error: unknown) {
			console.error(
				JSON.stringify({
					event: 'envelope_issue_document_pdf_failed',
					code: error instanceof Error ? error.name : 'unknown'
				})
			);
			if (error instanceof SendCompletionBudgetError) return { outcome: 'send_budget_exceeded' };
			return { outcome: 'document_render_failed' };
		}

		const issuedAt: string = new Date().toISOString();
		const commitSha: string = requiredHead(preparation.envelope.repositoryHead);
		const issueAuditEventId: string = this.#newId();
		const completedAuditEventId: string = this.#newId();

		const issuePayloadJson: string = issueAuditPayloadJson({
			commitSha,
			generation: preparation.envelope.repositoryGeneration,
			recipients: recipients.map((recipient: Recipient): IssueAuditRecipientDeclaration => ({
				id: recipient.id,
				role: 'cc',
				routingOrder: 1
			})),
			documentSetHash: sentDocumentSet.documentSetHash,
			documentCount: sentDocumentSet.documentCount,
			documents: sentAuditDocuments(sentDocumentSet.documents)
		});
		const issueAuditEventHash: string = await hashAuditEventV3(
			{
				sequence: preparation.auditHead.sequence + 1,
				eventType: 'envelope.issued',
				actorType,
				actorId: actor.id,
				occurredAt: issuedAt,
				payload: JSON.parse(issuePayloadJson) as unknown,
				previousHash: preparation.auditHead.eventHash
			},
			{ envelopeId }
		);

		const completedPayloadJson: string = issueCompletedAuditPayloadJson({
			completedAt: issuedAt,
			issueAuditEventId,
			sentCommitSha: commitSha
		});
		const completedAuditEventHash: string = await hashAuditEventV3(
			{
				sequence: preparation.auditHead.sequence + 2,
				eventType: 'envelope.completed',
				actorType,
				actorId: actor.id,
				occurredAt: issuedAt,
				payload: JSON.parse(completedPayloadJson) as unknown,
				previousHash: issueAuditEventHash
			},
			{ envelopeId }
		);

		const command: PublishIssuedEnvelopeCommand = {
			...key,
			sentDocumentSet,
			expectedGeneration: input.expectedGeneration,
			commitSha,
			recipients,
			issuedAt,
			expectedAuditSequence: preparation.auditHead.sequence,
			previousAuditHash: preparation.auditHead.eventHash,
			issueAuditEventId,
			issueAuditEventHash,
			issueAuditPayloadJson: issuePayloadJson,
			completedAuditEventId,
			completedAuditEventHash,
			completedAuditPayloadJson: completedPayloadJson
		};
		const published: PublishIssuedEnvelopeResult = await this.#store.publishIssue(command);
		return published;
	}
}

function assertIssueInput(
	expectedGeneration: number,
	recipients: readonly IssueRecipientInput[]
): void {
	if (
		!Number.isSafeInteger(expectedGeneration) ||
		expectedGeneration < 1 ||
		expectedGeneration > 2_147_483_647
	) {
		throw new InvalidIssueCommandError('Expected generation is outside the supported range');
	}
	if (recipients.length > 50) {
		throw new InvalidIssueCommandError('Issued envelopes accept at most 50 CC recipients');
	}
	const emails: Set<string> = new Set<string>();
	for (const recipient of recipients) {
		if (recipient.role !== 'cc') {
			throw new InvalidIssueCommandError('Issued envelopes only accept cc recipients');
		}
		const normalizedEmail: string = normalizeRecipientEmail(recipient.email);
		const normalizedName: string = normalizeRecipientName(recipient.name);
		if (!isValidRecipientEmail(normalizedEmail)) {
			throw new InvalidIssueCommandError('Recipient email is invalid');
		}
		if (!isValidRecipientName(normalizedName)) {
			throw new InvalidIssueCommandError('Recipient name is invalid');
		}
		if (recipient.locale !== 'en' && recipient.locale !== 'ja') {
			throw new InvalidIssueCommandError('Recipient locale is invalid');
		}
		if (emails.has(normalizedEmail)) {
			throw new InvalidIssueCommandError('Recipient email addresses must be unique');
		}
		emails.add(normalizedEmail);
	}
}

function pinnedRevision(envelope: {
	id: string;
	repositoryHead: string | null;
	repositoryArchiveKey: string | null;
	repositoryArchiveSha256: string | null;
}): ImmutableDraftRevision | null {
	if (
		envelope.repositoryHead === null ||
		envelope.repositoryArchiveKey === null ||
		envelope.repositoryArchiveSha256 === null
	) {
		return null;
	}
	return {
		envelopeId: envelope.id,
		commitSha: envelope.repositoryHead,
		archiveKey: envelope.repositoryArchiveKey,
		archiveSha256: envelope.repositoryArchiveSha256
	};
}

function requiredHead(value: string | null): string {
	if (value === null || value.length === 0) throw new Error('Issue preparation returned no commit');
	return value;
}
