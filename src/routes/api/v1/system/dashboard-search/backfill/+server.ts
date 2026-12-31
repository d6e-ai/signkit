import { resolveDashboardSearchBackfillService } from '$lib/application/dashboard/dashboard-search-backfill-runtime';
import { createDashboardSearchBackfillHandler } from '$lib/http/dashboard-search-backfill';

export const POST = createDashboardSearchBackfillHandler(resolveDashboardSearchBackfillService);
