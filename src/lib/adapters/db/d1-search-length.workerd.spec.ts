import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { ContactApplication } from '$lib/application/contacts/contact-service';
import { normalizeSearchText } from '$lib/domain/search-text';
import { newUuidV7 } from '$lib/ids/uuid-v7';
import { MAX_DASHBOARD_QUERY_LENGTH } from '$lib/ports/dashboard-store';
import { D1ContactStore } from './d1-contact-store';
import { D1DashboardStore } from './d1-dashboard-store';

// D1 rejects a LIKE or GLOB pattern longer than 50 bytes, which `%...%` around
// 17 Japanese characters already exceeds. `node:sqlite` allows 50,000 bytes, so
// only D1's own runtime can show that a long search works.

const OWNER: string = 'search-owner';
const AT: string = '2026-09-11T00:00:00.000Z';
const PHRASE: string = '業務委託基本契約書および秘密保持に関する覚書';
const LONGEST: string = PHRASE.repeat(10).slice(0, MAX_DASHBOARD_QUERY_LENGTH);

let platform: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>>;
let database: D1Database;

beforeAll(async () => {
	platform = await getPlatformProxy<{ DB: D1Database }>({
		configPath: './wrangler.jsonc',
		persist: false,
		remoteBindings: false
	});
	database = platform.env.DB;
	for (const file of readdirSync('migrations/d1')
		.filter((name: string): boolean => /^\d{4}_.+\.sql$/.test(name))
		.sort()) {
		await database.batch(
			unstable_splitSqlQuery(readFileSync(`migrations/d1/${file}`, 'utf8')).map(
				(statement: string): D1PreparedStatement => database.prepare(statement)
			)
		);
	}
	await database
		.prepare(
			`INSERT INTO instance_member (user_id, role, status, created_at, updated_at)
			 VALUES (?, 'owner', 'active', ?, ?)`
		)
		.bind(OWNER, AT, AT)
		.run();
}, 60_000);

afterAll(async () => {
	await platform?.dispose();
});

async function insertEnvelope(
	title: string,
	recipientName: string,
	searchKeys: 'stored' | 'missing'
): Promise<string> {
	const key = (value: string): string | null =>
		searchKeys === 'stored' ? normalizeSearchText(value) : null;
	const envelopeId: string = newUuidV7();
	await database.batch([
		database
			.prepare(
				`INSERT INTO envelope (
					id, created_by_user_id, title, title_search, status, repository_generation,
					repository_head, repository_archive_key, repository_archive_sha256, created_at, updated_at
				) VALUES (?, ?, ?, ?, 'draft', 1, 'sha-1', 'archives/a.git.gz', ?, ?, ?)`
			)
			.bind(envelopeId, OWNER, title, key(title), 'a'.repeat(64), AT, AT),
		database
			.prepare(
				`INSERT INTO recipient (
					id, envelope_id, email, name, name_search, role, locale, routing_order, status,
					created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, 'signer', 'ja', 1, 'pending', ?, ?)`
			)
			.bind(
				newUuidV7(),
				envelopeId,
				`${envelopeId}@example.com`,
				recipientName,
				key(recipientName),
				AT,
				AT
			)
	]);
	return envelopeId;
}

async function searchEnvelopes(text: string): Promise<string[]> {
	const page = await new D1DashboardStore(database).readDashboard(
		{ email: 'caller@example.com' },
		{ view: 'all', query: text, cursor: null, limit: 25 }
	);
	return page.items.map((item): string => item.envelope.id);
}

describe('search text longer than a D1 LIKE pattern', () => {
	it('still hits the D1 limit that the searches avoid', async () => {
		const like = (length: number): Promise<unknown> =>
			database
				.prepare('SELECT ? LIKE ? AS matched')
				.bind(PHRASE, `%${PHRASE.slice(0, length)}%`)
				.first();
		await expect(like(16)).resolves.toEqual({ matched: 1 });
		await expect(like(17)).rejects.toThrow('LIKE or GLOB pattern too complex');
	});

	it.each(['stored', 'missing'] as const)(
		'finds an envelope by title and by recipient name when the search keys are %s',
		async (searchKeys) => {
			const marker: string = searchKeys === 'stored' ? '甲' : '乙';
			const title: string = `${marker}${LONGEST}`.slice(0, MAX_DASHBOARD_QUERY_LENGTH);
			const name: string = `${marker}株式会社${PHRASE}_100%担当`;
			const byTitle: string = await insertEnvelope(title, '山田', searchKeys);
			const byName: string = await insertEnvelope('別の文書', name, searchKeys);

			expect(await searchEnvelopes(title.slice(0, 17))).toEqual([byTitle]);
			expect(await searchEnvelopes(title)).toEqual([byTitle]);
			expect(await searchEnvelopes(`${title.slice(0, 40)}乱`)).toEqual([]);
			expect(await searchEnvelopes(name)).toEqual([byName]);
			expect(await searchEnvelopes(name.replace('_', '＿'))).toEqual([]);
			expect(await searchEnvelopes(name.replace('100%', '1%'))).toEqual([]);
		}
	);

	it('finds an envelope by a long recipient email in another case', async () => {
		const envelopeId: string = await insertEnvelope('宛先の確認', '佐藤', 'stored');
		const email: string = `${envelopeId}@example.com`;
		expect(new TextEncoder().encode(`%${email}%`).length).toBe(50);
		await database
			.prepare('UPDATE recipient SET email = ? WHERE envelope_id = ?')
			.bind(`long.${email}`, envelopeId)
			.run();
		expect(await searchEnvelopes(`LONG.${email.toUpperCase()}`)).toEqual([envelopeId]);
	});

	it('finds contacts by a long name or email, on every page', async () => {
		const application = new ContactApplication(new D1ContactStore(database));
		const ids: string[] = [];
		for (const suffix of ['1', '2']) {
			const created = await application.create(
				{ id: OWNER },
				{
					idempotencyKey: `long-search-${suffix}`,
					name: `${PHRASE}_${suffix}`,
					email: `a-very-long-mailbox-name-for-contracts-${suffix}@legal.example.com`,
					locale: 'ja'
				}
			);
			if (created.outcome !== 'created') throw new Error(created.outcome);
			ids.push(created.contact.id);
		}
		const list = async (query: string, cursor: string | null, limit: number) => {
			const result = await application.list({ id: OWNER }, { cursor, limit, query });
			if (result.outcome !== 'listed') throw new Error(result.outcome);
			return result.page;
		};

		const first = await list(PHRASE, null, 1);
		const second = await list(PHRASE, first.nextCursor, 1);
		expect([...first.items, ...second.items].map((contact): string => contact.id)).toEqual(ids);
		expect(second.nextCursor).toBeNull();
		expect((await list(`${PHRASE}_2`, null, 25)).items.map((contact) => contact.id)).toEqual([
			ids[1]
		]);
		expect((await list(`${PHRASE}%2`, null, 25)).items).toEqual([]);
		expect(
			(await list('Long-Mailbox-Name-For-Contracts-1@LEGAL.example.com', null, 25)).items.map(
				(contact) => contact.id
			)
		).toEqual([ids[0]]);
	});
});
