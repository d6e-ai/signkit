import { describe, expect, it } from 'vitest';
import { FakeSentDocumentPdf } from '$lib/application/documents/sent-document-pdf-test-support';
import { hashAuditEventV3 } from '$lib/domain/audit';
import {
	canonicalizeIssueRecipients,
	fingerprintIssueRequest,
	issueAuditPayloadJson,
	issueCompletedAuditPayloadJson,
	validStoredIssueReceipt
} from '$lib/domain/commands/issue';
import type { Envelope, Recipient } from '$lib/domain/envelope';
import type {
	EnvelopeIssueStore,
	IssuePreparation,
	PublishIssuedEnvelopeCommand,
	PublishIssuedEnvelopeResult
} from '$lib/ports/envelope-issue-store';
import { EnvelopeIssueApplication, InvalidIssueCommandError } from './issue';
import type { EnvelopeRequestActor } from './model';
import { SendCompletionBudgetError } from './send-completion-budget';

const ENVELOPE_ID: string = '01920000-0000-7000-8000-000000000101';
const COMMIT_SHA: string = '0123456789abcdef0123456789abcdef01234567';
const ARCHIVE_SHA: string = 'a'.repeat(64);
const ACTOR: EnvelopeRequestActor = {
	id: '01920000-0000-7000-8000-000000000199',
	createdByUserId: 'user-owner',
	actorType: 'agent'
};

function draftEnvelope(overrides: Partial<Envelope> = {}): Envelope {
	return {
		id: ENVELOPE_ID,
		createdByUserId: 'user-owner',
		title: 'Service Certificate',
		status: 'draft',
		repositoryGeneration: 1,
		repositoryHead: COMMIT_SHA,
		repositoryArchiveKey: `envelopes/${ENVELOPE_ID}/draft.git.gz`,
		repositoryArchiveSha256: ARCHIVE_SHA,
		sentCommitSha: null,
		fieldGeneration: 0,
		createdAt: '2026-12-31T00:00:00.000Z',
		updatedAt: '2026-12-31T00:01:00.000Z',
		...overrides
	};
}

class FakeEnvelopeIssueStore implements EnvelopeIssueStore {
	preparation: IssuePreparation = {
		outcome: 'ready',
		envelope: draftEnvelope(),
		auditHead: {
			eventId: '01920000-0000-7000-8000-000000000102',
			eventType: 'draft.revision_created',
			sequence: 2,
			eventHash: 'b'.repeat(64)
		}
	};
	publishedCommands: PublishIssuedEnvelopeCommand[] = [];
	publishOutcome?: PublishIssuedEnvelopeResult;

	async prepareIssue(): Promise<IssuePreparation> {
		return this.preparation;
	}

	async publishIssue(command: PublishIssuedEnvelopeCommand): Promise<PublishIssuedEnvelopeResult> {
		this.publishedCommands.push(command);
		if (this.publishOutcome !== undefined) return this.publishOutcome;
		return {
			outcome: 'published',
			result: {
				envelopeId: command.envelopeId,
				status: 'completed',
				generation: command.expectedGeneration,
				commitSha: command.commitSha,
				documentSetHash: command.sentDocumentSet.documentSetHash,
				recipients: command.recipients,
				completedAt: command.issuedAt,
				issueAuditEventId: command.issueAuditEventId,
				completedAuditEventId: command.completedAuditEventId
			}
		};
	}
}

describe('EnvelopeIssueApplication', () => {
	it('issues a draft envelope with zero recipients and chains envelope.issued -> envelope.completed', async () => {
		const store = new FakeEnvelopeIssueStore();
		const app = new EnvelopeIssueApplication(store, new FakeSentDocumentPdf());
		const res = await app.issue(ACTOR, ENVELOPE_ID, {
			idempotencyKey: 'issue-001',
			expectedGeneration: 1,
			recipients: []
		});

		expect(res.outcome).toBe('published');
		if (res.outcome !== 'published') return;
		expect(res.result.status).toBe('completed');
		expect(res.result.recipients).toEqual([]);
		expect(store.publishedCommands).toHaveLength(1);

		const cmd: PublishIssuedEnvelopeCommand = store.publishedCommands[0];
		expect(cmd.actorType).toBe('agent');
		expect(cmd.expectedAuditSequence).toBe(2);

		const recomputedIssueHash: string = await hashAuditEventV3(
			{
				sequence: 3,
				eventType: 'envelope.issued',
				actorType: 'agent',
				actorId: ACTOR.id,
				occurredAt: cmd.issuedAt,
				payload: JSON.parse(cmd.issueAuditPayloadJson),
				previousHash: cmd.previousAuditHash
			},
			{ envelopeId: ENVELOPE_ID }
		);
		expect(cmd.issueAuditEventHash).toBe(recomputedIssueHash);

		const recomputedCompletedHash: string = await hashAuditEventV3(
			{
				sequence: 4,
				eventType: 'envelope.completed',
				actorType: 'agent',
				actorId: ACTOR.id,
				occurredAt: cmd.issuedAt,
				payload: JSON.parse(cmd.completedAuditPayloadJson),
				previousHash: cmd.issueAuditEventHash
			},
			{ envelopeId: ENVELOPE_ID }
		);
		expect(cmd.completedAuditEventHash).toBe(recomputedCompletedHash);
	});

	it('normalizes optional CC recipients without leaking PII into audit payloads', async () => {
		const store = new FakeEnvelopeIssueStore();
		const app = new EnvelopeIssueApplication(store, new FakeSentDocumentPdf());
		const res = await app.issue(ACTOR, ENVELOPE_ID, {
			idempotencyKey: 'issue-cc-1',
			expectedGeneration: 1,
			recipients: [
				{ email: 'B@Example.com', name: '  Bob  ', role: 'cc', locale: 'en' },
				{ email: 'a@example.com', name: 'Alice', role: 'cc', locale: 'ja' }
			]
		});

		expect(res.outcome).toBe('published');
		const cmd = store.publishedCommands[0];
		expect(cmd.recipients.map((r) => r.email)).toEqual(['a@example.com', 'b@example.com']);
		expect(cmd.recipients.map((r) => r.name)).toEqual(['Alice', 'Bob']);
		expect(cmd.issueAuditPayloadJson).not.toContain('a@example.com');
		expect(cmd.issueAuditPayloadJson).not.toContain('Alice');
		expect(cmd.completedAuditPayloadJson).not.toContain('a@example.com');
	});

	it('rejects duplicate emails, non-cc roles, and >50 recipients before touching the store', async () => {
		const store = new FakeEnvelopeIssueStore();
		const app = new EnvelopeIssueApplication(store, new FakeSentDocumentPdf());

		await expect(
			app.issue(ACTOR, ENVELOPE_ID, {
				idempotencyKey: 'dup',
				expectedGeneration: 1,
				recipients: [
					{ email: 'dup@example.com', name: 'One', role: 'cc', locale: 'en' },
					{ email: 'DUP@example.com', name: 'Two', role: 'cc', locale: 'ja' }
				]
			})
		).rejects.toThrow(InvalidIssueCommandError);

		await expect(
			app.issue(ACTOR, ENVELOPE_ID, {
				idempotencyKey: 'bad-role',
				expectedGeneration: 1,
				recipients: [
					{
						email: 'signer@example.com',
						name: 'Signer',
						role: 'signer' as unknown as 'cc',
						locale: 'en'
					}
				]
			})
		).rejects.toThrow(InvalidIssueCommandError);

		const tooMany = Array.from({ length: 51 }, (_, i) => ({
			email: `user${i}@example.com`,
			name: `User ${i}`,
			role: 'cc' as const,
			locale: 'en' as const
		}));
		await expect(
			app.issue(ACTOR, ENVELOPE_ID, {
				idempotencyKey: 'too-many',
				expectedGeneration: 1,
				recipients: tooMany
			})
		).rejects.toThrow(InvalidIssueCommandError);
	});

	it('maps SendCompletionBudgetError to send_budget_exceeded', async () => {
		const store = new FakeEnvelopeIssueStore();
		const failingPdf = new FakeSentDocumentPdf();
		failingPdf.publish = async () => {
			throw new SendCompletionBudgetError('too_many_documents', 'too large');
		};
		const app = new EnvelopeIssueApplication(store, failingPdf);
		const res = await app.issue(ACTOR, ENVELOPE_ID, {
			idempotencyKey: 'budget-fail',
			expectedGeneration: 1,
			recipients: []
		});
		expect(res).toEqual({ outcome: 'send_budget_exceeded' });
		expect(store.publishedCommands).toHaveLength(0);
	});

	it('sorts recipients by deterministic code points and rejects tampered stored receipts', async () => {
		const sorted = canonicalizeIssueRecipients([
			{ email: 'b@example.com', name: 'B', role: 'cc', locale: 'en' },
			{ email: 'a_1@example.com', name: 'A1', role: 'cc', locale: 'en' },
			{ email: 'a-1@example.com', name: 'A-', role: 'cc', locale: 'en' }
		]);
		// '-' (0x2d) < '_' (0x5f) < 'b' (0x62) in UTF-16/Unicode code-point order.
		expect(sorted.map((entry) => entry.email)).toEqual([
			'a-1@example.com',
			'a_1@example.com',
			'b@example.com'
		]);

		const recA: Recipient = {
			id: '01930000-0000-7000-8000-000000000001',
			envelopeId: ENVELOPE_ID,
			email: 'a@example.com',
			name: 'Alice',
			role: 'cc',
			locale: 'en',
			routingOrder: 1,
			status: 'pending'
		};
		const recB: Recipient = {
			id: '01930000-0000-7000-8000-000000000002',
			envelopeId: ENVELOPE_ID,
			email: 'b@example.com',
			name: 'Bob',
			role: 'cc',
			locale: 'ja',
			routingOrder: 1,
			status: 'pending'
		};
		const issuedAt: string = '2026-12-31T00:02:00.000Z';
		const issueAuditEventId: string = '01960000-0000-7000-8000-000000000001';
		const sentDoc = {
			id: '01950000-0000-7000-8000-000000000001',
			sha256: 'c'.repeat(64),
			byteSize: 1024,
			pageCount: 1
		};
		const baseRow = {
			envelopeId: ENVELOPE_ID,
			expectedGeneration: 1,
			commitSha: COMMIT_SHA,
			documentSetHash: 'd'.repeat(64),
			documentCount: 1,
			sentDocumentsJson: JSON.stringify([sentDoc]),
			requestHash: await fingerprintIssueRequest({
				expectedGeneration: 1,
				recipients: [
					{ email: recA.email, name: recA.name, role: 'cc', locale: 'en', routingOrder: 1 },
					{ email: recB.email, name: recB.name, role: 'cc', locale: 'ja', routingOrder: 1 }
				]
			}),
			issuedAt,
			issueAuditEventId,
			issueAuditPayloadJson: issueAuditPayloadJson({
				commitSha: COMMIT_SHA,
				generation: 1,
				recipients: [
					{ id: recA.id, role: 'cc', routingOrder: 1 },
					{ id: recB.id, role: 'cc', routingOrder: 1 }
				],
				documentSetHash: 'd'.repeat(64),
				documentCount: 1,
				documents: [sentDoc]
			}),
			completedAuditPayloadJson: issueCompletedAuditPayloadJson({
				completedAt: issuedAt,
				issueAuditEventId,
				sentCommitSha: COMMIT_SHA
			})
		};

		expect(await validStoredIssueReceipt(baseRow, [recA, recB])).toBe(true);
		// Unsorted recipients must fail closed (never silently re-sorted).
		expect(await validStoredIssueReceipt(baseRow, [recB, recA])).toBe(false);
		// Duplicate recipient ID must fail closed.
		expect(await validStoredIssueReceipt(baseRow, [recA, { ...recB, id: recA.id }])).toBe(false);
		// Un-normalized email must fail closed.
		expect(
			await validStoredIssueReceipt(baseRow, [{ ...recA, email: 'A@example.com' }, recB])
		).toBe(false);
		// Malformed sentDocumentsJson must fail closed.
		expect(
			await validStoredIssueReceipt(
				{ ...baseRow, sentDocumentsJson: JSON.stringify([{ ...sentDoc, extra: 1 }]) },
				[recA, recB]
			)
		).toBe(false);
	});
});
