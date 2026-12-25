import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { DeliveryStatusService } from '$lib/application/delivery/delivery-status';
import { D1DeliveryOutboxStore } from './d1-delivery-outbox-store';
import { D1DeliveryStatusStore } from './d1-delivery-status-store';
import { sqliteD1Database } from './sqlite-d1-test-support';

const MIGRATIONS: readonly string[] = [
	'migrations/d1/0001_core.sql',
	'migrations/d1/0002_envelope_commands.sql',
	'migrations/d1/0003_draft_revisions.sql',
	'migrations/d1/0004_envelope_ready.sql',
	'migrations/d1/0005_envelope_send.sql',
	'migrations/d1/0006_recipient_viewed.sql',
	'migrations/d1/0007_recipient_declined.sql',
	'migrations/d1/0008_recipient_approved.sql',
	'migrations/d1/0009_field_placement.sql',
	'migrations/d1/0010_recipient_signed.sql',
	'migrations/d1/0011_delivery_outbox_leases.sql',
	'migrations/d1/0012_delivery_outbox_recipient_scope.sql'
];
const CLAIMED_AT: string = '2026-09-12T00:00:00.000Z';
const STALE_BEFORE: string = '2026-09-11T23:55:00.000Z';

function fixture(): { database: D1Database; sqlite: DatabaseSync } {
	const sqlite: DatabaseSync = new DatabaseSync(':memory:');
	for (const path of MIGRATIONS) sqlite.exec(readFileSync(path, 'utf8'));
	sqlite.exec(`
		INSERT INTO instance_member (user_id, role, status, created_at, updated_at)
		VALUES ('user-1', 'owner', 'active', '2026-09-11T00:00:00.000Z', '2026-09-11T00:00:00.000Z');
		INSERT INTO envelope (
			id, created_by_user_id, title, status, repository_generation, repository_head, sent_commit_sha, created_at, updated_at
		) VALUES (
			'01920000-0000-7000-8000-000000000001', 'user-1', 'Agreement', 'sent', 1, 'commit-1', 'commit-1', '2026-09-11T00:00:00.000Z', '2026-09-11T00:01:00.000Z'
		);
		INSERT INTO recipient (
			id, envelope_id, email, name, role, locale, routing_order, status, capability_hash, capability_expires_at, capability_revoked_at, created_at, updated_at
		) VALUES (
			'01930000-0000-7000-8000-000000000001', '01920000-0000-7000-8000-000000000001', 'recipient@example.com', 'Recipient', 'signer', 'en', 1, 'pending', 'capability-hash', '2026-09-25T00:00:00.000Z', NULL, '2026-09-11T00:01:00.000Z', '2026-09-11T00:01:00.000Z'
		);
		INSERT INTO delivery_outbox (
			id, envelope_id, recipient_id, kind, status, capability_hash, reserved_capability_expires_at, sealed_capability, sealing_key_id, sealed_capability_sha256, available_at, attempts, locked_at, delivered_at, provider_message_id, last_error, created_at, updated_at, claim_token, retryable
		) VALUES (
			'01940000-0000-7000-8000-000000000001', '01920000-0000-7000-8000-000000000001', '01930000-0000-7000-8000-000000000001', 'recipient_invitation', 'pending', 'capability-hash', '2026-09-25T00:00:00.000Z', 'skdc1_ciphertext', 'key-1', 'sealed-hash', '2026-09-11T00:01:00.000Z', 0, NULL, NULL, NULL, NULL, '2026-09-11T00:01:00.000Z', '2026-09-11T00:01:00.000Z', NULL, 1
		);
	`);
	return {
		database: sqliteD1Database(sqlite),
		sqlite
	};
}

function claim(store: D1DeliveryOutboxStore, claimToken: string) {
	return store.claimPendingInvitations({
		claimToken,
		claimedAt: CLAIMED_AT,
		staleBefore: STALE_BEFORE,
		limit: 25
	});
}

describe('D1DeliveryOutboxStore SQLite integration', () => {
	it('claims one active lease and prevents a concurrent current lease claim', async () => {
		const { database, sqlite } = fixture();
		try {
			const store = new D1DeliveryOutboxStore(database);
			const first = await claim(store, 'claim-token-0001');
			const second = await claim(store, 'claim-token-0002');
			const row = sqlite
				.prepare('SELECT status, claim_token, attempts, locked_at FROM delivery_outbox')
				.get() as Record<string, unknown>;

			expect(first).toHaveLength(1);
			expect(first[0]).toMatchObject({ attempts: 1, lockedAt: CLAIMED_AT });
			expect(second).toEqual([]);
			expect(row).toEqual({
				status: 'processing',
				claim_token: 'claim-token-0001',
				attempts: 1,
				locked_at: CLAIMED_AT
			});
		} finally {
			sqlite.close();
		}
	});

	it('reclaims a stale lease and rejects completion by the old claimant', async () => {
		const { database, sqlite } = fixture();
		try {
			const store = new D1DeliveryOutboxStore(database);
			await claim(store, 'claim-token-0001');
			sqlite.exec(
				"UPDATE delivery_outbox SET locked_at='2026-09-11T23:54:59.000Z' WHERE id='01940000-0000-7000-8000-000000000001'"
			);
			const reclaimed = await claim(store, 'claim-token-0002');
			const stale = await store.completeInvitationDelivery({
				deliveryId: '01940000-0000-7000-8000-000000000001',
				claimToken: 'claim-token-0001',
				deliveredAt: CLAIMED_AT,
				providerMessageId: 'provider-old'
			});
			const completed = await store.completeInvitationDelivery({
				deliveryId: '01940000-0000-7000-8000-000000000001',
				claimToken: 'claim-token-0002',
				deliveredAt: CLAIMED_AT,
				providerMessageId: 'provider-current'
			});
			const row = sqlite
				.prepare(
					'SELECT status, sealed_capability, provider_message_id, retryable FROM delivery_outbox'
				)
				.get() as Record<string, unknown>;

			expect(reclaimed[0]).toMatchObject({ attempts: 2 });
			expect(stale).toEqual({ outcome: 'stale' });
			expect(completed).toEqual({ outcome: 'completed' });
			expect(row).toEqual({
				status: 'delivered',
				sealed_capability: null,
				provider_message_id: 'provider-current',
				retryable: 0
			});
		} finally {
			sqlite.close();
		}
	});

	it('does not claim an expired capability and permanently scrubs its sealed token', async () => {
		const { database, sqlite } = fixture();
		try {
			sqlite.exec(
				"UPDATE recipient SET capability_expires_at='2026-09-11T23:59:59.000Z' WHERE id='01930000-0000-7000-8000-000000000001'; UPDATE delivery_outbox SET reserved_capability_expires_at='2026-09-11T23:59:59.000Z' WHERE id='01940000-0000-7000-8000-000000000001'"
			);
			await expect(claim(new D1DeliveryOutboxStore(database), 'claim-token-0001')).resolves.toEqual(
				[]
			);
			const row = sqlite
				.prepare(
					'SELECT status, retryable, sealed_capability, claim_token, locked_at, last_error FROM delivery_outbox'
				)
				.get() as Record<string, unknown>;
			expect(row).toEqual({
				status: 'failed',
				retryable: 0,
				sealed_capability: null,
				claim_token: null,
				locked_at: null,
				last_error: 'delivery_not_eligible'
			});
		} finally {
			sqlite.close();
		}
	});

	it('does not claim a legacy prefill invitation and permanently scrubs its sealed token', async () => {
		const { database, sqlite } = fixture();
		try {
			sqlite.exec(
				"UPDATE recipient SET role='prefill' WHERE id='01930000-0000-7000-8000-000000000001'"
			);
			await expect(claim(new D1DeliveryOutboxStore(database), 'claim-token-0001')).resolves.toEqual(
				[]
			);
			const row = sqlite
				.prepare(
					'SELECT status, retryable, sealed_capability, claim_token, locked_at, last_error FROM delivery_outbox'
				)
				.get() as Record<string, unknown>;
			expect(row).toEqual({
				status: 'failed',
				retryable: 0,
				sealed_capability: null,
				claim_token: null,
				locked_at: null,
				last_error: 'delivery_not_eligible'
			});
		} finally {
			sqlite.close();
		}
	});

	it('scrubs a stale processing delivery after the recipient has viewed it', async () => {
		const { database, sqlite } = fixture();
		try {
			const store = new D1DeliveryOutboxStore(database);
			await claim(store, 'claim-token-0001');
			sqlite.exec(`
				UPDATE delivery_outbox
				SET locked_at='2026-09-11T23:54:59.000Z'
				WHERE id='01940000-0000-7000-8000-000000000001';
				UPDATE recipient
				SET status='viewed', updated_at='2026-09-11T23:59:00.000Z'
				WHERE id='01930000-0000-7000-8000-000000000001';
			`);

			await expect(claim(store, 'claim-token-0002')).resolves.toEqual([]);
			const row = sqlite
				.prepare(
					'SELECT status, retryable, sealed_capability, claim_token, locked_at, last_error FROM delivery_outbox'
				)
				.get() as Record<string, unknown>;
			expect(row).toEqual({
				status: 'failed',
				retryable: 0,
				sealed_capability: null,
				claim_token: null,
				locked_at: null,
				last_error: 'delivery_not_eligible'
			});
		} finally {
			sqlite.close();
		}
	});

	it('finds and reseals a non-processing row sealed under a stale key', async () => {
		const { database, sqlite } = fixture();
		try {
			const store = new D1DeliveryOutboxStore(database);
			const stale = await store.findStaleSealedCapabilities({
				activeSealingKeyId: 'key-2',
				limit: 25
			});
			expect(stale).toEqual([
				{
					deliveryId: '01940000-0000-7000-8000-000000000001',
					envelopeId: '01920000-0000-7000-8000-000000000001',
					recipientId: '01930000-0000-7000-8000-000000000001',
					sealedCapability: 'skdc1_ciphertext',
					sealingKeyId: 'key-1'
				}
			]);

			await expect(
				store.resealCapability({
					deliveryId: '01940000-0000-7000-8000-000000000001',
					previousSealingKeyId: 'key-1',
					sealedCapability: 'skdc1_resealed',
					sealingKeyId: 'key-2',
					sealedCapabilitySha256: 'resealed-hash',
					updatedAt: '2026-09-12T00:05:00.000Z'
				})
			).resolves.toEqual({ outcome: 'resealed' });

			const row = sqlite
				.prepare('SELECT sealed_capability, sealing_key_id FROM delivery_outbox')
				.get();
			expect(row).toEqual({ sealed_capability: 'skdc1_resealed', sealing_key_id: 'key-2' });

			await expect(
				store.findStaleSealedCapabilities({ activeSealingKeyId: 'key-2', limit: 25 })
			).resolves.toEqual([]);
		} finally {
			sqlite.close();
		}
	});

	it('does not reseal a row already claimed for processing, or a stale CAS', async () => {
		const { database, sqlite } = fixture();
		try {
			const store = new D1DeliveryOutboxStore(database);
			sqlite.exec(`
				UPDATE delivery_outbox
				SET status = 'processing', claim_token = 'lease-token-0001', locked_at = '2026-09-12T00:00:00.000Z'
				WHERE id = '01940000-0000-7000-8000-000000000001';
			`);

			await expect(
				store.findStaleSealedCapabilities({ activeSealingKeyId: 'key-2', limit: 25 })
			).resolves.toEqual([]);
			await expect(
				store.resealCapability({
					deliveryId: '01940000-0000-7000-8000-000000000001',
					previousSealingKeyId: 'key-1',
					sealedCapability: 'skdc1_resealed',
					sealingKeyId: 'key-2',
					sealedCapabilitySha256: 'resealed-hash',
					updatedAt: '2026-09-12T00:05:00.000Z'
				})
			).resolves.toEqual({ outcome: 'stale' });
		} finally {
			sqlite.close();
		}
	});

	it('projects retryable errorCode and attempts via D1DeliveryStatusStore and clears errorCode once delivered', async () => {
		const { database, sqlite } = fixture();
		try {
			const outbox = new D1DeliveryOutboxStore(database);
			const statusService = new DeliveryStatusService(new D1DeliveryStatusStore(database));

			const firstClaims = await outbox.claimPendingInvitations({
				claimToken: 'lease-token-retry-1',
				claimedAt: '2026-09-12T00:00:00.000Z',
				staleBefore: '2026-09-11T23:55:00.000Z',
				limit: 10
			});
			expect(firstClaims).toHaveLength(1);

			await expect(
				outbox.failInvitationDelivery({
					deliveryId: firstClaims[0].deliveryId,
					claimToken: 'lease-token-retry-1',
					errorCode: 'e_quota_exceeded',
					retryable: true,
					nextAvailableAt: '2026-09-12T00:00:30.000Z',
					failedAt: '2026-09-12T00:00:01.000Z'
				})
			).resolves.toEqual({ outcome: 'failed' });

			await expect(
				statusService.find('01920000-0000-7000-8000-000000000001')
			).resolves.toMatchObject({
				envelopeId: '01920000-0000-7000-8000-000000000001',
				deliveries: [
					{
						recipientId: '01930000-0000-7000-8000-000000000001',
						status: 'failed',
						retryable: true,
						attempts: 1,
						availableAt: '2026-09-12T00:00:30.000Z',
						deliveredAt: null,
						errorCode: 'e_quota_exceeded'
					}
				]
			});

			const secondClaims = await outbox.claimPendingInvitations({
				claimToken: 'lease-token-retry-2',
				claimedAt: '2026-09-12T00:00:35.000Z',
				staleBefore: '2026-09-12T00:00:00.000Z',
				limit: 10
			});
			expect(secondClaims).toHaveLength(1);
			expect(secondClaims[0].attempts).toBe(2);

			await expect(
				outbox.completeInvitationDelivery({
					deliveryId: secondClaims[0].deliveryId,
					claimToken: 'lease-token-retry-2',
					deliveredAt: '2026-09-12T00:00:36.000Z',
					providerMessageId: '<msg-1@example.com>'
				})
			).resolves.toEqual({ outcome: 'completed' });

			await expect(
				statusService.find('01920000-0000-7000-8000-000000000001')
			).resolves.toMatchObject({
				deliveries: [
					{
						recipientId: '01930000-0000-7000-8000-000000000001',
						status: 'delivered',
						retryable: false,
						attempts: 2,
						deliveredAt: '2026-09-12T00:00:36.000Z',
						errorCode: null
					}
				]
			});
		} finally {
			sqlite.close();
		}
	});
});
