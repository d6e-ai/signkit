import { DatabaseSync } from 'node:sqlite';
import type { RequestEvent } from '@sveltejs/kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { D1DeliveryOutboxStore } from '$lib/adapters/db/d1-delivery-outbox-store';
import { applyD1Migrations, sqliteD1Database } from '$lib/adapters/db/sqlite-d1-test-support';
import { InvitationDeliveryService } from '$lib/application/delivery/delivery-service';
import {
	PRIMARY_MAINTENANCE_CRON,
	runScheduledMaintenance
} from '$lib/cloudflare/scheduled-maintenance';
import { MAINTENANCE_BATCH_OBSERVED_HEADER } from '$lib/observability/maintenance-telemetry';
import type { MailMessage, MailSender, MailSendReceipt } from '$lib/ports/mail-sender';
import { AesGcmRecipientCapabilitySealer } from '$lib/security/delivery-capability';
import { issueRecipientCapability } from '$lib/security/recipient-capability';
import { sha256Hex } from '$lib/security/sealing-keyring';
import { createDeliveryDrainHandler } from './delivery-drain';
import { scheduleImmediateInvitationDeliveryDrain } from './immediate-delivery-drain';

const NOW: Date = new Date('2026-09-12T00:00:00.000Z');
const CREATED_AT: string = '2026-09-11T00:00:00.000Z';
const EXPIRES_AT: string = '2026-09-25T00:00:00.000Z';
const ENVELOPE_ID: string = '01920000-0000-7000-8000-000000000001';
const RECIPIENT_COUNT: number = 12;
const WORKER_SECRET: string = 'scheduled-drain-test-secret-0000000001';
const SEALING_KEY: string = btoa(
	String.fromCharCode(...Array.from({ length: 32 }, (_, index: number): number => index + 1))
);

afterEach((): void => {
	vi.restoreAllMocks();
});

/** Accepts nothing until released, like a provider that is slow to answer. */
class HeldMail implements MailSender {
	readonly started: string[] = [];
	#held: boolean = true;
	readonly #waiting: (() => void)[] = [];

	async send(message: MailMessage): Promise<MailSendReceipt> {
		this.started.push(message.to);
		if (this.#held) {
			await new Promise<void>((resolve: () => void): void => {
				this.#waiting.push(resolve);
			});
		}
		return { outcome: 'accepted', providerMessageId: `provider-${this.started.length}` };
	}

	release(): void {
		this.#held = false;
		for (const resolve of this.#waiting.splice(0)) resolve();
	}
}

async function sentEnvelope(sealer: AesGcmRecipientCapabilitySealer): Promise<DatabaseSync> {
	const sqlite: DatabaseSync = new DatabaseSync(':memory:');
	applyD1Migrations(sqlite);
	sqlite.exec(`
		INSERT INTO instance_member (user_id, role, status, created_at, updated_at)
		VALUES ('user-1', 'owner', 'active', '${CREATED_AT}', '${CREATED_AT}');
		INSERT INTO envelope (
			id, created_by_user_id, title, status, repository_generation, repository_head,
			sent_commit_sha, created_at, updated_at
		) VALUES (
			'${ENVELOPE_ID}', 'user-1', 'Agreement', 'sent', 1, 'commit-1',
			'commit-1', '${CREATED_AT}', '${CREATED_AT}'
		);
	`);
	for (let index: number = 1; index <= RECIPIENT_COUNT; index += 1) {
		const suffix: string = String(index).padStart(12, '0');
		const recipientId: string = `01930000-0000-7000-8000-${suffix}`;
		const deliveryId: string = `01940000-0000-7000-8000-${suffix}`;
		const { token, tokenHash } = await issueRecipientCapability();
		const { sealedCapability, sealingKeyId } = await sealer.seal(token, {
			envelopeId: ENVELOPE_ID,
			recipientId,
			deliveryId
		});
		sqlite
			.prepare(
				`INSERT INTO recipient (
					id, envelope_id, email, name, role, locale, routing_order, status, capability_hash,
					capability_expires_at, created_at, updated_at
				) VALUES (?, ?, ?, ?, 'signer', 'en', 1, 'pending', ?, ?, ?, ?)`
			)
			.run(
				recipientId,
				ENVELOPE_ID,
				`recipient-${index}@example.com`,
				`Recipient ${index}`,
				tokenHash,
				EXPIRES_AT,
				CREATED_AT,
				CREATED_AT
			);
		sqlite
			.prepare(
				`INSERT INTO delivery_outbox (
					id, envelope_id, recipient_id, kind, status, capability_hash,
					reserved_capability_expires_at, sealed_capability, sealing_key_id,
					sealed_capability_sha256, available_at, attempts, created_at, updated_at, retryable
				) VALUES (?, ?, ?, 'recipient_invitation', 'pending', ?, ?, ?, ?, ?, ?, 0, ?, ?, 1)`
			)
			.run(
				deliveryId,
				ENVELOPE_ID,
				recipientId,
				tokenHash,
				EXPIRES_AT,
				sealedCapability,
				sealingKeyId,
				await sha256Hex(new TextEncoder().encode(sealedCapability)),
				CREATED_AT,
				CREATED_AT,
				CREATED_AT
			);
	}
	return sqlite;
}

function deliveryStates(sqlite: DatabaseSync): Record<string, number> {
	const rows = sqlite
		.prepare(
			`SELECT status || '/' || attempts AS state, COUNT(*) AS total
			 FROM delivery_outbox GROUP BY status, attempts`
		)
		.all() as { state: string; total: number }[];
	return Object.fromEntries(rows.map(({ state, total }): [string, number] => [state, total]));
}

/** Runs the real one-minute trigger; only the invitation drain has work here. */
async function runPrimaryCron(service: InvitationDeliveryService): Promise<void> {
	const drain = createDeliveryDrainHandler(
		(): InvitationDeliveryService => service,
		(): string => WORKER_SECRET
	);
	const jobs: Promise<unknown>[] = [];
	runScheduledMaintenance(
		async (request: Request): Promise<Response> => {
			const url: URL = new URL(request.url);
			if (url.pathname !== '/api/v1/system/deliveries/drain') {
				return new Response(null, { headers: { [MAINTENANCE_BATCH_OBSERVED_HEADER]: '1' } });
			}
			return await drain({ request, url } as RequestEvent as Parameters<typeof drain>[0]);
		},
		{ DELIVERY_WORKER_SECRET: WORKER_SECRET },
		{ waitUntil: (job: Promise<unknown>): number => jobs.push(job) },
		PRIMARY_MAINTENANCE_CRON
	);
	await Promise.all(jobs);
}

describe('immediate invitation drain against a D1 outbox', () => {
	it('claims only what it sends at once and leaves the rest for the scheduled drain', async () => {
		vi.spyOn(console, 'log').mockImplementation((): void => undefined);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation((): void => undefined);
		const sealer = new AesGcmRecipientCapabilitySealer(SEALING_KEY);
		const sqlite: DatabaseSync = await sentEnvelope(sealer);
		try {
			const mail = new HeldMail();
			const service = new InvitationDeliveryService(
				new D1DeliveryOutboxStore(sqliteD1Database(sqlite)),
				sealer,
				mail,
				'https://signkit.example',
				{ fromEmail: 'noreply@signkit.example', fromName: 'SignKit' },
				(): Date => NOW
			);
			const background: Promise<unknown>[] = [];

			scheduleImmediateInvitationDeliveryDrain(
				{
					context: { waitUntil: (task: Promise<unknown>): number => background.push(task) }
				} as unknown as App.Platform,
				(): InvitationDeliveryService => service
			);
			await vi.waitFor((): void => expect(mail.started).toHaveLength(5));

			// A claimed row still waiting for its turn would be cut off with the
			// request's background work, and sent again after its lease ran out.
			expect(deliveryStates(sqlite)).toEqual({ 'processing/1': 5, 'pending/0': 7 });

			mail.release();
			await Promise.all(background);
			expect(deliveryStates(sqlite)).toEqual({ 'delivered/1': 5, 'pending/0': 7 });

			await runPrimaryCron(service);
			expect(deliveryStates(sqlite)).toEqual({ 'delivered/1': RECIPIENT_COUNT });
			expect(mail.started).toHaveLength(RECIPIENT_COUNT);
			expect(new Set(mail.started).size).toBe(RECIPIENT_COUNT);
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			sqlite.close();
		}
	});
});
