import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { CompletionArtifactPublicationService } from '$lib/application/completion-artifacts/completion-artifact-service';
import { SentDocumentPdfService } from '$lib/application/documents/sent-document-pdf';
import { FakeSentDocumentPdf } from '$lib/application/documents/sent-document-pdf-test-support';
import { draftArchiveKey } from '$lib/application/drafts/draft-persistence';
import { EnvelopeIssueApplication } from '$lib/application/envelopes/issue';
import type { EnvelopeRequestActor } from '$lib/application/envelopes/model';
import { hashAuditEventV3, sha256TextHex } from '$lib/domain/audit';
import {
	DOCUMENT_SET_MANIFEST_PATH,
	DOCUMENT_SET_SCHEMA,
	serializeDocumentSet,
	type DocumentSetManifest
} from '$lib/domain/document-set';
import { IsomorphicGitDraftRepository } from '$lib/history/isomorphic-git-repository';
import { InMemoryObjectStore } from '$lib/ports/object-store-test-support';
import { D1CompletionArtifactPdfStore } from './d1-completion-artifact-pdf-store';
import { D1CompletionArtifactStore } from './d1-completion-artifact-store';
import { D1CompletionDeliveryStore } from './d1-completion-delivery-store';
import { D1CompletionPdfEvidenceStore } from './d1-completion-pdf-evidence-store';
import { D1DashboardStore } from './d1-dashboard-store';
import { D1EnvelopeApplicationStore } from './d1-envelope-application-store';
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

	it('stores the search key of each CC name, so the worklist finds it in another case at once', async () => {
		const { database, sqlite } = await fixture();
		try {
			const app = new EnvelopeIssueApplication(
				new D1EnvelopeIssueStore(database),
				new FakeSentDocumentPdf()
			);
			const issued = await app.issue(ACTOR, ENVELOPE_ID, {
				idempotencyKey: 'issue-search-key',
				expectedGeneration: 1,
				recipients: [
					{ email: 'cc-1@example.com', name: 'Élodie Moreau', role: 'cc', locale: 'en' },
					{ email: 'cc-2@example.com', name: 'ガルシア'.normalize('NFD'), role: 'cc', locale: 'ja' }
				]
			});
			expect(issued.outcome).toBe('published');

			expect(
				sqlite
					.prepare(`SELECT name_search FROM recipient WHERE envelope_id = ? ORDER BY email`)
					.all(ENVELOPE_ID)
			).toEqual([{ name_search: 'élodie moreau' }, { name_search: 'ガルシア' }]);
			const dashboard = new D1DashboardStore(database);
			for (const query of ['ÉLODIE', 'ガルシア']) {
				const page = await dashboard.readDashboard(
					{ email: 'caller@example.com' },
					{ view: 'all', query, cursor: null, limit: 25 }
				);
				expect(page.items.map((item) => item.envelope.id)).toEqual([ENVELOPE_ID]);
			}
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

	it('publishes completion artifacts and PDF end-to-end, enqueues webhooks, respects CC delivery eligibility, and clears readyAuditEventId', async () => {
		const sqlite: DatabaseSync = new DatabaseSync(':memory:');
		for (const path of MIGRATION_PATHS) sqlite.exec(readFileSync(path, 'utf8'));
		const database: D1Database = sqliteD1Database(sqlite);

		try {
			const repository = new IsomorphicGitDraftRepository();
			const objects = new InMemoryObjectStore();
			const createdAt: string = '2026-12-31T00:00:00.000Z';
			const revisedAt: string = '2026-12-31T00:01:00.000Z';
			const readyAt: string = '2026-12-31T00:01:10.000Z';
			const reopenedAt: string = '2026-12-31T00:01:20.000Z';

			sqlite.exec(`
				INSERT INTO instance_member (user_id, role, status, created_at, updated_at)
				VALUES ('${ACTOR.createdByUserId}','owner','active','${createdAt}','${createdAt}');
				INSERT INTO webhook_endpoint (
					id, url, description, status, events_json, secret_hash, signing_secret,
					secret_prefix, created_at, created_by_user_id
				) VALUES (
					'01980000-0000-7000-8000-000000000001',
					'https://hooks.example.com/signkit',
					'One-way issuance webhook',
					'active',
					'["envelope.issued","envelope.completed","envelope.completion_artifact_published"]',
					'${'a'.repeat(64)}',
					'${'s'.repeat(48)}',
					'skwh1_test',
					'${createdAt}',
					'${ACTOR.createdByUserId}'
				);
			`);

			async function seedDraftEnvelope(
				envelopeId: string,
				title: string,
				withPriorReadyReopen: boolean
			): Promise<void> {
				const markdown: string = `# ${title}\n\nIssued electronically.\n`;
				const manifest: DocumentSetManifest = {
					schema: DOCUMENT_SET_SCHEMA,
					documents: [
						{
							id: `01950000-0000-7000-8000-${envelopeId.slice(-12)}`,
							position: 0,
							kind: 'markdown',
							title,
							path: 'documents/certificate.md',
							contentSha256: await sha256TextHex(markdown)
						}
					]
				};
				const commit = await repository.commit(
					null,
					[
						{ path: 'documents/certificate.md', content: markdown },
						{ path: DOCUMENT_SET_MANIFEST_PATH, content: serializeDocumentSet(manifest) }
					],
					'Initial certificate',
					{ id: ACTOR.createdByUserId, name: 'Issuer', email: 'issuer@example.com', type: 'user' }
				);
				const archiveKey: string = draftArchiveKey(envelopeId, commit.archiveSha256);
				await objects.putImmutable(archiveKey, {
					contentType: 'application/gzip',
					body: commit.archive,
					sha256: commit.archiveSha256
				});

				const h1: string = await hashAuditEventV3(
					{
						sequence: 1,
						eventType: 'envelope.created',
						actorType: 'user',
						actorId: ACTOR.createdByUserId,
						occurredAt: createdAt,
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
						actorId: ACTOR.createdByUserId,
						occurredAt: revisedAt,
						payload: { commitSha: commit.commitSha, generation: 1 },
						previousHash: h1
					},
					{ envelopeId }
				);

				sqlite.exec(`
					INSERT INTO envelope (
						id, created_by_user_id, title, status, repository_generation, repository_head,
						repository_archive_key, repository_archive_sha256, field_generation, created_at, updated_at
					) VALUES (
						'${envelopeId}','${ACTOR.createdByUserId}','${title}','draft',1,'${commit.commitSha}',
						'${archiveKey}','${commit.archiveSha256}',${withPriorReadyReopen ? 1 : 0},
						'${createdAt}','${revisedAt}'
					);
					INSERT INTO audit_event (
						id, envelope_id, sequence, event_type, actor_type, actor_id,
						payload_json, previous_hash, event_hash, occurred_at, hash_version
					) VALUES
						('01960000-0000-7000-8000-${envelopeId.slice(-12)}','${envelopeId}',1,'envelope.created','user','${ACTOR.createdByUserId}','${JSON.stringify({ title })}',NULL,'${h1}','${createdAt}',3),
						('01960000-0000-7000-8001-${envelopeId.slice(-12)}','${envelopeId}',2,'draft.revision_created','user','${ACTOR.createdByUserId}','${JSON.stringify({ commitSha: commit.commitSha, generation: 1 })}','${h1}','${h2}','${revisedAt}',3);
				`);

				if (withPriorReadyReopen) {
					const readyEventId: string = `01960000-0000-7000-8002-${envelopeId.slice(-12)}`;
					const reopenEventId: string = `01960000-0000-7000-8003-${envelopeId.slice(-12)}`;
					const readyPayload = {
						commitSha: commit.commitSha,
						generation: 1,
						recipients: [
							{
								id: '01930000-0000-7000-8000-000000000099',
								role: 'signer',
								routingOrder: 1
							}
						]
					};
					const h3: string = await hashAuditEventV3(
						{
							sequence: 3,
							eventType: 'envelope.ready',
							actorType: 'user',
							actorId: ACTOR.createdByUserId,
							occurredAt: readyAt,
							payload: readyPayload,
							previousHash: h2
						},
						{ envelopeId }
					);
					const reopenPayload = {
						readyAuditEventId: readyEventId,
						commitSha: commit.commitSha,
						generation: 1,
						fieldGeneration: 1
					};
					const h4: string = await hashAuditEventV3(
						{
							sequence: 4,
							eventType: 'envelope.reopened',
							actorType: 'user',
							actorId: ACTOR.createdByUserId,
							occurredAt: reopenedAt,
							payload: reopenPayload,
							previousHash: h3
						},
						{ envelopeId }
					);
					sqlite.exec(`
						INSERT INTO audit_event (
							id, envelope_id, sequence, event_type, actor_type, actor_id,
							payload_json, previous_hash, event_hash, occurred_at, hash_version
						) VALUES
							('${readyEventId}','${envelopeId}',3,'envelope.ready','user','${ACTOR.createdByUserId}','${JSON.stringify(readyPayload)}','${h2}','${h3}','${readyAt}',3),
							('${reopenEventId}','${envelopeId}',4,'envelope.reopened','user','${ACTOR.createdByUserId}','${JSON.stringify(reopenPayload)}','${h3}','${h4}','${reopenedAt}',3);
					`);
				}
			}

			const zeroEnvId: string = '01920000-0000-7000-8000-000000000061';
			const ccEnvId: string = '01920000-0000-7000-8000-000000000062';
			await seedDraftEnvelope(zeroEnvId, 'Zero Recipient Certificate', true);
			await seedDraftEnvelope(ccEnvId, 'CC Notice Certificate', false);

			const pdfEvidenceStore = new D1CompletionPdfEvidenceStore(database);
			const sentDocPdfService = new SentDocumentPdfService(objects, repository, pdfEvidenceStore);
			const issueApp = new EnvelopeIssueApplication(
				new D1EnvelopeIssueStore(database),
				sentDocPdfService
			);

			const zeroIssued = await issueApp.issue(ACTOR, zeroEnvId, {
				idempotencyKey: 'e2e-zero',
				expectedGeneration: 1,
				recipients: []
			});
			expect(zeroIssued.outcome).toBe('published');

			// Verify prior envelope.ready is not reported as readyAuditEventId after reopen + issue.
			const detail = await new D1EnvelopeApplicationStore(database).readDetail(zeroEnvId);
			expect(detail?.readyAuditEventId).toBeNull();

			const artifactService = new CompletionArtifactPublicationService(
				new D1CompletionArtifactStore(database),
				objects,
				repository,
				() => new Date('2026-12-31T00:05:00.000Z'),
				undefined,
				undefined,
				new D1CompletionArtifactPdfStore(database),
				pdfEvidenceStore,
				new D1EnvelopeSentDocumentStore(database)
			);

			const firstBatch = await artifactService.publishPendingCompletionArtifacts(10);
			expect(firstBatch.published).toBe(1);
			expect(firstBatch.integrityFailed).toBe(0);

			const publishedPdf = await new D1CompletionArtifactPdfStore(
				database
			).readCompletionArtifactPdf(zeroEnvId);
			expect(publishedPdf).not.toBeNull();

			const webhookEvents = sqlite
				.prepare(`SELECT event_type FROM webhook_outbox WHERE envelope_id = ? ORDER BY rowid ASC`)
				.all(zeroEnvId) as Array<{ event_type: string }>;
			expect(webhookEvents.map((row) => row.event_type)).toEqual([
				'envelope.issued',
				'envelope.completed',
				'envelope.completion_artifact_published'
			]);

			const deliveryStore = new D1CompletionDeliveryStore(database);
			expect(await deliveryStore.discoverEligibleRecipients(10)).toEqual([]);

			// Now issue the CC envelope and verify 1 completion mail delivery is discovered.
			const ccIssued = await issueApp.issue(ACTOR, ccEnvId, {
				idempotencyKey: 'e2e-cc',
				expectedGeneration: 1,
				recipients: [{ email: 'observer@example.com', name: 'Observer', role: 'cc', locale: 'ja' }]
			});
			expect(ccIssued.outcome).toBe('published');

			const secondBatch = await artifactService.publishPendingCompletionArtifacts(10);
			expect(secondBatch.published).toBe(1);
			expect(secondBatch.integrityFailed).toBe(0);

			const eligible = await deliveryStore.discoverEligibleRecipients(10);
			expect(eligible).toHaveLength(1);
			expect(eligible[0]).toMatchObject({
				envelopeId: ccEnvId,
				recipientEmail: 'observer@example.com',
				recipientRole: 'cc'
			});
		} finally {
			sqlite.close();
		}
	});
});
