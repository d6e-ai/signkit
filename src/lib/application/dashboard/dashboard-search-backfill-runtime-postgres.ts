import { backfillPostgresDashboardSearchKeys } from '$lib/adapters/db/postgres-dashboard-search-backfill';
import { resolvePostgresSql } from '$lib/application/runtime/postgres-sql-runtime';
import type { DashboardSearchBackfillService } from './dashboard-search-backfill-runtime';

export function resolvePostgresDashboardSearchBackfillService(
	databaseUrl: string
): DashboardSearchBackfillService {
	const sql = resolvePostgresSql(databaseUrl);
	return {
		backfill: (options) => backfillPostgresDashboardSearchKeys(sql, options)
	};
}
