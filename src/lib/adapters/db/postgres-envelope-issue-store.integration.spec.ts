import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeSentDocumentPdf } from '$lib/application/documents/sent-document-pdf-test-support';
import { EnvelopeIssueApplication } from '$lib/application/envelopes/issue';
import type { EnvelopeRequestActor } from '$lib/application/envelopes/model';
import { hashAuditEventV3 } from '$lib/domain/audit';
import { PostgresCompletionArtifactStore } from './postgres-completion-artifact-store';
import { PostgresDashboardStore } from './postgres-dashboard-store';
import { PostgresEnvelopeApplicationStore } from './postgres-envelope-application-store';
import { PostgresEnvelopeIssueStore } from './postgres-envelope-issue-store';
import { PostgresEnvelopeSentDocumentStore } from './postgres-envelope-sent-document-store';

const TEST_DATABASE_URL: string | undefined = process.env.POSTGRES_TEST_URL?.trim() || undefined;
const postgresDescribe = TEST_DATABASE_URL === undefined ? describe.skip : describe;

const USER_ID: string = 'user-pg-issue';
const ACTOR: EnvelopeRequestActor = {
	id: '01920000-0000-7000-8000-000000000599',
	createdByUserId: USER_ID,
	actorType: 'agent'
};
const ZERO_ENVELOPE_ID: string = '01920000-0000-7000-8000-000000000501';
const REOPEN_ENVELOPE_ID: string = '01920000-0000-7000-8000-000000000502';
const REJECT_ENVELOPE_ID: string = '01920000-0000-7000-8000-000000000503';
const SEARCH_ENVELOPE_ID: string = '01920000-0000-7000-8000-000000000504';
const COMMIT_SHA: string = '0123456789abcdef0123456789abcdef01234567';
const CREATED_AT: string = '2026-12-31T00:00:00.000Z';
const REVISED_AT: string = '2026-12-31T00:01:00.000Z';
const MIGRATION_PATHS: readonly string[] = readdirSync('migrations/postgres')
	.filter((name: string): boolean => /^\d{4}_.+\.sql$/.test(name))
	.sort()
	.map((name: string): string => `migrations/postgres/${name}`);

let sql: ReturnType<typeof postgres> | null = null;
const schemaName: string = `signkit_issue_${process.pid}_${randomUUID().replaceAll('-', '')}`;

async function seedDraft(
	db: ReturnType<typeof postgres>,
	envelopeId: string,
	title: string,
	withPriorReadyReopen: boolean = false
): Promise<void> {
	const h1: string = await hashAuditEventV3(
		{
			sequence: 1,
			eventType: 'envelope.created',
			actorType: 'user',
			actorId: USER_ID,
			occurredAt: CREATED_AT,
			payload: { title },
			previousHash: null
		},
		{ envelopeId }
	);
	const h2: string = await hashAuditEventV3(
		{
			sequence: 2,
			eventType: 'draft.revision_created',
			actorType: 'user',
			actorId: USER_ID,
			occurredAt: REVISED_AT,
			payload: { commitSha: COMMIT_SHA, generation: 1 },
			previousHash: h1
		},
		{ envelopeId }
	);

	await db`INSERT INTO envelope (
		id, created_by_user_id, title, status, repository_generation, repository_head,
		repository_archive_key, repository_archive_sha256, field_generation, created_at, updated_at
	) VALUES (
		${envelopeId}, ${USER_ID}, ${title}, 'draft', 1, ${COMMIT_SHA},
		'archives/pg-issue.git.gz', ${'a'.repeat(64)}, ${withPriorReadyReopen ? 1 : 0},
		${CREATED_AT}, ${REVISED_AT}
	)`;
	await db`INSERT INTO audit_event (
		id, envelope_id, sequence, event_type, actor_type, actor_id,
		payload_json, previous_hash, event_hash, occurred_at, hash_version
	) VALUES (
		${`01960000-0000-7000-8000-${envelopeId.slice(-12)}`}, ${envelopeId}, 1,
		'envelope.created', 'user', ${USER_ID}, ${JSON.stringify({ title })}, NULL, ${h1}, ${CREATED_AT}, 3
	), (
		${`01960000-0000-7000-8001-${envelopeId.slice(-12)}`}, ${envelopeId}, 2,
		'draft.revision_created', 'user', ${USER_ID},
		${JSON.stringify({ commitSha: COMMIT_SHA, generation: 1 })}, ${h1}, ${h2}, ${REVISED_AT}, 3
	)`;

	if (withPriorReadyReopen) {
		const readyEventId: string = `01960000-0000-7000-8002-${envelopeId.slice(-12)}`;
		const reopenEventId: string = `01960000-0000-7000-8003-${envelopeId.slice(-12)}`;
		const readyAt: string = '2026-12-31T00:01:10.000Z';
		const reopenedAt: string = '2026-12-31T00:01:20.000Z';
		const readyPayload = {
			commitSha: COMMIT_SHA,
			generation: 1,
			recipients: [{ id: '01930000-0000-7000-8000-000000000555', role: 'signer', routingOrder: 1 }]
		};
		const h3: string = await hashAuditEventV3(
			{
				sequence: 3,
				eventType: 'envelope.ready',
				actorType: 'user',
				actorId: USER_ID,
				occurredAt: readyAt,
				payload: readyPayload,
				previousHash: h2
			},
			{ envelopeId }
		);
		const reopenPayload = {
			readyAuditEventId: readyEventId,
			commitSha: COMMIT_SHA,
			generation: 1,
			fieldGeneration: 1
		};
		const h4: string = await hashAuditEventV3(
			{
				sequence: 4,
				eventType: 'envelope.reopened',
				actorType: 'user',
				actorId: USER_ID,
				occurredAt: reopenedAt,
				payload: reopenPayload,
				previousHash: h3
			},
			{ envelopeId }
		);
		await db`INSERT INTO audit_event (
			id, envelope_id, sequence, event_type, actor_type, actor_id,
			payload_json, previous_hash, event_hash, occurred_at, hash_version
		) VALUES (
			${readyEventId}, ${envelopeId}, 3, 'envelope.ready', 'user', ${USER_ID},
			${JSON.stringify(readyPayload)}, ${h2}, ${h3}, ${readyAt}, 3
		), (
			${reopenEventId}, ${envelopeId}, 4, 'envelope.reopened', 'user', ${USER_ID},
			${JSON.stringify(reopenPayload)}, ${h3}, ${h4}, ${reopenedAt}, 3
		)`;
		await db`INSERT INTO recipient (
			id, envelope_id, email, name, role, locale, routing_order, status,
			created_at, updated_at
		) VALUES (
			'01930000-0000-7000-8000-000000000555', ${envelopeId},
			'old-signer@example.com', 'Old Signer', 'signer', 'en', 1, 'pending',
			${readyAt}, ${readyAt}
		)`;
	}
}

postgresDescribe('PostgresEnvelopeIssueStore PG18 integration', () => {
	beforeAll(async () => {
		sql = postgres(TEST_DATABASE_URL as string, { max: 1, onnotice: (): void => undefined });
		await sql.unsafe(`CREATE SCHEMA "${schemaName}"`);
		await sql.unsafe(`SET search_path TO "${schemaName}"`);
		for (const path of MIGRATION_PATHS) await sql.unsafe(readFileSync(path, 'utf8'));

		await sql`INSERT INTO instance_member (user_id, role, status, created_at, updated_at)
			VALUES (${USER_ID}, 'owner', 'active', ${CREATED_AT}, ${CREATED_AT})`;
		await sql`INSERT INTO webhook_endpoint (
			id, url, description, status, events_json, secret_hash, signing_secret,
			secret_prefix, created_at, created_by_user_id
		) VALUES (
			'01980000-0000-7000-8000-000000000501',
			'https://hooks.example.com/pg-signkit',
			'PG one-way webhook',
			'active',
			'["envelope.issued","envelope.completed"]',
			${'a'.repeat(64)},
			${'s'.repeat(48)},
			'skwh1_pg',
			${CREATED_AT},
			${USER_ID}
		)`;

		await seedDraft(sql, ZERO_ENVELOPE_ID, 'PG Zero Certificate');
		await seedDraft(sql, REOPEN_ENVELOPE_ID, 'PG Reopened Certificate', true);
		await seedDraft(sql, REJECT_ENVELOPE_ID, 'PG Rejected Certificate');
		await seedDraft(sql, SEARCH_ENVELOPE_ID, 'PG Searched Certificate');
	});

	afterAll(async () => {
		if (sql !== null) {
			await sql.unsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
			await sql.end();
		}
	});

	it('atomically publishes 0-recipient issue, enqueues webhooks, replays idempotently, and feeds completion discovery', async () => {
		const db = sql as ReturnType<typeof postgres>;
		const app = new EnvelopeIssueApplication(
			new PostgresEnvelopeIssueStore(db),
			new FakeSentDocumentPdf()
		);

		const published = await app.issue(ACTOR, ZERO_ENVELOPE_ID, {
			idempotencyKey: 'pg-zero-1',
			expectedGeneration: 1,
			recipients: []
		});
		expect(published.outcome).toBe('published');
		if (published.outcome !== 'published') return;
		expect(published.result.status).toBe('completed');
		expect(published.result.recipients).toEqual([]);

		const sentDocSet = await new PostgresEnvelopeSentDocumentStore(db).findSet(
			ZERO_ENVELOPE_ID,
			COMMIT_SHA
		);
		expect(sentDocSet?.documentCount).toBe(1);

		const outbox = await db<{ event_type: string }[]>`
			SELECT event_type FROM webhook_outbox
			WHERE envelope_id = ${ZERO_ENVELOPE_ID}
			ORDER BY audit_event_id ASC`;
		expect(outbox.map((row) => row.event_type)).toEqual(['envelope.issued', 'envelope.completed']);

		const replay = await app.issue(ACTOR, ZERO_ENVELOPE_ID, {
			idempotencyKey: 'pg-zero-1',
			expectedGeneration: 1,
			recipients: []
		});
		expect(replay).toEqual({ outcome: 'replayed', result: published.result });

		const conflict = await app.issue(ACTOR, ZERO_ENVELOPE_ID, {
			idempotencyKey: 'pg-zero-1',
			expectedGeneration: 1,
			recipients: [{ email: 'cc@example.com', name: 'CC', role: 'cc', locale: 'ja' }]
		});
		expect(conflict).toEqual({ outcome: 'idempotency_conflict' });

		const claimed = await new PostgresCompletionArtifactStore(db).claimPendingCompletionArtifacts({
			claimToken: 'a'.repeat(43),
			claimedAt: '2026-12-31T00:05:00.000Z',
			staleBefore: '2026-12-31T00:00:00.000Z',
			discoveryLimit: 10,
			claimLimit: 10
		});
		expect(claimed.some((job) => job.envelopeId === ZERO_ENVELOPE_ID)).toBe(true);
	});

	it('replaces pre-reopen recipients with CC roster and clears readyAuditEventId on readDetail', async () => {
		const db = sql as ReturnType<typeof postgres>;
		const app = new EnvelopeIssueApplication(
			new PostgresEnvelopeIssueStore(db),
			new FakeSentDocumentPdf()
		);

		const issued = await app.issue(ACTOR, REOPEN_ENVELOPE_ID, {
			idempotencyKey: 'pg-reopen-cc',
			expectedGeneration: 1,
			recipients: [{ email: 'notify@example.com', name: 'Notifier', role: 'cc', locale: 'ja' }]
		});
		expect(issued.outcome).toBe('published');

		const detail = await new PostgresEnvelopeApplicationStore(db).readDetail(REOPEN_ENVELOPE_ID);
		expect(detail?.readyAuditEventId).toBeNull();
		expect(detail?.recipients).toHaveLength(1);
		expect(detail?.recipients[0]).toMatchObject({
			email: 'notify@example.com',
			role: 'cc',
			routingOrder: 1,
			status: 'pending'
		});
	});

	it('stores the search key of each CC name, so the worklist finds it in another case at once', async () => {
		const db = sql as ReturnType<typeof postgres>;
		const app = new EnvelopeIssueApplication(
			new PostgresEnvelopeIssueStore(db),
			new FakeSentDocumentPdf()
		);
		const issued = await app.issue(ACTOR, SEARCH_ENVELOPE_ID, {
			idempotencyKey: 'pg-search-key',
			expectedGeneration: 1,
			recipients: [
				{ email: 'cc-1@example.com', name: 'Élodie Moreau', role: 'cc', locale: 'en' },
				{ email: 'cc-2@example.com', name: 'ガルシア'.normalize('NFD'), role: 'cc', locale: 'ja' }
			]
		});
		expect(issued.outcome).toBe('published');

		const keys = await db<{ name_search: string | null }[]>`
			SELECT name_search FROM recipient
			WHERE envelope_id = ${SEARCH_ENVELOPE_ID} ORDER BY email`;
		expect(keys.map((row) => row.name_search)).toEqual(['élodie moreau', 'ガルシア']);
		const dashboard = new PostgresDashboardStore(db);
		for (const query of ['ÉLODIE', 'ガルシア']) {
			const page = await dashboard.readDashboard(
				{ email: 'caller@example.com' },
				{ view: 'all', query, cursor: null, limit: 25 }
			);
			expect(page.items.map((item) => item.envelope.id)).toEqual([SEARCH_ENVELOPE_ID]);
		}
	});

	it('refuses non-draft envelopes and envelopes with placed fields', async () => {
		const db = sql as ReturnType<typeof postgres>;
		const app = new EnvelopeIssueApplication(
			new PostgresEnvelopeIssueStore(db),
			new FakeSentDocumentPdf()
		);

		await db`UPDATE envelope SET status = 'ready' WHERE id = ${REJECT_ENVELOPE_ID}`;
		await expect(
			app.issue(ACTOR, REJECT_ENVELOPE_ID, {
				idempotencyKey: 'pg-reject-non-draft',
				expectedGeneration: 1,
				recipients: []
			})
		).resolves.toEqual({ outcome: 'immutable' });

		await db`UPDATE envelope SET status = 'draft' WHERE id = ${REJECT_ENVELOPE_ID}`;
		await db`INSERT INTO recipient (
			id, envelope_id, email, name, role, locale, routing_order, status,
			created_at, updated_at
		) VALUES (
			'01930000-0000-7000-8000-000000000566', ${REJECT_ENVELOPE_ID},
			'signer@example.com', 'Signer', 'signer', 'en', 1, 'pending',
			${REVISED_AT}, ${REVISED_AT}
		)`;
		await db`INSERT INTO envelope_field (
			id, envelope_id, recipient_id, document_path, field_type, label, required,
			position, page, x, y, width, height, created_at, updated_at
		) VALUES (
			'01940000-0000-7000-8000-000000000577', ${REJECT_ENVELOPE_ID},
			'01930000-0000-7000-8000-000000000566', 'documents/agreement.md',
			'signature', 'Sign', TRUE, 0, 1, 0.1, 0.1, 0.2, 0.05,
			${REVISED_AT}, ${REVISED_AT}
		)`;
		await expect(
			app.issue(ACTOR, REJECT_ENVELOPE_ID, {
				idempotencyKey: 'pg-reject-fields',
				expectedGeneration: 1,
				recipients: []
			})
		).resolves.toEqual({ outcome: 'fields_present' });
	});
});
