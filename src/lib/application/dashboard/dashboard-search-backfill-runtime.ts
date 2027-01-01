import { env } from '$env/dynamic/private';
import { backfillD1DashboardSearchKeys } from '$lib/adapters/db/d1-dashboard-search-backfill';
import type {
	DashboardSearchBackfillOptions,
	DashboardSearchBackfillResult
} from '$lib/adapters/db/dashboard-search-backfill-model';

export interface DashboardSearchBackfillRuntimeContext {
	platform?: Readonly<App.Platform>;
}

export interface DashboardSearchBackfillService {
	backfill(options?: DashboardSearchBackfillOptions): Promise<DashboardSearchBackfillResult>;
}

/**
 * Resolves the dashboard search-key backfill runner for the active deployment
 * target: D1 on Cloudflare, otherwise PostgreSQL from DATABASE_URL behind a
 * dynamic import so the Node driver never enters the Worker bundle.
 */
export async function resolveDashboardSearchBackfillService(
	context: DashboardSearchBackfillRuntimeContext
): Promise<DashboardSearchBackfillService | null> {
	if (context.platform?.env !== undefined) {
		const database: D1Database | undefined = context.platform.env.DB;
		return database === undefined
			? null
			: {
					backfill: (options) => backfillD1DashboardSearchKeys(database, options)
				};
	}

	const databaseUrl: string | undefined = env.DATABASE_URL;
	if (databaseUrl === undefined || databaseUrl.trim().length === 0) return null;
	const { resolvePostgresDashboardSearchBackfillService } =
		await import('./dashboard-search-backfill-runtime-postgres');
	return resolvePostgresDashboardSearchBackfillService(databaseUrl);
}
