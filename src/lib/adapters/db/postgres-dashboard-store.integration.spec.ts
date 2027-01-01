import { readFileSync, readdirSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newUuidV7 } from '$lib/ids/uuid-v7';
import { normalizeRecipientEmail } from '$lib/domain/recipient-identity';
import { normalizeSearchText } from '$lib/domain/search-text';
import { decodeDashboardCursor } from '$lib/application/dashboard/cursor';
import { EnvelopeApplication } from '$lib/application/envelopes/service';
import { EnvelopeReadyApplication } from '$lib/application/envelopes/ready';
import {
	MAX_DASHBOARD_QUERY_LENGTH,
	type DashboardActor,
	type DashboardStoreQuery
} from '$lib/ports/dashboard-store';
import { backfillPostgresDashboardSearchKeys } from './postgres-dashboard-search-backfill';
import { PostgresDashboardStore } from './postgres-dashboard-store';
import { PostgresEnvelopeApplicationStore } from './postgres-envelope-application-store';
import { PostgresEnvelopeReadyStore } from './postgres-envelope-ready-store';
import { PostgresRecipientSignerChangeStore } from './postgres-recipient-signer-change-store';
import {
	AUDIT_HASH,
	AUDIT_ID,
	changeInput,
	COMMIT_SHA,
	ENVELOPE_ID as SIGNER_CHANGE_ENVELOPE_ID,
	NOW as SIGNER_CHANGE_NOW,
	OUTBOX_ID,
	RECIPIENT_ID as SIGNER_CHANGE_RECIPIENT_ID,
	SENT_AT,
	seedValues,
	signerChangeApplication
} from './recipient-signer-change-test-support';

const databaseUrl: string | undefined = process.env.POSTGRES_TEST_URL?.trim() || undefined;
const liveDescribe = databaseUrl === undefined ? describe.skip : describe;
const AT: string = '2026-09-11T00:00:00.000Z';
const CALLER: DashboardActor = { email: 'caller@example.com' };

function query(overrides: Partial<DashboardStoreQuery> = {}): DashboardStoreQuery {
	return { view: 'all', query: null, cursor: null, limit: 25, ...overrides };
}

liveDescribe('PostgresDashboardStore integration', () => {
	const schema: string = `signkit_dashboard_${newUuidV7().replaceAll('-', '')}`;
	let sql: ReturnType<typeof postgres> | null = null;
	let secondConnection: ReturnType<typeof postgres> | null = null;
	let ownerId: string;

	beforeAll(async () => {
		sql = postgres(databaseUrl as string, { max: 1, onnotice: (): void => undefined });
		await sql.unsafe(`CREATE SCHEMA "${schema}"`);
		await sql.unsafe(`SET search_path TO "${schema}"`);
		for (const file of readdirSync('migrations/postgres')
			.filter((name: string): boolean => /^\d{4}_.+\.sql$/.test(name))
			.sort()) {
			await sql.unsafe(readFileSync(`migrations/postgres/${file}`, 'utf8'));
		}
		ownerId = `dashboard-owner-${newUuidV7()}`;
		await sql`INSERT INTO instance_member (user_id, role, status, created_at, updated_at)
			VALUES (${ownerId}, 'owner', 'active', ${AT}::timestamptz, ${AT}::timestamptz)`;

		// A second, independent connection pinned to the same schema, used to
		// mutate data concurrently with an in-flight `readDashboard` call --
		// the only way to actually observe whether counts and rows came from
		// one coherent snapshot or two independently-committed ones.
		secondConnection = postgres(databaseUrl as string, { max: 1, onnotice: (): void => undefined });
		await secondConnection.unsafe(`SET search_path TO "${schema}"`);
	});

	afterAll(async () => {
		if (secondConnection !== null) await secondConnection.end({ timeout: 5 });
		if (sql === null) return;
		try {
			await sql.unsafe('SET search_path TO public');
			await sql.unsafe(`DROP SCHEMA "${schema}" CASCADE`);
		} finally {
			await sql.end({ timeout: 5 });
		}
	});

	async function insertEnvelope(title: string, status: string, updatedAt: string): Promise<string> {
		if (sql === null) throw new Error('PostgreSQL unavailable');
		const envelopeId: string = newUuidV7();
		await sql`INSERT INTO envelope (id, created_by_user_id, title, title_search, status, repository_generation,
			repository_head, sent_commit_sha, created_at, updated_at)
			VALUES (${envelopeId}, ${ownerId}, ${title}, ${normalizeSearchText(title)}, ${status}, 1, 'commit-1', NULL,
				${updatedAt}::text::timestamptz, ${updatedAt}::text::timestamptz)`;
		return envelopeId;
	}

	async function insertRecipient(
		envelopeId: string,
		email: string,
		name: string,
		role: string,
		routingOrder: number,
		status: string,
		updatedAt: string
	): Promise<void> {
		if (sql === null) throw new Error('PostgreSQL unavailable');
		await sql`INSERT INTO recipient (id, envelope_id, email, name, name_search, role, locale, routing_order, status, created_at, updated_at)
			VALUES (${newUuidV7()}, ${envelopeId}, ${email}, ${name}, ${normalizeSearchText(name)}, ${role}, 'en', ${routingOrder}, ${status},
				${updatedAt}::timestamptz, ${updatedAt}::timestamptz)`;
	}

	it('classifies action_required and waiting as exclusive buckets based on the active routing turn', async () => {
		const callerTurn: string = await insertEnvelope('Caller turn', 'sent', AT);
		await insertRecipient(callerTurn, CALLER.email, 'Caller', 'signer', 1, 'pending', AT);
		const otherTurn: string = await insertEnvelope('Other turn', 'in_progress', AT);
		await insertRecipient(otherTurn, 'other@example.com', 'Other', 'signer', 1, 'pending', AT);

		const store = new PostgresDashboardStore(sql as ReturnType<typeof postgres>);
		const actionRequired = await store.readDashboard(CALLER, query({ view: 'action_required' }));
		expect(actionRequired.items.map((item) => item.envelope.id)).toEqual([callerTurn]);
		const waiting = await store.readDashboard(CALLER, query({ view: 'waiting' }));
		expect(waiting.items.map((item) => item.envelope.id)).toEqual([otherTurn]);
	});

	it('scopes completed/actionable recipient counts to signer/approver only, with true signed and approved rows, excluding cc', async () => {
		const envelopeId: string = await insertEnvelope('Mixed progress', 'completed', AT);
		await insertRecipient(envelopeId, 'signer@example.com', 'Signer', 'signer', 1, 'completed', AT);
		await insertRecipient(
			envelopeId,
			'approver@example.com',
			'Approver',
			'approver',
			2,
			'completed',
			AT
		);
		await insertRecipient(envelopeId, 'cc@example.com', 'CC', 'cc', 1, 'pending', AT);

		const store = new PostgresDashboardStore(sql as ReturnType<typeof postgres>);
		const page = await store.readDashboard(CALLER, query({ view: 'completed' }));
		const item = page.items.find((candidate) => candidate.envelope.id === envelopeId);
		expect(item?.recipientCount).toBe(3);
		expect(item?.actionableRecipientCount).toBe(2);
		expect(item?.completedRecipientCount).toBe(2);
	});

	it('performs a literal, escaped search across title and recipient name/email', async () => {
		const target: string = await insertEnvelope('50%_off\\deal', 'draft', AT);
		await insertEnvelope('xx50xxoffxxdealxx', 'draft', AT);

		const store = new PostgresDashboardStore(sql as ReturnType<typeof postgres>);
		const page = await store.readDashboard(CALLER, query({ query: '50%_off\\deal' }));
		expect(page.items.map((item) => item.envelope.id)).toEqual([target]);
	});

	it('preserves exact accented and Japanese title and recipient-name searches', async () => {
		const target: string = await insertEnvelope('Überprüfung 契約書', 'draft', AT);
		await insertRecipient(target, 'elodie@example.com', 'Élodie', 'signer', 1, 'pending', AT);
		const store = new PostgresDashboardStore(sql as ReturnType<typeof postgres>);
		for (const text of ['Überprüfung', 'Élodie', '契約書']) {
			const page = await store.readDashboard(CALLER, query({ query: text }));
			expect(page.items.map((item) => item.envelope.id)).toEqual([target]);
		}
	});

	it('searches by as many non-ASCII characters as the worklist accepts', async () => {
		const phrase: string = '業務委託基本契約書および秘密保持に関する覚書';
		const title: string = phrase.repeat(10).slice(0, MAX_DASHBOARD_QUERY_LENGTH);
		const name: string = `株式会社${phrase}_100%担当`;
		const byTitle: string = await insertEnvelope(title, 'draft', AT);
		const byName: string = await insertEnvelope('別の文書', 'draft', AT);
		await insertRecipient(byName, 'long-name@example.com', name, 'signer', 1, 'pending', AT);
		const store = new PostgresDashboardStore(sql as ReturnType<typeof postgres>);
		const search = async (text: string): Promise<string[]> =>
			(await store.readDashboard(CALLER, query({ query: text }))).items.map(
				(item) => item.envelope.id
			);

		expect(await search(title)).toEqual([byTitle]);
		expect(await search(`${title.slice(0, 40)}乱`)).toEqual([]);
		expect(await search(name)).toEqual([byName]);
		expect(await search(name.replace('100%', '1%'))).toEqual([]);
	});

	it('matches title and recipient name/email case-insensitively', async () => {
		const envelopeId: string = await insertEnvelope('Case Sensitive Title', 'draft', AT);
		await insertRecipient(
			envelopeId,
			'Mixed.Case@Example.com',
			'Mixed Case Name',
			'signer',
			1,
			'pending',
			AT
		);

		const store = new PostgresDashboardStore(sql as ReturnType<typeof postgres>);
		const byTitle = await store.readDashboard(CALLER, query({ query: 'CASE sensitive' }));
		expect(byTitle.items.map((item) => item.envelope.id)).toContain(envelopeId);
		const byName = await store.readDashboard(CALLER, query({ query: 'mixed case name' }));
		expect(byName.items.map((item) => item.envelope.id)).toContain(envelopeId);
	});

	it('is case-sensitive at the store layer for the caller email, matching only an already-normalized caller', async () => {
		const envelopeId: string = await insertEnvelope('Case parity', 'sent', AT);
		const storedEmail: string = normalizeRecipientEmail('Normalized@Example.com');
		await insertRecipient(envelopeId, storedEmail, 'Recipient', 'signer', 1, 'pending', AT);

		const store = new PostgresDashboardStore(sql as ReturnType<typeof postgres>);
		const normalizedCaller = await store.readDashboard(
			{ email: normalizeRecipientEmail('NORMALIZED@EXAMPLE.COM') },
			query({ view: 'action_required' })
		);
		expect(normalizedCaller.items.map((item) => item.envelope.id)).toContain(envelopeId);

		const unnormalizedCaller = await store.readDashboard(
			{ email: 'NORMALIZED@EXAMPLE.COM' },
			query({ view: 'action_required' })
		);
		expect(unnormalizedCaller.items.map((item) => item.envelope.id)).not.toContain(envelopeId);
	});

	it('paginates with a stable opaque cursor and counts independent of row volume', async () => {
		const ids: string[] = [];
		for (let index = 0; index < 120; index += 1) {
			ids.push(await insertEnvelope(`Bulk ${index}`, 'draft', AT));
		}
		const expectedOrder: string[] = [...ids].sort().reverse();

		const store = new PostgresDashboardStore(sql as ReturnType<typeof postgres>);
		const firstPage = await store.readDashboard(CALLER, query({ limit: 25 }));
		expect(firstPage.items.map((item) => item.envelope.id)).toEqual(expectedOrder.slice(0, 25));
		expect(firstPage.counts.all).toBeGreaterThanOrEqual(120);
		expect(firstPage.counts.drafts).toBeGreaterThanOrEqual(120);

		const decoded = decodeDashboardCursor(firstPage.nextCursor as string, {
			view: 'all',
			query: null
		});
		expect(decoded.ok).toBe(true);
		if (!decoded.ok) throw new Error('unreachable');
		const secondPage = await store.readDashboard(
			CALLER,
			query({ limit: 25, cursor: decoded.value })
		);
		expect(secondPage.items.map((item) => item.envelope.id)).toEqual(expectedOrder.slice(25, 50));
	});

	it('opens a REPEATABLE READ, READ ONLY transaction, not the READ COMMITTED default of a plain BEGIN', async () => {
		if (secondConnection === null) throw new Error('PostgreSQL unavailable');
		const capturedStatements: string[] = [];
		const debugSql = postgres(databaseUrl as string, {
			max: 1,
			onnotice: (): void => undefined,
			debug: (_connection: number, statement: string): void => {
				capturedStatements.push(statement);
			}
		});
		try {
			await debugSql.unsafe(`SET search_path TO "${schema}"`);
			const store = new PostgresDashboardStore(debugSql);
			await store.readDashboard(CALLER, query());
		} finally {
			await debugSql.end({ timeout: 5 });
		}
		const isolationStatements: string[] = capturedStatements.filter((statement) =>
			/SET\s+TRANSACTION\s+ISOLATION\s+LEVEL/i.test(statement)
		);
		expect(isolationStatements).toHaveLength(1);
		expect(isolationStatements[0]).toMatch(/REPEATABLE READ/i);
		expect(isolationStatements[0]).toMatch(/READ ONLY/i);
	});

	it('reads counts and rows from one coherent snapshot even when another connection writes between them', async () => {
		if (sql === null || secondConnection === null) throw new Error('PostgreSQL unavailable');
		const prefix: string = `Snapshot race ${newUuidV7()}`;
		const stableId: string = await insertEnvelope(`${prefix} stable`, 'draft', AT);
		const newId: string = newUuidV7();
		const connection: ReturnType<typeof postgres> = sql;
		const writer: ReturnType<typeof postgres> = secondConnection;
		const [before] = await connection<
			{ count: number }[]
		>`SELECT COUNT(*)::int AS count FROM envelope`;
		let insertedBetweenReads: boolean = false;

		// Execute the real counts query, then commit through an independent
		// connection before returning its result to the store. Only this test
		// interception controls timing; both queries still run on PostgreSQL.
		// Under READ COMMITTED, the subsequent page query would see `newId`.
		const interceptedSql = {
			begin: <T>(callback: (tx: postgres.TransactionSql) => Promise<T>) =>
				connection.begin(async (tx) => {
					const interceptedTx = new Proxy(tx, {
						apply(target, thisArg, args) {
							const result: unknown = Reflect.apply(target, thisArg, args);
							const template: unknown = args[0];
							if (Array.isArray(template) && template.join('').includes('AS "allCount"')) {
								return Promise.resolve(result).then(async (rows) => {
									await writer`INSERT INTO envelope
										(id, created_by_user_id, title, status, repository_generation,
										 repository_head, created_at, updated_at)
										VALUES (${newId}, ${ownerId}, ${`${prefix} concurrent`}, 'draft',
										 1, 'commit-1', ${AT}::timestamptz, ${AT}::timestamptz)`;
									insertedBetweenReads = true;
									return rows;
								});
							}
							return result;
						}
					});
					return await callback(interceptedTx);
				})
		} as unknown as ReturnType<typeof postgres>;
		const page = await new PostgresDashboardStore(interceptedSql).readDashboard(
			CALLER,
			query({ query: prefix })
		);
		expect(insertedBetweenReads).toBe(true);
		expect(page.counts.all).toBe(before.count);
		expect(page.items.map((item) => item.envelope.id)).toEqual([stableId]);
		const [after] = await writer<{ count: number }[]>`SELECT COUNT(*)::int AS count FROM envelope`;
		expect(after.count).toBe(before.count + 1);
	});

	it('preserves sub-millisecond ordering so a keyset cursor never skips a row between timestamps sharing a millisecond', async () => {
		// Three envelopes whose `updated_at` values share the same
		// millisecond (`.123`) but differ only in microseconds, plus a
		// fourth sharing the exact same microsecond-precision instant as one
		// of them to exercise the `(updated_at, id)` tie-break. If the cursor
		// were derived from `Date#toISOString()` (millisecond precision),
		// all four would collapse to the same cursor tie-break value and a
		// `limit: 1` walk could skip or repeat a row.
		const highest: string = await insertEnvelope(
			'Highest microsecond',
			'draft',
			'2099-01-01T00:00:00.123456Z'
		);
		const middle: string = await insertEnvelope(
			'Middle microsecond',
			'draft',
			'2099-01-01T00:00:00.123123Z'
		);
		const lowest: string = await insertEnvelope(
			'Lowest microsecond',
			'draft',
			'2099-01-01T00:00:00.123000Z'
		);

		const store = new PostgresDashboardStore(sql as ReturnType<typeof postgres>);
		const firstPage = await store.readDashboard(CALLER, query({ limit: 1 }));
		expect(firstPage.items.map((item) => item.envelope.id)).toEqual([highest]);
		expect(firstPage.nextCursor).not.toBeNull();

		const decodedFirst = decodeDashboardCursor(firstPage.nextCursor as string, {
			view: 'all',
			query: null
		});
		expect(decodedFirst.ok).toBe(true);
		if (!decodedFirst.ok) throw new Error('unreachable');
		expect(decodedFirst.value.updatedAt).toBe('2099-01-01T00:00:00.123456Z');

		const secondPage = await store.readDashboard(
			CALLER,
			query({ limit: 1, cursor: decodedFirst.value })
		);
		expect(secondPage.items.map((item) => item.envelope.id)).toEqual([middle]);

		const decodedSecond = decodeDashboardCursor(secondPage.nextCursor as string, {
			view: 'all',
			query: null
		});
		expect(decodedSecond.ok).toBe(true);
		if (!decodedSecond.ok) throw new Error('unreachable');
		expect(decodedSecond.value.updatedAt).toBe('2099-01-01T00:00:00.123123Z');

		const thirdPage = await store.readDashboard(
			CALLER,
			query({ limit: 1, cursor: decodedSecond.value })
		);
		expect(thirdPage.items.map((item) => item.envelope.id)).toEqual([lowest]);
	});

	it('breaks an exact microsecond-precision tie by id, descending, without skipping or repeating a row', async () => {
		const tiedTimestamp: string = '2099-01-02T00:00:00.123456Z';
		const ids: string[] = [];
		for (let i = 0; i < 4; i += 1) {
			ids.push(await insertEnvelope(`Tied ${i}`, 'draft', tiedTimestamp));
		}
		const expectedOrder: string[] = [...ids].sort().reverse();

		const store = new PostgresDashboardStore(sql as ReturnType<typeof postgres>);
		const firstPage = await store.readDashboard(CALLER, query({ limit: 2 }));
		expect(firstPage.items.map((item) => item.envelope.id)).toEqual(expectedOrder.slice(0, 2));

		const decoded = decodeDashboardCursor(firstPage.nextCursor as string, {
			view: 'all',
			query: null
		});
		expect(decoded.ok).toBe(true);
		if (!decoded.ok) throw new Error('unreachable');
		expect(decoded.value.updatedAt).toBe(tiedTimestamp);

		const secondPage = await store.readDashboard(
			CALLER,
			query({ limit: 2, cursor: decoded.value })
		);
		// No skip and no repeat: the second page is exactly the other two
		// tied rows, never overlapping the first page and never omitting one.
		expect(secondPage.items.map((item) => item.envelope.id)).toEqual(expectedOrder.slice(2, 4));
	});

	it('preserves microsecond cursor boundaries with a non-UTC connection TimeZone', async () => {
		if (sql === null) throw new Error('PostgreSQL unavailable');
		const prefix: string = `Timezone precision ${newUuidV7()}`;
		const firstId: string = await insertEnvelope(
			`${prefix} first`,
			'draft',
			'2099-02-01T00:00:00.123456Z'
		);
		const secondId: string = await insertEnvelope(
			`${prefix} second`,
			'draft',
			'2099-02-01T00:00:00.123123Z'
		);
		const thirdId: string = await insertEnvelope(
			`${prefix} third`,
			'draft',
			'2099-02-01T00:00:00.123000Z'
		);
		const store = new PostgresDashboardStore(sql);
		try {
			await sql.unsafe("SET TIME ZONE 'Asia/Tokyo'");
			let cursor: DashboardStoreQuery['cursor'] = null;
			const ids: string[] = [];
			for (let index: number = 0; index < 3; index += 1) {
				const page = await store.readDashboard(CALLER, query({ query: prefix, limit: 1, cursor }));
				ids.push(...page.items.map((item) => item.envelope.id));
				if (page.nextCursor === null) break;
				const decoded = decodeDashboardCursor(page.nextCursor, { view: 'all', query: prefix });
				if (!decoded.ok) throw new Error('Invalid cursor from PostgreSQL');
				cursor = decoded.value;
			}
			expect(ids).toEqual([firstId, secondId, thirdId]);
		} finally {
			await sql.unsafe("SET TIME ZONE 'UTC'");
		}
	});

	it('bounds first-recipient/next-actionable/progress aggregation to a per-envelope indexed LATERAL join, never a sequential scan of the whole recipient table, even with many off-page historical recipients (EXPLAIN evidence)', async () => {
		if (sql === null) throw new Error('PostgreSQL unavailable');
		const envelopeId: string = await insertEnvelope('Plan probe', 'sent', AT);
		await insertRecipient(envelopeId, CALLER.email, 'Caller', 'signer', 1, 'pending', AT);
		// 300 off-page historical envelopes, each with its own recipient:
		// large enough that a sequential scan of the whole `recipient` table
		// would be the clearly inferior plan once PostgreSQL has real
		// statistics (`ANALYZE`) to cost against.
		for (let i = 0; i < 300; i += 1) {
			const historicalId: string = await insertEnvelope(
				`Historical ${i}`,
				'completed',
				'2020-01-01T00:00:00.000Z'
			);
			await insertRecipient(
				historicalId,
				`historical-${i}@example.com`,
				'Historical',
				'signer',
				1,
				'completed',
				AT
			);
		}
		await sql.unsafe('ANALYZE recipient');
		await sql.unsafe('ANALYZE envelope');

		const captured: { statement: string; parameters: postgres.ParameterOrJSON<never>[] }[] = [];
		const debugSql = postgres(databaseUrl as string, {
			max: 1,
			onnotice: (): void => undefined,
			debug: (_connection: number, statement: string, parameters: unknown[]): void => {
				if (statement.includes('WITH page_envelopes')) {
					captured.push({ statement, parameters: parameters as postgres.ParameterOrJSON<never>[] });
				}
			}
		});
		try {
			await debugSql.unsafe(`SET search_path TO "${schema}"`);
			const page = await new PostgresDashboardStore(debugSql).readDashboard(CALLER, query());
			const item = page.items.find((candidate) => candidate.envelope.id === envelopeId);
			expect(item?.recipientCount).toBe(1);
			expect(item?.actionRequired).toBe(true);
		} finally {
			await debugSql.end({ timeout: 5 });
		}
		expect(captured).toHaveLength(1);
		// Explain the exact statement and bindings issued by the adapter, not
		// a hand-written approximation whose joins could be optimized away.
		const planRows = await sql.unsafe(`EXPLAIN ${captured[0].statement}`, captured[0].parameters);
		const planText: string = (planRows as unknown as Record<string, string>[])
			.map((row) => Object.values(row)[0])
			.join('\n');

		expect(planText).not.toMatch(/Seq Scan on recipient\b/);
		expect(planText).toMatch(/Nested Loop/);
		expect(planText).toMatch(
			/Index(?: Only)? Scan using (recipient_envelope_route|recipient_envelope_role_status) on recipient/
		);
	});

	it('matches exact and cross-case accented Latin, NFD/NFC equivalents, Japanese, mixed scripts, Turkish I/İ/ı, and escaped metacharacters', async () => {
		const tag: string = newUuidV7().slice(0, 8);
		const accentedId: string = await insertEnvelope(`ÜBERPRÜFUNG-${tag}`, 'draft', AT);
		await insertRecipient(
			accentedId,
			`elodie-${tag}@example.com`,
			`ÉLODIE-${tag}`,
			'signer',
			1,
			'pending',
			AT
		);
		const japaneseMixedId: string = await insertEnvelope(
			`2026年度 NDA (Überprüfung) — 契約書 パートナー-${tag}`,
			'draft',
			AT
		);
		await insertRecipient(
			japaneseMixedId,
			`sato-${tag}@example.com`,
			`佐藤 がんばる-${tag}`,
			'signer',
			1,
			'pending',
			AT
		);
		const turkishDottedId: string = await insertEnvelope(`İstanbul-${tag}`, 'draft', AT);
		const turkishAsciiId: string = await insertEnvelope(`Istanbul-${tag} Işık-${tag}`, 'draft', AT);
		const turkishDotlessId: string = await insertEnvelope(`ışık-${tag}`, 'draft', AT);
		const metacharId: string = await insertEnvelope(`50%_ÜBERPRÜFUNG\\契約書-${tag}`, 'draft', AT);
		await insertEnvelope(`xx50xxüberprüfungxx契約書-${tag}`, 'draft', AT);

		const store = new PostgresDashboardStore(sql as ReturnType<typeof postgres>);

		for (const text of [
			`Überprüfung-${tag}`,
			`überprüfung-${tag}`,
			`ÜBERPRÜFUNG-${tag}`,
			`U\u0308berpru\u0308fung-${tag}`
		]) {
			const page = await store.readDashboard(CALLER, query({ query: text }));
			expect(page.items.map((item) => item.envelope.id)).toEqual([accentedId]);
		}
		for (const text of [`Élodie-${tag}`, `élodie-${tag}`, `ÉLODIE-${tag}`, `e\u0301lodie-${tag}`]) {
			const page = await store.readDashboard(CALLER, query({ query: text }));
			expect(page.items.map((item) => item.envelope.id)).toEqual([accentedId]);
		}
		const stripped = await store.readDashboard(CALLER, query({ query: `uberprufung-${tag}` }));
		expect(stripped.items).toHaveLength(0);

		const byKanaNfd = await store.readDashboard(
			CALLER,
			query({ query: `ハ\u309Aートナー-${tag}` })
		);
		expect(byKanaNfd.items.map((item) => item.envelope.id)).toEqual([japaneseMixedId]);
		const byRecipientNfd = await store.readDashboard(
			CALLER,
			query({ query: `か\u3099んばる-${tag}` })
		);
		expect(byRecipientNfd.items.map((item) => item.envelope.id)).toEqual([japaneseMixedId]);
		const byMixed = await store.readDashboard(
			CALLER,
			query({ query: `2026年度 nda (überprüfung) — 契約書 パートナー-${tag}` })
		);
		expect(byMixed.items.map((item) => item.envelope.id)).toEqual([japaneseMixedId]);

		const byTurkishDotted = await store.readDashboard(CALLER, query({ query: `İstanbul-${tag}` }));
		expect(byTurkishDotted.items.map((item) => item.envelope.id)).toEqual([turkishDottedId]);
		const byTurkishDottedDecomposed = await store.readDashboard(
			CALLER,
			query({ query: `i\u0307stanbul-${tag}` })
		);
		expect(byTurkishDottedDecomposed.items.map((item) => item.envelope.id)).toEqual([
			turkishDottedId
		]);
		const byAsciiIstanbul = await store.readDashboard(CALLER, query({ query: `istanbul-${tag}` }));
		expect(byAsciiIstanbul.items.map((item) => item.envelope.id)).toEqual([turkishAsciiId]);
		const byAsciiIsik = await store.readDashboard(CALLER, query({ query: `IŞıK-${tag}` }));
		expect(byAsciiIsik.items.map((item) => item.envelope.id)).toEqual([turkishAsciiId]);
		const byDotlessIsik = await store.readDashboard(CALLER, query({ query: `ışık-${tag}` }));
		expect(byDotlessIsik.items.map((item) => item.envelope.id)).toEqual([turkishDotlessId]);
		const byAllCapsIsik = await store.readDashboard(CALLER, query({ query: `IŞIK-${tag}` }));
		expect(byAllCapsIsik.items).toHaveLength(0);

		const byMeta = await store.readDashboard(
			CALLER,
			query({ query: `50%_überprüfung\\契約書-${tag}` })
		);
		expect(byMeta.items.map((item) => item.envelope.id)).toEqual([metacharId]);
	});

	it('backfills NULL search keys safely and idempotently while preserving pre-backfill exact fallback', async () => {
		if (sql === null) throw new Error('PostgreSQL unavailable');
		const tag: string = newUuidV7().slice(0, 8);
		const envelopeId: string = newUuidV7();
		await sql`INSERT INTO envelope (id, created_by_user_id, title, title_search, status, repository_generation,
			repository_head, sent_commit_sha, created_at, updated_at)
			VALUES (${envelopeId}, ${ownerId}, ${`ÜBERPRÜFUNG-BF-${tag}`}, NULL, 'draft', 1, 'commit-1', NULL,
				${AT}::timestamptz, ${AT}::timestamptz)`;
		await sql`INSERT INTO recipient (id, envelope_id, email, name, name_search, role, locale, routing_order, status, created_at, updated_at)
			VALUES (${newUuidV7()}, ${envelopeId}, ${`bf-${tag}@example.com`}, ${`ÉLODIE-BF-${tag}`}, NULL, 'signer', 'en', 1, 'pending',
				${AT}::timestamptz, ${AT}::timestamptz)`;

		const store = new PostgresDashboardStore(sql);
		const preBackfill = await store.readDashboard(
			CALLER,
			query({ query: `ÜBERPRÜFUNG-BF-${tag}` })
		);
		expect(preBackfill.items.map((item) => item.envelope.id)).toEqual([envelopeId]);

		let totalEnvelopes: number = 0;
		let totalRecipients: number = 0;
		for (let round: number = 0; round < 10; round += 1) {
			const batch = await backfillPostgresDashboardSearchKeys(sql, { batchSize: 10 });
			totalEnvelopes += batch.envelopesUpdated;
			totalRecipients += batch.recipientsUpdated;
			if (!batch.hasMore) break;
		}
		expect(totalEnvelopes).toBeGreaterThanOrEqual(1);
		expect(totalRecipients).toBeGreaterThanOrEqual(1);

		const rerun = await backfillPostgresDashboardSearchKeys(sql, { batchSize: 10 });
		expect(rerun).toEqual({
			scanned: 0,
			succeeded: 0,
			envelopesUpdated: 0,
			recipientsUpdated: 0,
			hasMore: false
		});

		const postTitle = await store.readDashboard(CALLER, query({ query: `überprüfung-bf-${tag}` }));
		expect(postTitle.items.map((item) => item.envelope.id)).toEqual([envelopeId]);
		const postRecipient = await store.readDashboard(CALLER, query({ query: `élodie-bf-${tag}` }));
		expect(postRecipient.items.map((item) => item.envelope.id)).toEqual([envelopeId]);

		for (const bad of [0, -1, 1.5, Number.NaN]) {
			await expect(backfillPostgresDashboardSearchKeys(sql, { batchSize: bad })).rejects.toThrow(
				RangeError
			);
		}
	});

	it('covers Greek, Cyrillic, NFD-stored rows matched by NFC queries, email search with Turkish I/İ/ı, and active-search query plans', async () => {
		if (sql === null) throw new Error('PostgreSQL unavailable');
		const tag: string = newUuidV7().slice(0, 8);
		const greekId: string = await insertEnvelope(`ΣΥΜΒΑΣΗ Ελλάδα-${tag}`, 'draft', AT);
		await insertRecipient(
			greekId,
			`istanbul-${tag}@example.com`,
			`Ελένη-${tag}`,
			'signer',
			1,
			'pending',
			AT
		);
		const cyrillicId: string = await insertEnvelope(`ДОГОВОР Поставки-${tag}`, 'draft', AT);
		await insertRecipient(
			cyrillicId,
			`isik-${tag}@example.com`,
			`Иван-${tag}`,
			'signer',
			1,
			'pending',
			AT
		);
		const nfdStoredId: string = await insertEnvelope(
			`E\u0301LODIE か\u3099んばる-${tag}`,
			'draft',
			AT
		);

		const store = new PostgresDashboardStore(sql);
		expect(
			(await store.readDashboard(CALLER, query({ query: `ελλάδα-${tag}` }))).items.map(
				(i) => i.envelope.id
			)
		).toEqual([greekId]);
		expect(
			(await store.readDashboard(CALLER, query({ query: `ΕΛΈΝΗ-${tag}` }))).items.map(
				(i) => i.envelope.id
			)
		).toEqual([greekId]);
		expect(
			(await store.readDashboard(CALLER, query({ query: `договор поставки-${tag}` }))).items.map(
				(i) => i.envelope.id
			)
		).toEqual([cyrillicId]);
		expect(
			(await store.readDashboard(CALLER, query({ query: `ИВАН-${tag}` }))).items.map(
				(i) => i.envelope.id
			)
		).toEqual([cyrillicId]);
		expect(
			(await store.readDashboard(CALLER, query({ query: `élodie がんばる-${tag}` }))).items.map(
				(i) => i.envelope.id
			)
		).toEqual([nfdStoredId]);
		expect(
			(
				await store.readDashboard(CALLER, query({ query: `ISTANBUL-${tag}@EXAMPLE.COM` }))
			).items.map((i) => i.envelope.id)
		).toEqual([greekId]);
		expect(
			(await store.readDashboard(CALLER, query({ query: `İstanbul-${tag}@example.com` }))).items
		).toHaveLength(0);
		expect(
			(await store.readDashboard(CALLER, query({ query: `ışık-${tag}@example.com` }))).items
		).toHaveLength(0);

		// Active-search EXPLAIN check: recipient lookup remains indexed by envelope_id.
		await sql.unsafe('ANALYZE recipient');
		await sql.unsafe('ANALYZE envelope');
		const captured: { statement: string; parameters: postgres.ParameterOrJSON<never>[] }[] = [];
		const debugSql = postgres(databaseUrl as string, {
			max: 1,
			onnotice: (): void => undefined,
			debug: (_connection: number, statement: string, parameters: unknown[]): void => {
				if (statement.includes('WITH page_envelopes')) {
					captured.push({ statement, parameters: parameters as postgres.ParameterOrJSON<never>[] });
				}
			}
		});
		try {
			await debugSql.unsafe(`SET search_path TO "${schema}"`);
			await new PostgresDashboardStore(debugSql).readDashboard(
				CALLER,
				query({ query: `ελλάδα-${tag}` })
			);
		} finally {
			await debugSql.end({ timeout: 5 });
		}
		expect(captured).toHaveLength(1);
		const planRows = await sql.unsafe(`EXPLAIN ${captured[0].statement}`, captured[0].parameters);
		const planText: string = (planRows as unknown as Record<string, string>[])
			.map((row) => Object.values(row)[0])
			.join('\n');
		// Summary LATERAL lookups remain indexed per page envelope even while search is active.
		expect(planText).toMatch(/Index Scan using envelope_updated_id on envelope/);
		expect(planText).toMatch(
			/Index(?: Only)? Scan using (recipient_envelope_route|recipient_envelope_role_status) on recipient/
		);
	});

	it('reports hasMore true when an unbackfilled row is locked by a concurrent transaction, then completes once unlocked', async () => {
		if (sql === null || secondConnection === null) throw new Error('PostgreSQL unavailable');
		const tag: string = newUuidV7().slice(0, 8);
		const lockedId: string = newUuidV7();
		await sql`INSERT INTO envelope (id, created_by_user_id, title, title_search, status,
			repository_generation, repository_head, sent_commit_sha, created_at, updated_at)
			VALUES (${lockedId}, ${ownerId}, ${`ÜBERPRÜFUNG-LOCK-${tag}`}, NULL, 'draft', 1,
				'commit-1', NULL, ${AT}::timestamptz, ${AT}::timestamptz)`;

		let releaseLock: () => void = (): void => undefined;
		let lockAcquired: () => void = (): void => undefined;
		const lockReady = new Promise<void>((resolve) => {
			lockAcquired = resolve;
		});
		const holderDone = secondConnection.begin(async (tx) => {
			await tx`SELECT id FROM envelope WHERE id = ${lockedId} FOR UPDATE`;
			lockAcquired();
			await new Promise<void>((resolve) => {
				releaseLock = resolve;
			});
		});

		await lockReady;
		try {
			const whileLocked = await backfillPostgresDashboardSearchKeys(sql, { batchSize: 10 });
			expect(whileLocked.envelopesUpdated).toBe(0);
			expect(whileLocked.hasMore).toBe(true);
		} finally {
			releaseLock();
			await holderDone;
		}

		const afterUnlock = await backfillPostgresDashboardSearchKeys(sql, { batchSize: 10 });
		expect(afterUnlock.envelopesUpdated).toBe(1);
		expect(afterUnlock.hasMore).toBe(false);
	});

	it('applies 0061 migration over pre-existing ASCII, non-ASCII, and control-character rows and invalidates stale name_search on rolling-deploy updates', async () => {
		const upgradeSchema: string = `signkit_upgrade_${newUuidV7().replaceAll('-', '')}`;
		const upgradeSql = postgres(databaseUrl as string, { max: 1, onnotice: (): void => undefined });
		try {
			await upgradeSql.unsafe(`CREATE SCHEMA "${upgradeSchema}"`);
			await upgradeSql.unsafe(`SET search_path TO "${upgradeSchema}"`);
			const files: string[] = readdirSync('migrations/postgres')
				.filter((name: string): boolean => /^\d{4}_.+\.sql$/.test(name))
				.sort();
			for (const file of files) {
				if (file === '0061_dashboard_search_keys.sql') break;
				await upgradeSql.unsafe(readFileSync(`migrations/postgres/${file}`, 'utf8'));
			}
			const memberId: string = `upgrade-owner-${newUuidV7()}`;
			await upgradeSql`INSERT INTO instance_member (user_id, role, status, created_at, updated_at)
				VALUES (${memberId}, 'owner', 'active', ${AT}::timestamptz, ${AT}::timestamptz)`;

			const asciiId: string = newUuidV7();
			const unicodeId: string = newUuidV7();
			const controlId: string = newUuidV7();
			for (const entry of [
				{ id: asciiId, title: 'ASCII Title 123' },
				{ id: unicodeId, title: 'ÜBERPRÜFUNG 契約書' },
				{ id: controlId, title: 'Tabbed\tTitle' }
			]) {
				await upgradeSql`INSERT INTO envelope (id, created_by_user_id, title, status,
					repository_generation, created_at, updated_at)
					VALUES (${entry.id}, ${memberId}, ${entry.title}, 'draft', 0, ${AT}::timestamptz, ${AT}::timestamptz)`;
			}
			const recipientId: string = newUuidV7();
			await upgradeSql`INSERT INTO recipient (id, envelope_id, email, name, role, locale,
				routing_order, status, created_at, updated_at)
				VALUES (${recipientId}, ${asciiId}, 'alice@example.com', 'Alice ASCII', 'signer', 'en',
					1, 'pending', ${AT}::timestamptz, ${AT}::timestamptz)`;

			await upgradeSql.unsafe(
				readFileSync('migrations/postgres/0061_dashboard_search_keys.sql', 'utf8')
			);

			const migratedEnvelopes = await upgradeSql<
				{ id: string; titleSearch: string | null }[]
			>`SELECT id, title_search AS "titleSearch" FROM envelope WHERE id IN (${asciiId}, ${unicodeId}, ${controlId})`;
			const byId = new Map(migratedEnvelopes.map((row) => [row.id, row.titleSearch]));
			expect(byId.get(asciiId)).toBe('ascii title 123');
			expect(byId.get(unicodeId)).toBeNull();
			expect(byId.get(controlId)).toBeNull();

			// Rolling-deploy trigger: an older worker updating recipient.name without touching
			// name_search clears name_search to NULL rather than leaving a stale key behind.
			await upgradeSql`UPDATE recipient SET name = 'ÉLODIE Replacement' WHERE id = ${recipientId}`;
			const [updatedRecipient] = await upgradeSql<
				{ name: string; nameSearch: string | null }[]
			>`SELECT name, name_search AS "nameSearch" FROM recipient WHERE id = ${recipientId}`;
			expect(updatedRecipient).toEqual({ name: 'ÉLODIE Replacement', nameSearch: null });

			const backfilled = await backfillPostgresDashboardSearchKeys(upgradeSql, { batchSize: 10 });
			expect(backfilled).toEqual({
				scanned: 3,
				succeeded: 3,
				envelopesUpdated: 2,
				recipientsUpdated: 1,
				hasMore: false
			});
		} finally {
			try {
				await upgradeSql.unsafe('SET search_path TO public');
				await upgradeSql.unsafe(`DROP SCHEMA IF EXISTS "${upgradeSchema}" CASCADE`);
			} finally {
				await upgradeSql.end({ timeout: 5 });
			}
		}
	});

	it('keeps title_search and name_search synchronized through envelope creation, ready, and signer change', async () => {
		if (sql === null) throw new Error('PostgreSQL unavailable');
		const tag: string = newUuidV7().slice(0, 8);
		const envelopeStore = new PostgresEnvelopeApplicationStore(sql);
		const envelopeApp = new EnvelopeApplication(envelopeStore);
		const readyApp = new EnvelopeReadyApplication(new PostgresEnvelopeReadyStore(sql));
		const dashboard = new PostgresDashboardStore(sql);
		const actor = { id: ownerId, createdByUserId: ownerId, actorType: 'user' as const };

		const created = await envelopeApp.create(actor, {
			idempotencyKey: `create-unicode-${tag}`,
			title: `ÜBERPRÜFUNG-SYNC-${tag}`
		});
		expect(created.outcome).toBe('created');
		if (created.outcome !== 'created') throw new Error('Expected created envelope');
		const createdId: string = created.envelope.id;

		const byCreatedTitle = await dashboard.readDashboard(
			CALLER,
			query({ query: `überprüfung-sync-${tag}` })
		);
		expect(byCreatedTitle.items.map((item) => item.envelope.id)).toEqual([createdId]);

		await sql`UPDATE envelope
			SET repository_generation = 1,
				repository_head = ${COMMIT_SHA},
				repository_archive_key = 'archives/a.git.gz',
				repository_archive_sha256 = ${'a'.repeat(64)}
			WHERE id = ${createdId}`;

		const readyResult = await readyApp.ready(actor, createdId, {
			idempotencyKey: `ready-unicode-${tag}`,
			expectedGeneration: 1,
			recipients: [
				{
					email: `elodie-sync-${tag}@example.com`,
					name: `ÉLODIE-SYNC-${tag}`,
					role: 'signer',
					locale: 'en',
					routingOrder: 1
				}
			]
		});
		expect(readyResult.outcome).toBe('published');

		const byReadyRecipient = await dashboard.readDashboard(
			CALLER,
			query({ query: `élodie-sync-${tag}` })
		);
		expect(byReadyRecipient.items.map((item) => item.envelope.id)).toEqual([createdId]);

		const seeded = await seedValues();
		await sql`INSERT INTO envelope (id, created_by_user_id, title, title_search, status,
			repository_generation, repository_head, repository_archive_key, repository_archive_sha256,
			sent_commit_sha, created_at, updated_at)
			VALUES (${SIGNER_CHANGE_ENVELOPE_ID}, ${ownerId}, ${`Handover-${tag}`}, ${normalizeSearchText(`Handover-${tag}`)},
				'sent', 1, ${COMMIT_SHA}, 'archive', ${'e'.repeat(64)}, ${COMMIT_SHA},
				${SENT_AT}::timestamptz, ${SENT_AT}::timestamptz)`;
		await sql`INSERT INTO recipient (id, envelope_id, role, routing_order, name, name_search, email,
			locale, status, capability_hash, capability_expires_at, created_at, updated_at,
			signer_change_allowed)
			VALUES (${SIGNER_CHANGE_RECIPIENT_ID}, ${SIGNER_CHANGE_ENVELOPE_ID}, 'signer', 1,
				${`ÉLODIE-OLD-${tag}`}, ${normalizeSearchText(`ÉLODIE-OLD-${tag}`)},
				${`elodie-old-${tag}@example.test`}, 'ja', 'pending', ${seeded.tokenHash},
				${seeded.options.expiresAt}::timestamptz, ${SENT_AT}::timestamptz, ${SENT_AT}::timestamptz, true)`;
		await sql`INSERT INTO delivery_outbox (id, envelope_id, recipient_id, kind, status,
			capability_hash, reserved_capability_expires_at, sealed_capability, sealing_key_id,
			sealed_capability_sha256, available_at, attempts, created_at, updated_at, retryable)
			VALUES (${OUTBOX_ID}, ${SIGNER_CHANGE_ENVELOPE_ID}, ${SIGNER_CHANGE_RECIPIENT_ID},
				'recipient_invitation', 'delivered', ${seeded.tokenHash},
				${seeded.options.expiresAt}::timestamptz, NULL, 'key-1', ${'c'.repeat(64)},
				${SENT_AT}::timestamptz, 0, ${SENT_AT}::timestamptz, ${SENT_AT}::timestamptz, false)`;
		await sql`INSERT INTO audit_event (id, envelope_id, sequence, event_type, actor_type, actor_id,
			payload_json, previous_hash, event_hash, occurred_at)
			VALUES (${AUDIT_ID}, ${SIGNER_CHANGE_ENVELOPE_ID}, 1, 'envelope.sent', 'user', ${ownerId},
				'{}', ${'0'.repeat(64)}, ${AUDIT_HASH}, ${SENT_AT}::timestamptz)`;

		const { application: signerChangeApp } = signerChangeApplication(
			new PostgresRecipientSignerChangeStore(sql)
		);
		const changed = await signerChangeApp.change(
			changeInput(seeded.token, {
				name: `ÜBERPRÜFER-NEW-${tag}`,
				email: `muller-${tag}@example.test`
			})
		);
		expect(changed).toEqual({
			outcome: 'published',
			result: {
				envelopeId: SIGNER_CHANGE_ENVELOPE_ID,
				recipientId: SIGNER_CHANGE_RECIPIENT_ID,
				changedAt: SIGNER_CHANGE_NOW.toISOString()
			}
		});

		const byNewSigner = await dashboard.readDashboard(
			CALLER,
			query({ query: `überprüfer-new-${tag}` })
		);
		expect(byNewSigner.items.map((item) => item.envelope.id)).toEqual([SIGNER_CHANGE_ENVELOPE_ID]);
		const byOldSigner = await dashboard.readDashboard(
			CALLER,
			query({ query: `élodie-old-${tag}` })
		);
		expect(byOldSigner.items).toHaveLength(0);
	});
});
