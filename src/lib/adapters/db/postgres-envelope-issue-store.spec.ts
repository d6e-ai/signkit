import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { fakeSentDocumentSetArtifact } from '$lib/application/documents/sent-document-pdf-test-support';
import { sentAuditDocuments } from '$lib/application/documents/sent-document-pdf';
import {
	fingerprintIssueRequest,
	issueAuditPayloadJson,
	issueCompletedAuditPayloadJson
} from '$lib/domain/commands/issue';
import type { Recipient } from '$lib/domain/envelope';
import type {
	IssueCommandKey,
	PublishIssuedEnvelopeCommand
} from '$lib/ports/envelope-issue-store';
import { PostgresEnvelopeIssueStore } from './postgres-envelope-issue-store';

interface RecordedQuery {
	text: string;
	values: readonly unknown[];
}

type ScriptedStep = readonly object[] | Error;

class ScriptedPostgres {
	readonly queries: RecordedQuery[] = [];
	readonly #steps: readonly ScriptedStep[];
	#index: number = 0;

	constructor(steps: readonly ScriptedStep[]) {
		this.#steps = steps.map((step): ScriptedStep => (step instanceof Error ? step : [...step]));
	}

	client(): ReturnType<typeof postgres> {
		const query = async (strings: TemplateStringsArray, ...values: readonly unknown[]) => {
			this.queries.push({ text: strings.join('?').replaceAll(/\s+/g, ' ').trim(), values });
			const step: ScriptedStep | undefined = this.#steps[this.#index];
			this.#index += 1;
			if (step === undefined) throw new Error('Unexpected PostgreSQL query');
			if (step instanceof Error) throw step;
			return step;
		};
		const client = query as unknown as ReturnType<typeof postgres>;
		client.begin = (async (
			callback: (transaction: postgres.TransactionSql) => Promise<unknown>
		): Promise<unknown> =>
			await callback(client as unknown as postgres.TransactionSql)) as ReturnType<
			typeof postgres
		>['begin'];
		return client;
	}
}

const ENVELOPE_ID: string = '01920000-0000-7000-8000-000000000401';
const ACTOR_ID: string = '01920000-0000-7000-8000-000000000499';
const COMMIT_SHA: string = '0123456789abcdef0123456789abcdef01234567';
const CC_ID: string = '01930000-0000-7000-8000-000000000401';
const ISSUE_AUDIT_ID: string = '01960000-0000-7000-8000-000000000403';
const COMPLETED_AUDIT_ID: string = '01960000-0000-7000-8000-000000000404';
const ISSUED_AT: string = '2026-12-31T00:02:00.000Z';

function draftEnvelopeRow(): Record<string, unknown> {
	return {
		id: ENVELOPE_ID,
		createdByUserId: 'user-owner',
		title: 'Certificate',
		status: 'draft',
		repositoryGeneration: 1,
		repositoryHead: COMMIT_SHA,
		repositoryArchiveKey: 'archives/issue.git.gz',
		repositoryArchiveSha256: 'a'.repeat(64),
		sentCommitSha: null,
		fieldGeneration: 0,
		createdAt: '2026-12-31T00:00:00.000Z',
		updatedAt: '2026-12-31T00:01:00.000Z'
	};
}

async function issueCommand(
	recipients: readonly Recipient[] = []
): Promise<PublishIssuedEnvelopeCommand> {
	const sentDocumentSet = fakeSentDocumentSetArtifact(ENVELOPE_ID);
	const requestFingerprint: string = await fingerprintIssueRequest({
		expectedGeneration: 1,
		recipients: recipients.map((recipient) => ({
			email: recipient.email,
			name: recipient.name,
			role: 'cc',
			locale: recipient.locale,
			routingOrder: 1
		}))
	});
	const issueAuditPayloadJsonText: string = issueAuditPayloadJson({
		commitSha: COMMIT_SHA,
		generation: 1,
		recipients: recipients.map((recipient) => ({
			id: recipient.id,
			role: 'cc',
			routingOrder: 1
		})),
		documentSetHash: sentDocumentSet.documentSetHash,
		documentCount: sentDocumentSet.documentCount,
		documents: sentAuditDocuments(sentDocumentSet.documents)
	});
	const completedAuditPayloadJsonText: string = issueCompletedAuditPayloadJson({
		completedAt: ISSUED_AT,
		issueAuditEventId: ISSUE_AUDIT_ID,
		sentCommitSha: COMMIT_SHA
	});
	return {
		envelopeId: ENVELOPE_ID,
		actorType: 'agent',
		actorId: ACTOR_ID,
		idempotencyKey: 'pg-issue-1',
		requestFingerprint,
		expectedGeneration: 1,
		commitSha: COMMIT_SHA,
		recipients,
		sentDocumentSet,
		issuedAt: ISSUED_AT,
		expectedAuditSequence: 2,
		previousAuditHash: 'b'.repeat(64),
		issueAuditEventId: ISSUE_AUDIT_ID,
		issueAuditEventHash: 'c'.repeat(64),
		issueAuditPayloadJson: issueAuditPayloadJsonText,
		completedAuditEventId: COMPLETED_AUDIT_ID,
		completedAuditEventHash: 'd'.repeat(64),
		completedAuditPayloadJson: completedAuditPayloadJsonText
	};
}

describe('PostgresEnvelopeIssueStore', () => {
	it('publishes an issued envelope with optional CC recipients and replays durably', async () => {
		const ccRecipient: Recipient = {
			id: CC_ID,
			envelopeId: ENVELOPE_ID,
			email: 'notify@example.com',
			name: 'Notifier',
			role: 'cc',
			locale: 'ja',
			routingOrder: 1,
			status: 'pending'
		};
		const command = await issueCommand([ccRecipient]);
		const database = new ScriptedPostgres([
			[], // pre-tx resolveCommand
			[
				{
					status: 'draft',
					repositoryGeneration: 1,
					repositoryHead: COMMIT_SHA,
					sentCommitSha: null
				}
			], // SELECT ... FOR UPDATE
			[], // in-tx resolveCommand
			[{ count: 0 }], // envelope_field count
			[
				{
					id: '01960000-0000-7000-8000-000000000402',
					sequence: 2,
					eventHash: command.previousAuditHash,
					eventType: 'draft.revision_created'
				}
			], // audit head
			[], // DELETE FROM recipient
			[], // INSERT INTO recipient
			[], // INSERT INTO envelope_sent_document
			[{ count: 1 }], // COUNT(*) envelope_sent_document
			[], // INSERT INTO envelope_sent_document_set
			[{ id: ENVELOPE_ID }], // UPDATE envelope RETURNING id
			[], // INSERT envelope.issued
			[], // INSERT envelope.completed
			[] // INSERT envelope_issue_command
		]);

		const published = await new PostgresEnvelopeIssueStore(database.client()).publishIssue(command);
		expect(published.outcome).toBe('published');
		expect(database.queries.some((q) => q.text.includes('DELETE FROM recipient'))).toBe(true);
		expect(database.queries.some((q) => q.text.includes('RETURNING id'))).toBe(true);

		// Durable replay resolves the stored command + both audit rows.
		const replayRow = {
			envelopeId: ENVELOPE_ID,
			actorType: 'agent',
			actorId: ACTOR_ID,
			requestHash: command.requestFingerprint,
			expectedGeneration: 1,
			commitSha: COMMIT_SHA,
			documentSetHash: command.sentDocumentSet.documentSetHash,
			documentCount: 1,
			sentDocumentsJson: JSON.stringify(sentAuditDocuments(command.sentDocumentSet.documents)),
			recipientCount: 1,
			recipientsJson: JSON.stringify([ccRecipient]),
			issuedAt: ISSUED_AT,
			previousAuditHash: command.previousAuditHash,
			issueAuditEventId: ISSUE_AUDIT_ID,
			issueAuditSequence: 3,
			issueAuditEventHash: command.issueAuditEventHash,
			issueAuditPayloadJson: command.issueAuditPayloadJson,
			completedAuditEventId: COMPLETED_AUDIT_ID,
			completedAuditSequence: 4,
			completedAuditEventHash: command.completedAuditEventHash,
			completedAuditPayloadJson: command.completedAuditPayloadJson,
			issueEvidenceEventId: ISSUE_AUDIT_ID,
			issueEvidenceEnvelopeId: ENVELOPE_ID,
			issueEvidenceSequence: 3,
			issueEvidenceEventType: 'envelope.issued',
			issueEvidenceActorType: 'agent',
			issueEvidenceActorId: ACTOR_ID,
			issueEvidencePayloadJson: command.issueAuditPayloadJson,
			issueEvidencePreviousHash: command.previousAuditHash,
			issueEvidenceEventHash: command.issueAuditEventHash,
			issueEvidenceOccurredAt: ISSUED_AT,
			completedEvidenceEventId: COMPLETED_AUDIT_ID,
			completedEvidenceEnvelopeId: ENVELOPE_ID,
			completedEvidenceSequence: 4,
			completedEvidenceEventType: 'envelope.completed',
			completedEvidenceActorType: 'agent',
			completedEvidenceActorId: ACTOR_ID,
			completedEvidencePayloadJson: command.completedAuditPayloadJson,
			completedEvidencePreviousHash: command.issueAuditEventHash,
			completedEvidenceEventHash: command.completedAuditEventHash,
			completedEvidenceOccurredAt: ISSUED_AT
		};
		const replayDb = new ScriptedPostgres([[replayRow]]);
		const key: IssueCommandKey = {
			envelopeId: ENVELOPE_ID,
			actorType: 'agent',
			actorId: ACTOR_ID,
			idempotencyKey: 'pg-issue-1',
			requestFingerprint: command.requestFingerprint
		};
		const replayed = await new PostgresEnvelopeIssueStore(replayDb.client()).prepareIssue(key, 1);
		expect(replayed.outcome).toBe('replayed');
	});

	it('returns integrity_error on invalid recipients, sent-document count mismatch, or zero-row UPDATE RETURNING', async () => {
		const badRecipientCommand = await issueCommand([
			{
				id: CC_ID,
				envelopeId: ENVELOPE_ID,
				email: 'bad@example.com',
				name: 'Bad',
				role: 'signer' as unknown as 'cc',
				locale: 'en',
				routingOrder: 1,
				status: 'pending'
			}
		]);
		const badRecipientDb = new ScriptedPostgres([
			[],
			[
				{
					status: 'draft',
					repositoryGeneration: 1,
					repositoryHead: COMMIT_SHA,
					sentCommitSha: null
				}
			],
			[],
			[{ count: 0 }]
		]);
		await expect(
			new PostgresEnvelopeIssueStore(badRecipientDb.client()).publishIssue(badRecipientCommand)
		).resolves.toEqual({ outcome: 'integrity_error' });

		const command = await issueCommand([]);
		const countMismatchDb = new ScriptedPostgres([
			[],
			[
				{
					status: 'draft',
					repositoryGeneration: 1,
					repositoryHead: COMMIT_SHA,
					sentCommitSha: null
				}
			],
			[],
			[{ count: 0 }],
			[
				{
					id: '01960000-0000-7000-8000-000000000402',
					sequence: 2,
					eventHash: command.previousAuditHash,
					eventType: 'draft.revision_created'
				}
			],
			[],
			[],
			[{ count: 0 }] // mismatch against documentCount = 1
		]);
		await expect(
			new PostgresEnvelopeIssueStore(countMismatchDb.client()).publishIssue(command)
		).resolves.toEqual({ outcome: 'integrity_error' });

		const zeroReturningDb = new ScriptedPostgres([
			[],
			[
				{
					status: 'draft',
					repositoryGeneration: 1,
					repositoryHead: COMMIT_SHA,
					sentCommitSha: null
				}
			],
			[],
			[{ count: 0 }],
			[
				{
					id: '01960000-0000-7000-8000-000000000402',
					sequence: 2,
					eventHash: command.previousAuditHash,
					eventType: 'draft.revision_created'
				}
			],
			[],
			[],
			[{ count: 1 }],
			[],
			[] // UPDATE envelope RETURNING id returned 0 rows
		]);
		await expect(
			new PostgresEnvelopeIssueStore(zeroReturningDb.client()).publishIssue(command)
		).resolves.toEqual({ outcome: 'integrity_error' });
	});

	it('classifies 23505 unique violations into audit_conflict only when audit head actually advanced, and rethrows non-audit 23505', async () => {
		const command = await issueCommand([]);
		const uniqueError = Object.assign(new Error('duplicate key value'), { code: '23505' });

		// Audit head advanced -> audit_conflict
		const auditRaceDb = new ScriptedPostgres([
			[],
			[
				{
					status: 'draft',
					repositoryGeneration: 1,
					repositoryHead: COMMIT_SHA,
					sentCommitSha: null
				}
			],
			[],
			[{ count: 0 }],
			[
				{
					id: '01960000-0000-7000-8000-000000000402',
					sequence: 2,
					eventHash: command.previousAuditHash,
					eventType: 'draft.revision_created'
				}
			],
			[],
			[],
			[{ count: 1 }],
			[],
			[{ id: ENVELOPE_ID }],
			uniqueError, // audit_event insert collides
			// catch block: resolveCommand -> [], prepareIssue -> resolveCommand [], envelope, countFields, advanced auditHead
			[],
			[],
			[draftEnvelopeRow()],
			[{ count: 0 }],
			[
				{
					id: '01960000-0000-7000-8000-000000000499',
					sequence: 3,
					eventHash: 'f'.repeat(64),
					eventType: 'draft.revision_created'
				}
			]
		]);
		await expect(
			new PostgresEnvelopeIssueStore(auditRaceDb.client()).publishIssue(command)
		).resolves.toEqual({ outcome: 'audit_conflict' });

		// Audit head unchanged -> non-audit 23505 must be rethrown (not masked as audit_conflict)
		const nonAuditUniqueDb = new ScriptedPostgres([
			[],
			[
				{
					status: 'draft',
					repositoryGeneration: 1,
					repositoryHead: COMMIT_SHA,
					sentCommitSha: null
				}
			],
			[],
			[{ count: 0 }],
			[
				{
					id: '01960000-0000-7000-8000-000000000402',
					sequence: 2,
					eventHash: command.previousAuditHash,
					eventType: 'draft.revision_created'
				}
			],
			[],
			uniqueError, // unexpected unique violation while audit head did not move
			[],
			[],
			[draftEnvelopeRow()],
			[{ count: 0 }],
			[
				{
					id: '01960000-0000-7000-8000-000000000402',
					sequence: 2,
					eventHash: command.previousAuditHash,
					eventType: 'draft.revision_created'
				}
			]
		]);
		await expect(
			new PostgresEnvelopeIssueStore(nonAuditUniqueDb.client()).publishIssue(command)
		).rejects.toThrow('duplicate key value');
	});

	it('returns integrity_error for corrupt repositoryHead/generation mismatch, invalid stored timestamps, and extra recipient keys', async () => {
		const command = await issueCommand([]);
		const key: IssueCommandKey = {
			envelopeId: ENVELOPE_ID,
			actorType: 'agent',
			actorId: ACTOR_ID,
			idempotencyKey: 'pg-issue-1',
			requestFingerprint: command.requestFingerprint
		};

		// repositoryHead is null while repositoryGeneration is 1 -> integrity_error (not empty_draft)
		const corruptHeadDb = new ScriptedPostgres([
			[],
			[{ ...draftEnvelopeRow(), repositoryHead: null, repositoryGeneration: 1 }]
		]);
		await expect(
			new PostgresEnvelopeIssueStore(corruptHeadDb.client()).prepareIssue(key, 1)
		).resolves.toEqual({ outcome: 'integrity_error' });

		// Truly empty draft (null head + generation 0) -> empty_draft
		const emptyDraftDb = new ScriptedPostgres([
			[],
			[{ ...draftEnvelopeRow(), repositoryHead: null, repositoryGeneration: 0 }]
		]);
		await expect(
			new PostgresEnvelopeIssueStore(emptyDraftDb.client()).prepareIssue(key, 1)
		).resolves.toEqual({ outcome: 'empty_draft' });

		// Invalid stored timestamp in replay -> integrity_error (must not throw RangeError)
		const badTimestampRow = {
			envelopeId: ENVELOPE_ID,
			actorType: 'agent',
			actorId: ACTOR_ID,
			requestHash: command.requestFingerprint,
			expectedGeneration: 1,
			commitSha: COMMIT_SHA,
			documentSetHash: command.sentDocumentSet.documentSetHash,
			documentCount: 1,
			sentDocumentsJson: JSON.stringify(sentAuditDocuments(command.sentDocumentSet.documents)),
			recipientCount: 0,
			recipientsJson: '[]',
			issuedAt: 'not-a-valid-date',
			previousAuditHash: command.previousAuditHash,
			issueAuditEventId: ISSUE_AUDIT_ID,
			issueAuditSequence: 3,
			issueAuditEventHash: command.issueAuditEventHash,
			issueAuditPayloadJson: command.issueAuditPayloadJson,
			completedAuditEventId: COMPLETED_AUDIT_ID,
			completedAuditSequence: 4,
			completedAuditEventHash: command.completedAuditEventHash,
			completedAuditPayloadJson: command.completedAuditPayloadJson,
			issueEvidenceEventId: ISSUE_AUDIT_ID,
			issueEvidenceEnvelopeId: ENVELOPE_ID,
			issueEvidenceSequence: 3,
			issueEvidenceEventType: 'envelope.issued',
			issueEvidenceActorType: 'agent',
			issueEvidenceActorId: ACTOR_ID,
			issueEvidencePayloadJson: command.issueAuditPayloadJson,
			issueEvidencePreviousHash: command.previousAuditHash,
			issueEvidenceEventHash: command.issueAuditEventHash,
			issueEvidenceOccurredAt: 'not-a-valid-date',
			completedEvidenceEventId: COMPLETED_AUDIT_ID,
			completedEvidenceEnvelopeId: ENVELOPE_ID,
			completedEvidenceSequence: 4,
			completedEvidenceEventType: 'envelope.completed',
			completedEvidenceActorType: 'agent',
			completedEvidenceActorId: ACTOR_ID,
			completedEvidencePayloadJson: command.completedAuditPayloadJson,
			completedEvidencePreviousHash: command.issueAuditEventHash,
			completedEvidenceEventHash: command.completedAuditEventHash,
			completedEvidenceOccurredAt: 'not-a-valid-date'
		};
		const badTimestampDb = new ScriptedPostgres([[badTimestampRow]]);
		await expect(
			new PostgresEnvelopeIssueStore(badTimestampDb.client()).prepareIssue(key, 1)
		).resolves.toEqual({ outcome: 'integrity_error' });

		// Extra property in stored recipients_json -> integrity_error
		const extraKeyDb = new ScriptedPostgres([
			[
				{
					...badTimestampRow,
					issuedAt: ISSUED_AT,
					issueEvidenceOccurredAt: ISSUED_AT,
					completedEvidenceOccurredAt: ISSUED_AT,
					recipientCount: 1,
					recipientsJson: JSON.stringify([
						{
							id: CC_ID,
							envelopeId: ENVELOPE_ID,
							email: 'notify@example.com',
							name: 'Notifier',
							role: 'cc',
							locale: 'ja',
							routingOrder: 1,
							status: 'pending',
							unexpected: true
						}
					])
				}
			]
		]);
		await expect(
			new PostgresEnvelopeIssueStore(extraKeyDb.client()).prepareIssue(key, 1)
		).resolves.toEqual({ outcome: 'integrity_error' });
	});
});
