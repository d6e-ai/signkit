import { normalizeSearchText } from '$lib/domain/search-text';
import {
	boundDashboardSearchBackfillBatchSize,
	type DashboardSearchBackfillOptions,
	type DashboardSearchBackfillResult
} from './dashboard-search-backfill-model';

function d1Changes(result: D1Result): number {
	const value: unknown = (result.meta as { changes?: unknown } | undefined)?.changes;
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Bounded, idempotent backfill for pre-migration D1 rows whose `title_search`
 * or `name_search` is still NULL (for example rows containing non-ASCII text
 * that SQLite's ASCII-only `lower()` cannot fold during SQL migration).
 *
 * Uses set-based `UPDATE ... FROM json_each(?)` so each invocation executes at
 * most 5 D1 statements (well within D1's 50-statement free-plan budget), with
 * compare-and-set on the source text and `IS NULL` so concurrent mutations
 * (such as signer change) are never overwritten with stale search keys.
 */
export async function backfillD1DashboardSearchKeys(
	database: D1Database,
	options?: DashboardSearchBackfillOptions
): Promise<DashboardSearchBackfillResult> {
	const batchSize: number = boundDashboardSearchBackfillBatchSize(options?.batchSize);
	const fetchLimit: number = batchSize + 1;

	const envelopeResult = await database
		.prepare(
			`SELECT id, title
			 FROM envelope
			 WHERE title_search IS NULL
			 ORDER BY id ASC
			 LIMIT ?`
		)
		.bind(fetchLimit)
		.all<{ id: string; title: string }>();
	if (envelopeResult.success !== true || !Array.isArray(envelopeResult.results)) {
		throw new Error('D1 envelope search-key backfill select failed.');
	}
	const envelopeRows = envelopeResult.results;
	const hasMoreEnvelopes: boolean = envelopeRows.length > batchSize;
	const envelopesToUpdate = hasMoreEnvelopes ? envelopeRows.slice(0, batchSize) : envelopeRows;

	const recipientResult = await database
		.prepare(
			`SELECT id, name
			 FROM recipient
			 WHERE name_search IS NULL
			 ORDER BY id ASC
			 LIMIT ?`
		)
		.bind(fetchLimit)
		.all<{ id: string; name: string }>();
	if (recipientResult.success !== true || !Array.isArray(recipientResult.results)) {
		throw new Error('D1 recipient search-key backfill select failed.');
	}
	const recipientRows = recipientResult.results;
	const hasMoreRecipients: boolean = recipientRows.length > batchSize;
	const recipientsToUpdate = hasMoreRecipients ? recipientRows.slice(0, batchSize) : recipientRows;

	let envelopesUpdated: number = 0;
	let recipientsUpdated: number = 0;

	const statements: D1PreparedStatement[] = [];
	const kinds: ('envelope' | 'recipient')[] = [];

	if (envelopesToUpdate.length > 0) {
		const payload: string = JSON.stringify(
			envelopesToUpdate.map((row) => ({
				id: row.id,
				source: row.title,
				searchKey: normalizeSearchText(row.title)
			}))
		);
		statements.push(
			database
				.prepare(
					`UPDATE envelope
					 SET title_search = updates.search_key
					 FROM (
						SELECT
							json_extract(value, '$.id') AS id,
							json_extract(value, '$.source') AS source,
							json_extract(value, '$.searchKey') AS search_key
						FROM json_each(?)
					 ) AS updates
					 WHERE envelope.id = updates.id
						AND envelope.title = updates.source
						AND envelope.title_search IS NULL`
				)
				.bind(payload)
		);
		kinds.push('envelope');
	}

	if (recipientsToUpdate.length > 0) {
		const payload: string = JSON.stringify(
			recipientsToUpdate.map((row) => ({
				id: row.id,
				source: row.name,
				searchKey: normalizeSearchText(row.name)
			}))
		);
		statements.push(
			database
				.prepare(
					`UPDATE recipient
					 SET name_search = updates.search_key
					 FROM (
						SELECT
							json_extract(value, '$.id') AS id,
							json_extract(value, '$.source') AS source,
							json_extract(value, '$.searchKey') AS search_key
						FROM json_each(?)
					 ) AS updates
					 WHERE recipient.id = updates.id
						AND recipient.name = updates.source
						AND recipient.name_search IS NULL`
				)
				.bind(payload)
		);
		kinds.push('recipient');
	}

	if (statements.length > 0) {
		const results: D1Result[] = await database.batch(statements);
		if (results.length !== statements.length) {
			throw new Error('D1 dashboard search-key backfill batch returned unexpected result count.');
		}
		for (let index: number = 0; index < results.length; index += 1) {
			const result: D1Result = results[index];
			if (result.success !== true) {
				throw new Error('D1 dashboard search-key backfill batch failed.');
			}
			const count: number = d1Changes(result);
			if (kinds[index] === 'envelope') envelopesUpdated += count;
			else recipientsUpdated += count;
		}
	}

	return {
		scanned: envelopesToUpdate.length + recipientsToUpdate.length,
		succeeded: envelopesUpdated + recipientsUpdated,
		envelopesUpdated,
		recipientsUpdated,
		hasMore: hasMoreEnvelopes || hasMoreRecipients
	};
}
