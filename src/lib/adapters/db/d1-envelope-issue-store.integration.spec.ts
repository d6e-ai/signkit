import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { FakeSentDocumentPdf } from '$lib/application/documents/sent-document-pdf-test-support';
import { EnvelopeIssueApplication } from '$lib/application/envelopes/issue';
import type { EnvelopeRequestActor } from '$lib/application/envelopes/model';
import { hashAuditEventV3 } from '$lib/domain/audit';
import { D1CompletionArtifactStore } from './d1-completion-artifact-store';
import { D1EnvelopeIssueStore } from './d1-envelope-issue-store';
import { D1EnvelopeSentDocumentStore } from './d1-envelope-sent-document-store';
import { sqliteD1Database } from './sqlite-d1-test-support';

const MIGRATION_PATHS: readonly string[] = readdirSync('migrations/d1')
	.filter((name: string): boolean => /^\d{4}_.+\.sql$/.test(name))
	.sort()
	.map((name: string): string => `migrations/d1/${name}`);

const ENVELOPE_ID: string = '01920000-0000-7000-8000-000000000051';
const COMMIT_SHA: string = '0123456789abcdef0123456789abcdef01234567';
const ACTOR: EnvelopeRequestActor = {
	id: '01920000-0000-7000-8000-000000000099',
	createdByUserId: 'user-issue-integration',
	actorType: 'agent'
};

async function fixture(): Promise<{ database: D1Database; sqlite: DatabaseSync }> {
	const sqlite: DatabaseSync = new DatabaseSync(':memory:');
	for (const path of MIGRATION_PATHS) sqlite.exec(readFileSync(path, 'utf8'));

	const createdAt: string = '2026-12-31T00:00:00.000Z';
	const revisedAt: string = '2026-12-31T00:01:00.000Z';
	const createdHash: string = await hashAuditEventV3(
		{
			sequence: 1,
			eventType: 'envelope.created',
			actorType: 'user',
			actorId: ACTOR.createdByUserId,
			occurredAt: createdAt,
			payload: { title: 'Certificate' },
			previousHash: null
		},
		{ envelopeId: ENVELOPE_ID }
	);
	const revisedHash: string = await hashAuditEventV3(
		{
			sequence: 2,
			eventType: 'draft.revision_created',
			actorType: 'user',
			actorId: ACTOR.createdByUserId,
			occurredAt: revisedAt,
			payload: { commitSha: COMMIT_SHA, generation: 1 },
			previousHash: createdHash
		},
		{ envelopeId: ENVELOPE_ID }
	);

	sqlite.exec(`
		INSERT INTO instance_member (user_id, role, status, created_at, updated_at)
		VALUES ('${ACTOR.createdByUserId}','owner','active','${createdAt}','${createdAt}');
		INSERT INTO envelope (
			id, created_by_user_id, title, status, repository_generation, repository_head,
			repository_archive_key, repository_archive_sha256, created_at, updated_at
		) VALUES (
			'${ENVELOPE_ID}','${ACTOR.createdByUserId}','Certificate','draft',1,'${COMMIT_SHA}',
			'archives/issue-integration.git.gz','${'a'.repeat(64)}',
			'${createdAt}','${revisedAt}'
		);
		INSERT INTO audit_event (
			id, envelope_id, sequence, event_type, actor_type, actor_id,
			payload_json, previous_hash, event_hash, occurred_at, hash_version
		) VALUES
			('01960000-0000-7000-8000-000000000101','${ENVELOPE_ID}',1,'envelope.created','user','${ACTOR.createdByUserId}','{"title":"Certificate"}',NULL,'${createdHash}','${createdAt}',3),
			('01960000-0000-7000-8000-000000000102','${ENVELOPE_ID}',2,'draft.revision_created','user','${ACTOR.createdByUserId}','{"commitSha":"${COMMIT_SHA}","generation":1}','${createdHash}','${revisedHash}','${revisedAt}',3);
	`);
	return { database: sqliteD1Database(sqlite), sqlite };
}

describe('D1EnvelopeIssueStore SQLite integration', () => {
	it('atomically publishes a 0-recipient issued envelope, replays idempotently, and feeds completion discovery', async () => {
		const { database, sqlite } = await fixture();
		try {
			const app = new EnvelopeIssueApplication(
				new D1EnvelopeIssueStore(database),
				new FakeSentDocumentPdf()
			);

			const first = await app.issue(ACTOR, ENVELOPE_ID, {
				idempotencyKey: 'issue-zero-1',
				expectedGeneration: 1,
				recipients: []
			});
			expect(first.outcome).toBe('published');
			if (first.outcome !== 'published') return;
			expect(first.result.status).toBe('completed');
			expect(first.result.recipients).toEqual([]);

			const envelopeRow = sqlite
				.prepare(`SELECT status, sent_commit_sha FROM envelope WHERE id = ?`)
				.get(ENVELOPE_ID) as { status: string; sent_commit_sha: string };
			expect(envelopeRow).toEqual({ status: 'completed', sent_commit_sha: COMMIT_SHA });

			const auditRows = sqlite
				.prepare(
					`SELECT sequence, event_type, actor_type, actor_id, previous_hash, event_hash
					 FROM audit_event WHERE envelope_id = ? ORDER BY sequence ASC`
				)
				.all(ENVELOPE_ID) as Array<{
				sequence: number;
				event_type: string;
				actor_type: string;
				actor_id: string;
				previous_hash: string | null;
				event_hash: string;
			}>;
			expect(auditRows.map((row) => row.event_type)).toEqual([
				'envelope.created',
				'draft.revision_created',
				'envelope.issued',
				'envelope.completed'
			]);
			expect(auditRows[2].actor_type).toBe('agent');
			expect(auditRows[3].actor_type).toBe('agent');
			expect(auditRows[3].previous_hash).toBe(auditRows[2].event_hash);

			const sentDocSet = await new D1EnvelopeSentDocumentStore(database).findSet(
				ENVELOPE_ID,
				COMMIT_SHA
			);
			expect(sentDocSet?.documentCount).toBe(1);

			// Exact replay returns the identical durable receipt.
			const replay = await app.issue(ACTOR, ENVELOPE_ID, {
				idempotencyKey: 'issue-zero-1',
				expectedGeneration: 1,
				recipients: []
			});
			expect(replay).toEqual({ outcome: 'replayed', result: first.result });

			// Same idempotency key with different payload conflicts.
			const conflict = await app.issue(ACTOR, ENVELOPE_ID, {
				idempotencyKey: 'issue-zero-1',
				expectedGeneration: 1,
				recipients: [{ email: 'cc@example.com', name: 'CC', role: 'cc', locale: 'ja' }]
			});
			expect(conflict).toEqual({ outcome: 'idempotency_conflict' });

			// Completion artifact store discovers and claims the completed envelope.
			const artifactStore = new D1CompletionArtifactStore(database);
			const claimed = await artifactStore.claimPendingCompletionArtifacts({
				claimToken: 'a'.repeat(43),
				claimedAt: '2026-12-31T00:05:00.000Z',
				staleBefore: '2026-12-31T00:00:00.000Z',
				discoveryLimit: 10,
				claimLimit: 10
			});
			expect(claimed).toHaveLength(1);
			expect(claimed[0].envelopeId).toBe(ENVELOPE_ID);
		} finally {
			sqlite.close();
		}
	});

	it('replaces stale pre-reopen draft recipients with the requested CC roster', async () => {
		const { database, sqlite } = await fixture();
		try {
			sqlite.exec(`
				INSERT INTO recipient (
					id, envelope_id, email, name, role, locale, routing_order, status,
					created_at, updated_at
				) VALUES (
					'01930000-0000-7000-8000-0000000000aa','${ENVELOPE_ID}',
					'old-signer@example.com','Old Signer','signer','en',1,'pending',
					'2026-12-31T00:01:00.000Z','2026-12-31T00:01:00.000Z'
				);
			`);
			const app = new EnvelopeIssueApplication(
				new D1EnvelopeIssueStore(database),
				new FakeSentDocumentPdf()
			);
			const issued = await app.issue(ACTOR, ENVELOPE_ID, {
				idempotencyKey: 'issue-replace-cc',
				expectedGeneration: 1,
				recipients: [{ email: 'notify@example.com', name: 'Notifier', role: 'cc', locale: 'ja' }]
			});
			expect(issued.outcome).toBe('published');

			const rows = sqlite
				.prepare(`SELECT email, role, routing_order, status FROM recipient WHERE envelope_id = ?`)
				.all(ENVELOPE_ID) as Array<{
				email: string;
				role: string;
				routing_order: number;
				status: string;
			}>;
			expect(rows).toEqual([
				{ email: 'notify@example.com', role: 'cc', routing_order: 1, status: 'pending' }
			]);
		} finally {
			sqlite.close();
		}
	});

	it('refuses non-draft envelopes and envelopes with placed fields', async () => {
		const { database, sqlite } = await fixture();
		try {
			sqlite.exec(`UPDATE envelope SET status = 'ready' WHERE id = '${ENVELOPE_ID}';`);
			const app = new EnvelopeIssueApplication(
				new D1EnvelopeIssueStore(database),
				new FakeSentDocumentPdf()
			);
			const nonDraft = await app.issue(ACTOR, ENVELOPE_ID, {
				idempotencyKey: 'issue-non-draft',
				expectedGeneration: 1,
				recipients: []
			});
			expect(nonDraft).toEqual({ outcome: 'immutable' });

			sqlite.exec(`
				UPDATE envelope SET status = 'draft' WHERE id = '${ENVELOPE_ID}';
				INSERT INTO recipient (
					id, envelope_id, email, name, role, locale, routing_order, status,
					created_at, updated_at
				) VALUES (
					'01930000-0000-7000-8000-0000000000bb','${ENVELOPE_ID}',
					'signer@example.com','Signer','signer','en',1,'pending',
					'2026-12-31T00:01:00.000Z','2026-12-31T00:01:00.000Z'
				);
				INSERT INTO envelope_field (
					id, envelope_id, recipient_id, document_path, field_type, label, required,
					position, page, x, y, width, height, created_at, updated_at
				) VALUES (
					'01940000-0000-7000-8000-0000000000cc','${ENVELOPE_ID}',
					'01930000-0000-7000-8000-0000000000bb','documents/agreement.md',
					'signature','Sign',1,0,1,0.1,0.1,0.2,0.05,
					'2026-12-31T00:01:00.000Z','2026-12-31T00:01:00.000Z'
				);
			`);
			const withFields = await app.issue(ACTOR, ENVELOPE_ID, {
				idempotencyKey: 'issue-with-fields',
				expectedGeneration: 1,
				recipients: []
			});
			expect(withFields).toEqual({ outcome: 'fields_present' });
		} finally {
			sqlite.close();
		}
	});
});
