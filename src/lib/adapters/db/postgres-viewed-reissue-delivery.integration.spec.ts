import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, describe } from 'vitest';
import { PostgresDeliveryOutboxStore } from './postgres-delivery-outbox-store';
import { PostgresEnvelopeVoidStore } from './postgres-envelope-void-store';
import { PostgresRecipientAccessStore } from './postgres-recipient-access-store';
import { PostgresRecipientApproveStore } from './postgres-recipient-approve-store';
import { PostgresRecipientCapabilityReissueStore } from './postgres-recipient-capability-reissue-store';
import { PostgresRecipientDeclineStore } from './postgres-recipient-decline-store';
import { PostgresRecipientSignerChangeStore } from './postgres-recipient-signer-change-store';
import { PostgresRecipientViewStore } from './postgres-recipient-view-store';
import {
	itDeliversReissuedLinksToOpenedRecipients,
	type ViewedReissueDatabase
} from './viewed-reissue-delivery-test-support';

const TEST_DATABASE_URL: string | undefined = process.env.POSTGRES_TEST_URL?.trim() || undefined;
const postgresDescribe = TEST_DATABASE_URL === undefined ? describe.skip : describe;
const schemaName: string = `signkit_viewed_reissue_${process.pid}_${randomUUID().replaceAll('-', '')}`;

let sql: ReturnType<typeof postgres>;

async function openDatabase(): Promise<ViewedReissueDatabase> {
	await sql`TRUNCATE envelope CASCADE`;
	return {
		stores: {
			access: new PostgresRecipientAccessStore(sql),
			approve: new PostgresRecipientApproveStore(sql),
			decline: new PostgresRecipientDeclineStore(sql),
			outbox: new PostgresDeliveryOutboxStore(sql),
			reissue: new PostgresRecipientCapabilityReissueStore(sql),
			signerChange: new PostgresRecipientSignerChangeStore(sql),
			view: new PostgresRecipientViewStore(sql),
			void: new PostgresEnvelopeVoidStore(sql)
		},
		execute: async (statement: string): Promise<void> => {
			await sql.unsafe(statement);
		},
		query: async (statement: string): Promise<readonly Record<string, unknown>[]> =>
			await sql.unsafe(statement)
	};
}

postgresDescribe(
	'PostgreSQL delivery of links reissued to recipients who opened the request',
	() => {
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

		itDeliversReissuedLinksToOpenedRecipients(openDatabase);
	}
);
