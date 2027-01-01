import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, describe } from 'vitest';
import {
	itExpiresLapsedEnvelopes,
	type EnvelopeExpiryDatabase
} from './envelope-expiry-test-support';
import { PostgresEnvelopeExpiryStore } from './postgres-envelope-expiry-store';

const TEST_DATABASE_URL: string | undefined = process.env.POSTGRES_TEST_URL?.trim() || undefined;
const postgresDescribe = TEST_DATABASE_URL === undefined ? describe.skip : describe;
const schemaName: string = `signkit_envelope_expiry_${process.pid}_${randomUUID().replaceAll('-', '')}`;

let sql: ReturnType<typeof postgres>;

async function openDatabase(): Promise<EnvelopeExpiryDatabase> {
	await sql`TRUNCATE envelope CASCADE`;
	return {
		store: new PostgresEnvelopeExpiryStore(sql),
		execute: async (statement: string): Promise<void> => {
			await sql.unsafe(statement);
		},
		query: async (statement: string): Promise<readonly Record<string, unknown>[]> =>
			await sql.unsafe(statement)
	};
}

postgresDescribe('PostgreSQL envelope expiry store integration', () => {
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
			VALUES ('user-1', 'owner', 'active', now(), now())`;
	});

	afterAll(async () => {
		await sql.unsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
		await sql.end();
	});

	itExpiresLapsedEnvelopes(openDatabase);
});
