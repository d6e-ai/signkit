import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { MAX_SIGNER_CHANGES } from '$lib/domain/signer-change';
import { hashAuditEventV3 } from '$lib/domain/audit';
import { hashRecipientCapability } from '$lib/security/recipient-capability';
import { D1DeliveryOutboxStore } from './d1-delivery-outbox-store';
import { D1EnvelopeApplicationStore } from './d1-envelope-application-store';
import { D1RecipientViewStore } from './d1-recipient-view-store';
import { D1RecipientSignerChangeStore } from './d1-recipient-signer-change-store';
import {
	AUDIT_HASH,
	AUDIT_ID,
	changeInput,
	COMMIT_SHA,
	ENVELOPE_ID,
	EXPIRES_AT,
	NOW,
	OTHER_RECIPIENT_ID,
	OUTBOX_ID,
	RECIPIENT_ID,
	SENT_AT,
	seedValues,
	signerChangeApplication,
	type SeedOptions
} from './recipient-signer-change-test-support';
import { applyD1Migrations, sqliteD1Database } from './sqlite-d1-test-support';

async function setup(options: SeedOptions = {}) {
	const sqlite = new DatabaseSync(':memory:');
	applyD1Migrations(sqlite);
	const seeded = await seedValues(options);
	const o = seeded.options;
	sqlite.exec(`
		INSERT INTO instance_member (user_id, role, status, created_at, updated_at)
		VALUES ('user-1', 'owner', 'active', '${SENT_AT}', '${SENT_AT}');
		INSERT INTO envelope (id, created_by_user_id, title, status, repository_generation,
			repository_head, repository_archive_key, repository_archive_sha256, sent_commit_sha,
			created_at, updated_at)
		VALUES ('${ENVELOPE_ID}', 'user-1', 'Agreement', '${o.envelopeStatus}', 1,
			'${COMMIT_SHA}', 'archive', '${'e'.repeat(64)}', '${COMMIT_SHA}', '${SENT_AT}', '${SENT_AT}');
		INSERT INTO recipient (id, envelope_id, role, routing_order, name, email, locale, status,
			capability_hash, capability_expires_at, created_at, updated_at, signer_change_allowed,
			signature_display_name)
		VALUES ('${RECIPIENT_ID}', '${ENVELOPE_ID}', '${o.role}', 1, 'Legal', 'legal@example.test',
			'ja', '${o.status}', '${seeded.tokenHash}', '${o.expiresAt}', '${SENT_AT}', '${SENT_AT}',
			${o.allowed ? 1 : 0}, ${o.role === 'signer' ? "'A. President'" : 'NULL'});
		INSERT INTO recipient (id, envelope_id, role, routing_order, name, email, locale, status,
			created_at, updated_at)
		VALUES ('${OTHER_RECIPIENT_ID}', '${ENVELOPE_ID}', 'signer', 2, 'Other',
			'other@example.test', 'ja', 'pending', '${SENT_AT}', '${SENT_AT}');
		INSERT INTO delivery_outbox (id, envelope_id, recipient_id, kind, status, capability_hash,
			reserved_capability_expires_at, sealed_capability, sealing_key_id, sealed_capability_sha256,
			available_at, attempts, locked_at, claim_token, created_at, updated_at, retryable)
		VALUES ('${OUTBOX_ID}', '${ENVELOPE_ID}', '${RECIPIENT_ID}', 'recipient_invitation',
			'${o.outboxStatus}', '${seeded.tokenHash}', '${o.expiresAt}',
			${o.outboxStatus === 'delivered' ? 'NULL' : "'sealed'"}, 'key-1', '${'c'.repeat(64)}',
			'${SENT_AT}', 0, ${o.outboxStatus === 'processing' ? `'${SENT_AT}'` : 'NULL'},
			${o.outboxStatus === 'processing' ? "'claim-token-0001'" : 'NULL'}, '${SENT_AT}',
			'${SENT_AT}', ${o.outboxStatus === 'delivered' ? 0 : 1});
		INSERT INTO audit_event (id, envelope_id, sequence, event_type, actor_type, actor_id,
			payload_json, previous_hash, event_hash, occurred_at)
		VALUES ('${AUDIT_ID}', '${ENVELOPE_ID}', 1, 'envelope.sent', 'user', 'user-1', '{}',
			'${'0'.repeat(64)}', '${AUDIT_HASH}', '${SENT_AT}');
	`);
	const database = sqliteD1Database(sqlite);
	const store = new D1RecipientSignerChangeStore(database);
	return { sqlite, database, store, seeded, ...signerChangeApplication(store) };
}

describe('D1RecipientSignerChangeStore', () => {
	it('hands the request on: identity, link, delivery, and audit change together', async () => {
		const { sqlite, database, application, seeded, tokens } = await setup();

		await expect(application.change(changeInput(seeded.token))).resolves.toEqual({
			outcome: 'published',
			result: {
				envelopeId: ENVELOPE_ID,
				recipientId: RECIPIENT_ID,
				changedAt: NOW.toISOString()
			}
		});

		const recipient = sqlite
			.prepare('SELECT * FROM recipient WHERE id = ?')
			.get(RECIPIENT_ID) as Record<string, unknown>;
		expect(recipient).toMatchObject({
			name: 'President',
			email: 'president@example.test',
			status: 'pending',
			routing_order: 1,
			// The deadline and the sender's typed-signature suggestion carry over.
			capability_expires_at: EXPIRES_AT,
			signature_display_name: 'A. President'
		});
		expect(recipient.capability_hash).not.toBe(seeded.tokenHash);

		const audit = sqlite.prepare('SELECT * FROM audit_event WHERE sequence = 2').get() as Record<
			string,
			string & number
		>;
		expect(audit).toMatchObject({
			event_type: 'recipient.signer_changed',
			actor_type: 'recipient',
			actor_id: RECIPIENT_ID,
			previous_hash: AUDIT_HASH
		});
		expect(audit.payload_json).not.toMatch(/legal|president|@|skr1_/i);
		expect(audit.event_hash).toBe(
			await hashAuditEventV3(
				{
					sequence: 2,
					eventType: 'recipient.signer_changed',
					actorType: 'recipient',
					actorId: RECIPIENT_ID,
					occurredAt: NOW.toISOString(),
					payload: JSON.parse(audit.payload_json) as unknown,
					previousHash: AUDIT_HASH
				},
				{ envelopeId: ENVELOPE_ID }
			)
		);

		// The delivery worker must actually pick the new invitation up.
		const claimed = await new D1DeliveryOutboxStore(database).claimPendingInvitations({
			claimToken: 'claim-token-00000001',
			claimedAt: NOW.toISOString(),
			staleBefore: SENT_AT,
			limit: 10
		});
		expect(claimed).toHaveLength(1);
		expect(claimed[0]).toMatchObject({
			recipientEmail: 'president@example.test',
			recipientName: 'President',
			capabilityHash: recipient.capability_hash
		});
		expect(tokens).toHaveLength(1);

		const detail = await new D1EnvelopeApplicationStore(database).readDetail(ENVELOPE_ID);
		expect(detail?.recipients[0]).toMatchObject({
			name: 'President',
			email: 'president@example.test',
			allowSignerChange: true,
			signerChanges: [
				{
					changedAt: NOW.toISOString(),
					previousName: 'Legal',
					previousEmail: 'legal@example.test'
				}
			]
		});
		expect(detail?.recipients[1]).not.toHaveProperty('allowSignerChange');
		expect(detail?.recipients[1]).not.toHaveProperty('signerChanges');
	});

	it('leaves the first view to the new signer and denies it to the old link', async () => {
		const { database, application, seeded, tokens } = await setup();
		await application.change(changeInput(seeded.token));
		const views = new D1RecipientViewStore(database);
		const key = {
			envelopeId: ENVELOPE_ID,
			recipientId: RECIPIENT_ID,
			idempotencyKey: 'view-1',
			requestFingerprint: 'f'.repeat(64)
		};
		await expect(
			views.prepareViewed({ ...key, capabilityHash: seeded.tokenHash }, NOW.toISOString())
		).resolves.toEqual({ outcome: 'not_found' });
		await expect(
			views.prepareViewed(
				{ ...key, capabilityHash: await hashRecipientCapability(tokens[0]) },
				NOW.toISOString()
			)
		).resolves.toMatchObject({ outcome: 'ready', auditHead: { sequence: 2 } });
	});

	it('supersedes an invitation that was still waiting to be delivered', async () => {
		const { sqlite, application, seeded } = await setup({ outboxStatus: 'pending' });
		await application.change(changeInput(seeded.token));
		expect(
			sqlite
				.prepare('SELECT status, last_error, sealed_capability FROM delivery_outbox WHERE id = ?')
				.get(OUTBOX_ID)
		).toEqual({ status: 'failed', last_error: 'capability_superseded', sealed_capability: null });
	});

	it('replays the exact command and closes the old link to any other use', async () => {
		const { sqlite, application, seeded, tokens } = await setup();
		await application.change(changeInput(seeded.token));

		await expect(application.change(changeInput(seeded.token))).resolves.toMatchObject({
			outcome: 'replayed'
		});
		await expect(
			application.change(changeInput(seeded.token, { email: 'x@example.test' }))
		).resolves.toEqual({ outcome: 'idempotency_conflict' });
		await expect(
			application.change(changeInput(seeded.token, { idempotencyKey: 'other' }))
		).resolves.toEqual({ outcome: 'not_found' });
		expect(tokens).toHaveLength(1);
		expect(sqlite.prepare('SELECT COUNT(*) AS n FROM audit_event').get()).toEqual({ n: 2 });
	});

	it('lets the new signer hand it on again, up to the limit', async () => {
		const { application, seeded, tokens } = await setup({ outboxStatus: 'pending' });
		let token: string = seeded.token;
		for (let index = 0; index < MAX_SIGNER_CHANGES; index += 1) {
			await expect(
				application.change(changeInput(token, { email: `p${index}@example.test` }))
			).resolves.toMatchObject({ outcome: 'published' });
			token = tokens[index];
		}
		await expect(
			application.change(changeInput(token, { email: 'last@example.test' }))
		).resolves.toEqual({ outcome: 'limit_reached' });
	});

	it.each<[string, SeedOptions, Record<string, string>, string]>([
		['the sender did not allow it', { allowed: false }, {}, 'not_allowed'],
		['an approver', { role: 'approver', allowed: false }, {}, 'not_allowed'],
		['documents already opened', { status: 'viewed' }, {}, 'already_opened'],
		['already signed', { status: 'completed' }, {}, 'not_found'],
		['a voided envelope', { envelopeStatus: 'voided' }, {}, 'not_found'],
		['an expired link', { expiresAt: '2026-11-01T12:00:00.000Z' }, {}, 'not_found'],
		['a delivery in flight', { outboxStatus: 'processing' }, {}, 'delivery_in_flight'],
		['another party’s address', {}, { email: 'OTHER@example.test' }, 'recipient_conflict'],
		['the same address', {}, { email: 'legal@example.test' }, 'recipient_conflict'],
		['an invalid address', {}, { email: 'a@localhost' }, 'invalid_identity'],
		['a name with a line break', {}, { name: 'A\nB' }, 'invalid_identity'],
		['another recipient ID', {}, { expectedRecipientId: OTHER_RECIPIENT_ID }, 'context_mismatch']
	])('refuses %s without writing', async (_name, options, overrides, outcome) => {
		const { sqlite, application, seeded, tokens } = await setup(options);
		await expect(application.change(changeInput(seeded.token, overrides))).resolves.toEqual({
			outcome
		});
		expect(tokens).toHaveLength(0);
		expect(sqlite.prepare('SELECT COUNT(*) AS n FROM audit_event').get()).toEqual({ n: 1 });
		expect(sqlite.prepare('SELECT email FROM recipient WHERE id = ?').get(RECIPIENT_ID)).toEqual({
			email: 'legal@example.test'
		});
	});

	it.each<[string, string]>([
		['opened', `UPDATE recipient SET status = 'viewed' WHERE id = '${RECIPIENT_ID}'`],
		['no longer allowed', `UPDATE recipient SET signer_change_allowed = 0`],
		[
			'given a later deadline',
			`UPDATE recipient SET capability_expires_at = '2026-12-01T00:00:00.000Z' WHERE id = '${RECIPIENT_ID}'`
		],
		['voided', `UPDATE envelope SET status = 'voided'`],
		[
			'sent to the same address',
			`UPDATE recipient SET email = 'president@example.test' WHERE id = '${OTHER_RECIPIENT_ID}'`
		]
	])('rolls back when the request is %s between read and write', async (_name, sql) => {
		const { sqlite, store, seeded } = await setup();
		const { application } = signerChangeApplication({
			prepareSignerChange: async (key, at) => {
				const prepared = await store.prepareSignerChange(key, at);
				if (prepared.outcome === 'ready') sqlite.exec(sql);
				return prepared;
			},
			publishSignerChange: (command) => store.publishSignerChange(command)
		});
		await application.change(changeInput(seeded.token)).catch(() => undefined);
		expect(
			sqlite.prepare('SELECT COUNT(*) AS n FROM recipient_signer_change_command').get()
		).toEqual({ n: 0 });
		expect(sqlite.prepare('SELECT COUNT(*) AS n FROM audit_event').get()).toEqual({ n: 1 });
		expect(sqlite.prepare('SELECT name FROM recipient WHERE id = ?').get(RECIPIENT_ID)).toEqual({
			name: 'Legal'
		});
	});

	it('refuses, for a retry, when a mail settles after the command read its clock', async () => {
		const { sqlite, store, seeded } = await setup({ outboxStatus: 'pending' });
		const settle = `UPDATE delivery_outbox SET status = 'delivered', retryable = 0,
			sealed_capability = NULL, delivered_at = '${NOW.toISOString()}' WHERE id = '${OUTBOX_ID}'`;
		const { application } = signerChangeApplication({
			prepareSignerChange: async (key, at) => {
				const prepared = await store.prepareSignerChange(key, at);
				if (prepared.outcome === 'ready') sqlite.exec(settle);
				return prepared;
			},
			publishSignerChange: (command) => store.publishSignerChange(command)
		});
		await expect(application.change(changeInput(seeded.token))).resolves.toEqual({
			outcome: 'delivery_in_flight'
		});
		expect(sqlite.prepare('SELECT COUNT(*) AS n FROM audit_event').get()).toEqual({ n: 1 });
		sqlite.exec(`UPDATE delivery_outbox SET delivered_at = '2026-11-01T23:59:59.999Z'`);
		await expect(
			signerChangeApplication(store).application.change(changeInput(seeded.token))
		).resolves.toMatchObject({ outcome: 'published' });
	});

	it('reports a moved audit head so the application can retry', async () => {
		const { sqlite, store, seeded } = await setup();
		let moved = false;
		const { application } = signerChangeApplication({
			prepareSignerChange: async (key, at) => {
				const prepared = await store.prepareSignerChange(key, at);
				if (!moved) {
					moved = true;
					sqlite.exec(`INSERT INTO audit_event (id, envelope_id, sequence, event_type, actor_type,
						actor_id, payload_json, previous_hash, event_hash, occurred_at)
						VALUES ('01900000-0000-7000-8000-000000000021', '${ENVELOPE_ID}', 2,
						'recipient.viewed', 'recipient', '${OTHER_RECIPIENT_ID}', '{}', '${AUDIT_HASH}',
						'${'b'.repeat(64)}', '${SENT_AT}')`);
				}
				return prepared;
			},
			publishSignerChange: (command) => store.publishSignerChange(command)
		});
		await expect(application.change(changeInput(seeded.token))).resolves.toMatchObject({
			outcome: 'published'
		});
		expect(sqlite.prepare('SELECT MAX(sequence) AS n FROM audit_event').get()).toEqual({ n: 3 });
	});
});
