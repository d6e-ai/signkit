import { DatabaseSync } from 'node:sqlite';
import { describe } from 'vitest';
import { D1DeliveryOutboxStore } from './d1-delivery-outbox-store';
import { D1EnvelopeVoidStore } from './d1-envelope-void-store';
import { D1RecipientAccessStore } from './d1-recipient-access-store';
import { D1RecipientApproveStore } from './d1-recipient-approve-store';
import { D1RecipientCapabilityReissueStore } from './d1-recipient-capability-reissue-store';
import { D1RecipientDeclineStore } from './d1-recipient-decline-store';
import { D1RecipientSignerChangeStore } from './d1-recipient-signer-change-store';
import { D1RecipientViewStore } from './d1-recipient-view-store';
import { applyD1Migrations, sqliteD1Database } from './sqlite-d1-test-support';
import {
	itDeliversReissuedLinksToOpenedRecipients,
	type ViewedReissueDatabase
} from './viewed-reissue-delivery-test-support';

async function openDatabase(): Promise<ViewedReissueDatabase> {
	const sqlite = new DatabaseSync(':memory:');
	applyD1Migrations(sqlite);
	// The suite seeds an envelope that is already sent, which this trigger would refuse to publish.
	sqlite.exec('DROP TRIGGER draft_revision_command_publish');
	sqlite.exec(`INSERT INTO instance_member (user_id, role, status, created_at, updated_at)
		VALUES ('user-1', 'owner', 'active', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`);
	const database: D1Database = sqliteD1Database(sqlite);
	return {
		stores: {
			access: new D1RecipientAccessStore(database),
			approve: new D1RecipientApproveStore(database),
			decline: new D1RecipientDeclineStore(database),
			outbox: new D1DeliveryOutboxStore(database),
			reissue: new D1RecipientCapabilityReissueStore(database),
			signerChange: new D1RecipientSignerChangeStore(database),
			view: new D1RecipientViewStore(database),
			void: new D1EnvelopeVoidStore(database)
		},
		execute: async (statement: string): Promise<void> => sqlite.exec(statement),
		query: async (statement: string): Promise<readonly Record<string, unknown>[]> =>
			sqlite.prepare(statement).all()
	};
}

describe('D1 delivery of links reissued to recipients who opened the request', () => {
	itDeliversReissuedLinksToOpenedRecipients(openDatabase);
});
