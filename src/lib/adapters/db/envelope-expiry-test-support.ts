import { expect, it } from 'vitest';
import {
	EnvelopeExpiryDrainService,
	type EnvelopeExpiryBatchResult
} from '$lib/application/delivery/envelope-expiry-service';
import { hashAuditEventV3 } from '$lib/domain/audit';
import type { EnvelopeExpiryStore } from '$lib/ports/envelope-expiry-store';

const ENVELOPE_ID: string = '01900000-0000-7000-8000-000000000001';
const OTHER_ENVELOPE_ID: string = '01900000-0000-7000-8000-000000000002';
const COMMIT_SHA: string = 'c'.repeat(40);
const SENT_AT: string = '2026-09-01T00:00:00.000Z';
const NOW: string = '2026-09-13T00:00:00.000Z';
const LAPSED: string = '2026-09-12T00:00:00.000Z';
const LIVE: string = '2026-09-14T00:00:00.000Z';

/** One migrated database without envelopes behind the real expiry store of one dialect. */
export interface EnvelopeExpiryDatabase {
	store: EnvelopeExpiryStore;
	execute(statement: string): Promise<void>;
	query(statement: string): Promise<readonly Record<string, unknown>[]>;
}

type EnvelopeStatus =
	'draft' | 'ready' | 'sent' | 'in_progress' | 'completed' | 'declined' | 'expired' | 'voided';
type DeliveryStatus = 'blocked' | 'pending' | 'processing' | 'retrying' | 'delivered';

interface SeedRecipient {
	role?: 'signer' | 'approver' | 'viewer' | 'cc';
	status?: 'pending' | 'viewed' | 'completed' | 'declined';
	/** Null until the recipient's routing group is released. */
	expiresAt: string | null;
	delivery?: DeliveryStatus;
}

interface RecipientState {
	status: string;
	revokedAt: string | null;
}

interface DeliveryState {
	status: string;
	retryable: boolean;
	sealed: boolean;
	lastError: string | null;
}

const EMPTY_RUN: EnvelopeExpiryBatchResult = {
	discovered: 0,
	expired: 0,
	skipped: 0,
	outcomes: []
};

function recipientId(envelopeId: string, index: number): string {
	return `0193${envelopeId.slice(-1)}000-0000-7000-8000-00000000000${index + 1}`;
}

function sqlText(value: string | null): string {
	return value === null ? 'NULL' : `'${value}'`;
}

function isoInstant(value: unknown): string | null {
	return value === null ? null : new Date(value as string | Date).toISOString();
}

async function seedEnvelope(
	database: EnvelopeExpiryDatabase,
	status: EnvelopeStatus,
	recipients: readonly SeedRecipient[],
	envelopeId: string = ENVELOPE_ID
): Promise<void> {
	await database.execute(`INSERT INTO envelope (id, created_by_user_id, title, status,
		repository_generation, repository_head, sent_commit_sha, created_at, updated_at)
		VALUES ('${envelopeId}', 'user-1', 'Agreement', '${status}', 2, '${COMMIT_SHA}',
		'${COMMIT_SHA}', '${SENT_AT}', '${SENT_AT}')`);
	for (const [index, recipient] of recipients.entries()) {
		const id: string = recipientId(envelopeId, index);
		const capabilityHash: string = `hash-${id}`;
		await database.execute(`INSERT INTO recipient (id, envelope_id, email, name, role, locale,
			routing_order, status, capability_hash, capability_expires_at, created_at, updated_at)
			VALUES ('${id}', '${envelopeId}', '${id}@example.test', 'Recipient',
			'${recipient.role ?? 'signer'}', 'en', ${index + 1}, '${recipient.status ?? 'pending'}',
			'${capabilityHash}', ${sqlText(recipient.expiresAt)}, '${SENT_AT}', '${SENT_AT}')`);
		if (recipient.delivery === undefined) continue;
		const delivery: DeliveryStatus = recipient.delivery;
		const processing: boolean = delivery === 'processing';
		const delivered: boolean = delivery === 'delivered';
		await database.execute(`INSERT INTO delivery_outbox (id, envelope_id, recipient_id, kind,
			status, capability_hash, sealed_capability, sealing_key_id, sealed_capability_sha256,
			available_at, attempts, claim_token, locked_at, retryable, created_at, updated_at)
			VALUES ('${id.replace('0193', '0194')}', '${envelopeId}', '${id}', 'recipient_invitation',
			'${delivery === 'retrying' ? 'failed' : delivery}', '${capabilityHash}',
			${delivered ? 'NULL' : "'sealed'"}, 'key-1', '${'d'.repeat(64)}',
			${delivery === 'blocked' ? 'NULL' : `'${SENT_AT}'`}, 0,
			${processing ? "'claim-token-0000001'" : 'NULL'}, ${processing ? `'${SENT_AT}'` : 'NULL'},
			${!delivered}, '${SENT_AT}', '${SENT_AT}')`);
	}
	await appendAuditEvent(database, 1, 'envelope.sent', null, envelopeId);
}

/** Appends one audit event and returns its hash. */
async function appendAuditEvent(
	database: EnvelopeExpiryDatabase,
	sequence: number,
	eventType: string,
	previousHash: string | null,
	envelopeId: string = ENVELOPE_ID
): Promise<string> {
	const eventHash: string = await hashAuditEventV3(
		{
			sequence,
			eventType,
			actorType: 'user',
			actorId: 'user-1',
			occurredAt: SENT_AT,
			payload: {},
			previousHash
		},
		{ envelopeId }
	);
	await database.execute(`INSERT INTO audit_event (id, envelope_id, sequence, event_type,
		actor_type, actor_id, payload_json, previous_hash, event_hash, occurred_at, hash_version)
		VALUES ('0196${envelopeId.slice(-1)}000-0000-7000-8000-00000000000${sequence}',
		'${envelopeId}', ${sequence}, '${eventType}', 'user', 'user-1', '{}',
		${sqlText(previousHash)}, '${eventHash}', '${SENT_AT}', 3)`);
	return eventHash;
}

async function drain(
	database: EnvelopeExpiryDatabase,
	overrides: Partial<EnvelopeExpiryStore> = {}
): Promise<EnvelopeExpiryBatchResult> {
	const { store } = database;
	return await new EnvelopeExpiryDrainService(
		{
			discoverExpirableEnvelopes: (command) => store.discoverExpirableEnvelopes(command),
			prepareEnvelopeExpiry: (envelopeId, now) => store.prepareEnvelopeExpiry(envelopeId, now),
			publishEnvelopeExpiry: (command) => store.publishEnvelopeExpiry(command),
			...overrides
		},
		(): Date => new Date(NOW)
	).drainExpiredEnvelopes();
}

async function envelopeStatus(
	database: EnvelopeExpiryDatabase,
	envelopeId: string = ENVELOPE_ID
): Promise<unknown> {
	const [row] = await database.query(`SELECT status FROM envelope WHERE id = '${envelopeId}'`);
	return row?.status;
}

async function recipientStates(
	database: EnvelopeExpiryDatabase
): Promise<readonly RecipientState[]> {
	const rows = await database.query(
		'SELECT status, capability_revoked_at FROM recipient ORDER BY id'
	);
	return rows.map((row): RecipientState => ({
		status: String(row.status),
		revokedAt: isoInstant(row.capability_revoked_at)
	}));
}

async function deliveryStates(database: EnvelopeExpiryDatabase): Promise<readonly DeliveryState[]> {
	const rows = await database.query(
		'SELECT status, retryable, sealed_capability, last_error FROM delivery_outbox ORDER BY id'
	);
	return rows.map((row): DeliveryState => ({
		status: String(row.status),
		retryable: Boolean(row.retryable),
		sealed: row.sealed_capability !== null,
		lastError: row.last_error as string | null
	}));
}

/** Every row an expiry run may touch, for asserting that a run changed nothing. */
async function everything(database: EnvelopeExpiryDatabase): Promise<readonly unknown[]> {
	return await Promise.all([
		database.query('SELECT * FROM envelope ORDER BY id'),
		database.query('SELECT * FROM recipient ORDER BY id'),
		database.query('SELECT * FROM delivery_outbox ORDER BY id'),
		database.query('SELECT * FROM audit_event ORDER BY envelope_id, sequence')
	]);
}

/**
 * The expiry contract both SQL dialects must satisfy, driven through the real
 * drain service so that discovery, preparation, and publication all execute.
 */
export function itExpiresLapsedEnvelopes(openDatabase: () => Promise<EnvelopeExpiryDatabase>) {
	it('expires a sent envelope, revokes unused links, and stops its open deliveries', async () => {
		const database = await openDatabase();
		await seedEnvelope(database, 'sent', [
			{ expiresAt: LAPSED, delivery: 'pending' },
			{ role: 'approver', status: 'viewed', expiresAt: LAPSED, delivery: 'delivered' },
			{ expiresAt: LAPSED, delivery: 'retrying' },
			{ expiresAt: LAPSED, delivery: 'processing' },
			{ expiresAt: null, delivery: 'blocked' },
			{ role: 'cc', expiresAt: null }
		]);

		expect(await drain(database)).toEqual({
			discovered: 1,
			expired: 1,
			skipped: 0,
			outcomes: [{ envelopeId: ENVELOPE_ID, outcome: 'expired' }]
		});

		const [envelope] = await database.query('SELECT status, updated_at FROM envelope');
		expect(envelope.status).toBe('expired');
		expect(isoInstant(envelope.updated_at)).toBe(NOW);
		expect((await recipientStates(database)).map((recipient) => recipient.revokedAt)).toEqual(
			Array(6).fill(NOW)
		);
		const stopped: DeliveryState = {
			status: 'failed',
			retryable: false,
			sealed: false,
			lastError: 'envelope_terminal'
		};
		expect(await deliveryStates(database)).toEqual([
			stopped,
			{ status: 'delivered', retryable: false, sealed: false, lastError: null },
			stopped,
			{ status: 'processing', retryable: true, sealed: true, lastError: null },
			stopped
		]);
	});

	it('expires an in_progress envelope without touching the recipient who completed', async () => {
		const database = await openDatabase();
		await seedEnvelope(database, 'in_progress', [
			{ status: 'completed', expiresAt: LAPSED },
			{ status: 'viewed', expiresAt: LAPSED }
		]);

		expect(await drain(database)).toMatchObject({ discovered: 1, expired: 1 });
		expect(await envelopeStatus(database)).toBe('expired');
		expect(await recipientStates(database)).toEqual([
			{ status: 'completed', revokedAt: null },
			{ status: 'viewed', revokedAt: NOW }
		]);
	});

	it('chains one verifiable envelope.expired audit event', async () => {
		const database = await openDatabase();
		await seedEnvelope(database, 'sent', [{ expiresAt: LAPSED }]);
		await drain(database);

		const [sent, expired, ...rest] = await database.query(
			'SELECT * FROM audit_event ORDER BY sequence'
		);
		expect(rest).toEqual([]);
		expect(expired).toMatchObject({
			event_type: 'envelope.expired',
			actor_type: 'system',
			actor_id: 'envelope-expiry-drain',
			previous_hash: sent.event_hash,
			hash_version: 3
		});
		const payload: unknown = JSON.parse(String(expired.payload_json));
		expect(payload).toEqual({
			previousStatus: 'sent',
			generation: 2,
			repositoryHead: COMMIT_SHA,
			sentCommitSha: COMMIT_SHA,
			expiredAt: NOW,
			revokedCapabilities: {
				reason: 'envelope_expired',
				recipientIds: [recipientId(ENVELOPE_ID, 0)]
			}
		});
		expect(expired.event_hash).toBe(
			await hashAuditEventV3(
				{
					sequence: Number(expired.sequence),
					eventType: 'envelope.expired',
					actorType: 'system',
					actorId: 'envelope-expiry-drain',
					occurredAt: isoInstant(expired.occurred_at) as string,
					payload,
					previousHash: String(sent.event_hash)
				},
				{ envelopeId: ENVELOPE_ID }
			)
		);
	});

	it('expires a link at its exact expiry and not a millisecond earlier', async () => {
		const database = await openDatabase();
		await seedEnvelope(database, 'sent', [{ expiresAt: NOW }]);
		await seedEnvelope(
			database,
			'sent',
			[{ expiresAt: '2026-09-13T00:00:00.001Z' }],
			OTHER_ENVELOPE_ID
		);

		expect(await drain(database)).toMatchObject({ discovered: 1, expired: 1 });
		expect(await envelopeStatus(database)).toBe('expired');
		expect(await envelopeStatus(database, OTHER_ENVELOPE_ID)).toBe('sent');
	});

	it.each<[string, EnvelopeStatus, readonly SeedRecipient[]]>([
		[
			'another signer can still act',
			'sent',
			[{ expiresAt: LAPSED }, { status: 'viewed', expiresAt: LIVE }]
		],
		['no signer or approver was released yet', 'sent', [{ expiresAt: null }]],
		['only a viewer lapsed', 'in_progress', [{ role: 'viewer', expiresAt: LAPSED }]],
		[
			'the lapsed recipient already signed and the next is not released',
			'in_progress',
			[{ status: 'completed', expiresAt: LAPSED }, { expiresAt: null }]
		],
		['it is a draft', 'draft', [{ expiresAt: LAPSED }]],
		['it is ready', 'ready', [{ expiresAt: LAPSED }]],
		['it is completed', 'completed', [{ status: 'completed', expiresAt: LAPSED }]],
		[
			'it is completed but a recipient is still pending',
			'completed',
			[{ status: 'completed', expiresAt: LAPSED }, { expiresAt: LAPSED }]
		],
		['it is declined', 'declined', [{ status: 'declined', expiresAt: LAPSED }]],
		[
			'it is declined while another recipient was pending',
			'declined',
			[{ status: 'declined', expiresAt: LAPSED }, { expiresAt: LAPSED }]
		],
		['it is voided', 'voided', [{ expiresAt: LAPSED }]],
		['it is already expired', 'expired', [{ expiresAt: LAPSED }]]
	])('leaves an envelope unchanged when %s', async (_name, status, recipients) => {
		const database = await openDatabase();
		await seedEnvelope(database, status, recipients);
		const before = await everything(database);

		expect(await drain(database)).toEqual(EMPTY_RUN);
		// The store must refuse it by itself too, as it does when discovery is out of date.
		expect(await database.store.prepareEnvelopeExpiry(ENVELOPE_ID, NOW)).toEqual({
			outcome: 'not_eligible'
		});
		expect(await everything(database)).toEqual(before);
	});

	it('judges each envelope by its own recipients', async () => {
		const database = await openDatabase();
		await seedEnvelope(database, 'sent', [{ expiresAt: LAPSED }]);
		await seedEnvelope(database, 'sent', [{ expiresAt: LIVE }], OTHER_ENVELOPE_ID);

		expect(await drain(database)).toMatchObject({ discovered: 1, expired: 1 });
		expect(await envelopeStatus(database)).toBe('expired');
		expect(await envelopeStatus(database, OTHER_ENVELOPE_ID)).toBe('sent');
		expect(await database.store.prepareEnvelopeExpiry(OTHER_ENVELOPE_ID, NOW)).toEqual({
			outcome: 'not_eligible'
		});
	});

	it('changes nothing on a second run', async () => {
		const database = await openDatabase();
		await seedEnvelope(database, 'sent', [{ expiresAt: LAPSED, delivery: 'pending' }]);
		expect(await drain(database)).toMatchObject({ expired: 1 });
		const afterFirst = await everything(database);

		expect(await drain(database)).toEqual(EMPTY_RUN);
		expect(await everything(database)).toEqual(afterFirst);
	});

	it('expires an envelope once when two runs overlap', async () => {
		const database = await openDatabase();
		await seedEnvelope(database, 'sent', [{ expiresAt: LAPSED }]);

		const runs = await Promise.all([drain(database), drain(database)]);

		expect(runs.map((run) => run.expired).sort()).toEqual([0, 1]);
		expect(await envelopeStatus(database)).toBe('expired');
		expect(
			await database.query(`SELECT id FROM audit_event WHERE event_type = 'envelope.expired'`)
		).toHaveLength(1);
	});

	it.each([
		['a new link is issued', `UPDATE recipient SET capability_expires_at = '${LIVE}'`],
		['the envelope is voided', `UPDATE envelope SET status = 'voided'`],
		['the last signer signs', `UPDATE recipient SET status = 'completed'`]
	])('skips an envelope when %s after discovery', async (_name, change) => {
		for (const moment of ['before preparation', 'before publication'] as const) {
			const database = await openDatabase();
			await seedEnvelope(database, 'sent', [{ expiresAt: LAPSED, delivery: 'pending' }]);
			let changed: readonly unknown[] = [];
			const interleave = async (): Promise<void> => {
				await database.execute(change);
				changed = await everything(database);
			};

			const run = await drain(
				database,
				moment === 'before preparation'
					? {
							prepareEnvelopeExpiry: async (envelopeId, now) => {
								await interleave();
								return await database.store.prepareEnvelopeExpiry(envelopeId, now);
							}
						}
					: {
							publishEnvelopeExpiry: async (command) => {
								await interleave();
								return await database.store.publishEnvelopeExpiry(command);
							}
						}
			);

			expect(run, moment).toMatchObject({ discovered: 1, expired: 0, skipped: 1 });
			expect(await everything(database), moment).toEqual(changed);
		}
	});

	it('retries when another audit event lands before publication', async () => {
		const database = await openDatabase();
		await seedEnvelope(database, 'sent', [{ expiresAt: LAPSED }]);
		let interleaved: string | null = null;

		const run = await drain(database, {
			publishEnvelopeExpiry: async (command) => {
				interleaved ??= await appendAuditEvent(
					database,
					2,
					'envelope.noted',
					command.previousAuditHash
				);
				return await database.store.publishEnvelopeExpiry(command);
			}
		});

		expect(run).toMatchObject({ discovered: 1, expired: 1, skipped: 0 });
		const events = await database.query(
			'SELECT sequence, event_type, previous_hash FROM audit_event ORDER BY sequence'
		);
		expect(events.map((event) => Number(event.sequence))).toEqual([1, 2, 3]);
		expect(events[2]).toMatchObject({
			event_type: 'envelope.expired',
			previous_hash: interleaved
		});
	});
}
