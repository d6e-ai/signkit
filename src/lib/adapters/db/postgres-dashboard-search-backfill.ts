import type postgres from 'postgres';
import { normalizeSearchText } from '$lib/domain/search-text';
import {
	boundDashboardSearchBackfillBatchSize,
	type DashboardSearchBackfillOptions,
	type DashboardSearchBackfillResult
} from './dashboard-search-backfill-model';

/**
 * Bounded, idempotent backfill for pre-migration PostgreSQL rows whose
 * `title_search` or `name_search` is still NULL.
 *
 * Locks at most `batchSize` unlocked rows per table with `FOR UPDATE SKIP
 * LOCKED`, updates each table in one batched `UPDATE ... FROM unnest(...)`
 * statement (avoiding N+1 round trips while holding row locks), and then runs
 * a non-locking `EXISTS` probe so concurrently locked `NULL` rows still report
 * `hasMore: true` instead of stopping a backfill loop early.
 */
export async function backfillPostgresDashboardSearchKeys(
	sql: ReturnType<typeof postgres>,
	options?: DashboardSearchBackfillOptions
): Promise<DashboardSearchBackfillResult> {
	const batchSize: number = boundDashboardSearchBackfillBatchSize(options?.batchSize);

	return await sql.begin(async (tx): Promise<DashboardSearchBackfillResult> => {
		const envelopeRows = await tx<{ id: string; title: string }[]>`
			SELECT id, title
			FROM envelope
			WHERE title_search IS NULL
			ORDER BY id ASC
			LIMIT ${batchSize}
			FOR UPDATE SKIP LOCKED
		`;

		let envelopesUpdated: number = 0;
		if (envelopeRows.length > 0) {
			const ids: string[] = envelopeRows.map((row) => row.id);
			const titles: string[] = envelopeRows.map((row) => row.title);
			const searchKeys: string[] = envelopeRows.map((row) => normalizeSearchText(row.title));
			const updated = await tx<{ id: string }[]>`
				UPDATE envelope e
				SET title_search = u.search_key
				FROM unnest(${ids}::text[], ${titles}::text[], ${searchKeys}::text[])
					AS u(id, title, search_key)
				WHERE e.id = u.id
					AND e.title = u.title
					AND e.title_search IS NULL
				RETURNING e.id
			`;
			envelopesUpdated = updated.length;
		}

		const recipientRows = await tx<{ id: string; name: string }[]>`
			SELECT id, name
			FROM recipient
			WHERE name_search IS NULL
			ORDER BY id ASC
			LIMIT ${batchSize}
			FOR UPDATE SKIP LOCKED
		`;

		let recipientsUpdated: number = 0;
		if (recipientRows.length > 0) {
			const ids: string[] = recipientRows.map((row) => row.id);
			const names: string[] = recipientRows.map((row) => row.name);
			const searchKeys: string[] = recipientRows.map((row) => normalizeSearchText(row.name));
			const updated = await tx<{ id: string }[]>`
				UPDATE recipient r
				SET name_search = u.search_key
				FROM unnest(${ids}::text[], ${names}::text[], ${searchKeys}::text[])
					AS u(id, name, search_key)
				WHERE r.id = u.id
					AND r.name = u.name
					AND r.name_search IS NULL
				RETURNING r.id
			`;
			recipientsUpdated = updated.length;
		}

		// Non-locking existence probe under READ COMMITTED sees both remaining
		// unlocked NULL rows and any NULL rows currently locked by concurrent
		// transactions (which SKIP LOCKED skipped above).
		const [remaining] = await tx<{ hasMore: boolean }[]>`
			SELECT (
				EXISTS (SELECT 1 FROM envelope WHERE title_search IS NULL)
				OR EXISTS (SELECT 1 FROM recipient WHERE name_search IS NULL)
			) AS "hasMore"
		`;

		return {
			scanned: envelopeRows.length + recipientRows.length,
			succeeded: envelopesUpdated + recipientsUpdated,
			envelopesUpdated,
			recipientsUpdated,
			hasMore: remaining?.hasMore === true
		};
	});
}
