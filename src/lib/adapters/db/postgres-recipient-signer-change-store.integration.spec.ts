import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MAX_SIGNER_CHANGES } from '$lib/domain/signer-change';
import { PostgresDeliveryOutboxStore } from './postgres-delivery-outbox-store';
import { PostgresEnvelopeApplicationStore } from './postgres-envelope-application-store';
import { PostgresRecipientSignerChangeStore } from './postgres-recipient-signer-change-store';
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
	type Seeded,
	type SeedOptions
} from './recipient-signer-change-test-support';

const TEST_DATABASE_URL: string | undefined = process.env.POSTGRES_TEST_URL?.trim() || undefined;
const postgresDescribe = TEST_DATABASE_URL === undefined ? describe.skip : describe;
const schemaName: string = `signkit_signer_change_${process.pid}_${randomUUID().replaceAll('-', '')}`;

let sql: ReturnType<typeof postgres>;

async function seed(options: SeedOptions = {}): Promise<Seeded> {
	const seeded = await seedValues(options);
	const o = seeded.options;
	await sql`INSERT INTO envelope (id, created_by_user_id, title, status, repository_generation,
		repository_head, repository_archive_key, repository_archive_sha256, sent_commit_sha,
		created_at, updated_at)
		VALUES (${ENVELOPE_ID}, 'user-1', 'Agreement', ${o.envelopeStatus}, 1, ${COMMIT_SHA},
		'archive', ${'e'.repeat(64)}, ${COMMIT_SHA}, ${SENT_AT}, ${SENT_AT})`;
	await sql`INSERT INTO recipient (id, envelope_id, role, routing_order, name, email, locale,
		status, capability_hash, capability_expires_at, created_at, updated_at,
		signer_change_allowed, signature_display_name)
		VALUES (${RECIPIENT_ID}, ${ENVELOPE_ID}, ${o.role}, 1, 'Legal', 'legal@example.test', 'ja',
		${o.status}, ${seeded.tokenHash}, ${o.expiresAt}, ${SENT_AT}, ${SENT_AT}, ${o.allowed},
		${o.role === 'signer' ? 'A. President' : null})`;
	await sql`INSERT INTO recipient (id, envelope_id, role, routing_order, name, email, locale,
		status, created_at, updated_at)
		VALUES (${OTHER_RECIPIENT_ID}, ${ENVELOPE_ID}, 'signer', 2, 'Other', 'other@example.test',
		'ja', 'pending', ${SENT_AT}, ${SENT_AT})`;
	const processing: boolean = o.outboxStatus === 'processing';
	const delivered: boolean = o.outboxStatus === 'delivered';
	await sql`INSERT INTO delivery_outbox (id, envelope_id, recipient_id, kind, status,
		capability_hash, reserved_capability_expires_at, sealed_capability, sealing_key_id,
		sealed_capability_sha256, available_at, attempts, locked_at, claim_token, created_at,
		updated_at, retryable)
		VALUES (${OUTBOX_ID}, ${ENVELOPE_ID}, ${RECIPIENT_ID}, 'recipient_invitation',
		${o.outboxStatus}, ${seeded.tokenHash}, ${o.expiresAt}, ${delivered ? null : 'sealed'},
		'key-1', ${'c'.repeat(64)}, ${SENT_AT}, 0, ${processing ? SENT_AT : null},
		${processing ? 'claim-token-0001' : null}, ${SENT_AT}, ${SENT_AT}, ${!delivered})`;
	await sql`INSERT INTO audit_event (id, envelope_id, sequence, event_type, actor_type, actor_id,
		payload_json, previous_hash, event_hash, occurred_at)
		VALUES (${AUDIT_ID}, ${ENVELOPE_ID}, 1, 'envelope.sent', 'user', 'user-1', '{}',
		${'0'.repeat(64)}, ${AUDIT_HASH}, ${SENT_AT})`;
	return seeded;
}

postgresDescribe('PostgresRecipientSignerChangeStore integration', () => {
	beforeAll(async () => {
		sql = postgres(TEST_DATABASE_URL as string, {
			max: 4,
			onnotice: (): void => undefined,
			connection: { search_path: schemaName }
		});
		await sql.unsafe(`CREATE SCHEMA "${schemaName}"`);
		for (const name of readdirSync('migrations/postgres').sort()) {
			if (/^\d{4}_.+\.sql$/.test(name)) {
				await sql.unsafe(readFileSync(`migrations/postgres/${name}`, 'utf8'));
			}
		}
		await sql`INSERT INTO instance_member (user_id, role, status, created_at, updated_at)
			VALUES ('user-1', 'owner', 'active', ${SENT_AT}, ${SENT_AT})`;
	});

	beforeEach(async () => {
		await sql`TRUNCATE envelope CASCADE`;
	});

	afterAll(async () => {
		await sql.unsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
		await sql.end();
	});

	it('hands the request on: identity, link, delivery, and audit change together', async () => {
		const seeded = await seed();
		const { application } = signerChangeApplication(new PostgresRecipientSignerChangeStore(sql));
		await expect(application.change(changeInput(seeded.token))).resolves.toEqual({
			outcome: 'published',
			result: {
				envelopeId: ENVELOPE_ID,
				recipientId: RECIPIENT_ID,
				changedAt: NOW.toISOString()
			}
		});
		const [recipient] = await sql`SELECT * FROM recipient WHERE id = ${RECIPIENT_ID}`;
		expect(recipient).toMatchObject({
			name: 'President',
			email: 'president@example.test',
			status: 'pending',
			signature_display_name: 'A. President'
		});
		expect((recipient.capability_expires_at as Date).toISOString()).toBe(EXPIRES_AT);
		expect(recipient.capability_hash).not.toBe(seeded.tokenHash);
		const [audit] = await sql`SELECT * FROM audit_event WHERE sequence = 2`;
		expect(audit).toMatchObject({
			event_type: 'recipient.signer_changed',
			actor_id: RECIPIENT_ID,
			previous_hash: AUDIT_HASH
		});
		expect(audit.payload_json).not.toMatch(/legal|president|@|skr1_/i);

		const claimed = await new PostgresDeliveryOutboxStore(sql).claimPendingInvitations({
			claimToken: 'claim-token-00000001',
			claimedAt: NOW.toISOString(),
			staleBefore: SENT_AT,
			limit: 10
		});
		expect(claimed).toHaveLength(1);
		expect(claimed[0]).toMatchObject({
			recipientEmail: 'president@example.test',
			capabilityHash: recipient.capability_hash
		});

		const detail = await new PostgresEnvelopeApplicationStore(sql).readDetail(ENVELOPE_ID);
		expect(detail?.recipients[0]).toMatchObject({
			allowSignerChange: true,
			signerChanges: [
				{
					changedAt: NOW.toISOString(),
					previousName: 'Legal',
					previousEmail: 'legal@example.test'
				}
			]
		});
		expect(detail?.recipients[1]).not.toHaveProperty('signerChanges');
	});

	it('replays the exact command and closes the old link to any other use', async () => {
		const seeded = await seed();
		const { application, tokens } = signerChangeApplication(
			new PostgresRecipientSignerChangeStore(sql)
		);
		await application.change(changeInput(seeded.token));
		await expect(application.change(changeInput(seeded.token))).resolves.toMatchObject({
			outcome: 'replayed',
			result: { changedAt: NOW.toISOString() }
		});
		await expect(
			application.change(changeInput(seeded.token, { email: 'x@example.test' }))
		).resolves.toEqual({ outcome: 'idempotency_conflict' });
		await expect(
			application.change(changeInput(seeded.token, { idempotencyKey: 'other' }))
		).resolves.toEqual({ outcome: 'not_found' });
		expect(tokens).toHaveLength(1);
	});

	it('lets exactly one of two concurrent changes win', async () => {
		const seeded = await seed();
		const { application } = signerChangeApplication(new PostgresRecipientSignerChangeStore(sql));
		const outcomes = await Promise.all(
			['a', 'b'].map((name) =>
				application.change(
					changeInput(seeded.token, { idempotencyKey: name, email: `${name}@example.test` })
				)
			)
		);
		expect(outcomes.map((result) => result.outcome).sort()).toEqual(['not_found', 'published']);
		expect(await sql`SELECT id FROM recipient_signer_change_command`).toHaveLength(1);
		expect(await sql`SELECT id FROM audit_event`).toHaveLength(2);
	});

	it('lets the new signer hand it on again, up to the limit', async () => {
		const seeded = await seed({ outboxStatus: 'pending' });
		const { application, tokens } = signerChangeApplication(
			new PostgresRecipientSignerChangeStore(sql)
		);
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
		['another recipient ID', {}, { expectedRecipientId: OTHER_RECIPIENT_ID }, 'context_mismatch']
	])('refuses %s without writing', async (_name, options, overrides, outcome) => {
		const seeded = await seed(options);
		const { application } = signerChangeApplication(new PostgresRecipientSignerChangeStore(sql));
		await expect(application.change(changeInput(seeded.token, overrides))).resolves.toEqual({
			outcome
		});
		expect(await sql`SELECT id FROM audit_event`).toHaveLength(1);
	});

	it.each<[string, string, string]>([
		[
			'opened',
			`UPDATE recipient SET status = 'viewed' WHERE id = '${RECIPIENT_ID}'`,
			'already_opened'
		],
		['no longer allowed', `UPDATE recipient SET signer_change_allowed = false`, 'not_allowed'],
		['voided', `UPDATE envelope SET status = 'voided'`, 'not_found'],
		[
			'mailed after the clock was read',
			`UPDATE delivery_outbox SET delivered_at = '${NOW.toISOString()}'`,
			'delivery_in_flight'
		]
	])('refuses when the request is %s between read and write', async (_name, change, outcome) => {
		const seeded = await seed();
		const store = new PostgresRecipientSignerChangeStore(sql);
		const { application } = signerChangeApplication({
			prepareSignerChange: async (key, at) => {
				const prepared = await store.prepareSignerChange(key, at);
				if (prepared.outcome === 'ready') await sql.unsafe(change);
				return prepared;
			},
			publishSignerChange: (command) => store.publishSignerChange(command)
		});
		await expect(application.change(changeInput(seeded.token))).resolves.toEqual({ outcome });
		expect(await sql`SELECT id FROM recipient_signer_change_command`).toHaveLength(0);
	});
});
