export const DEFAULT_DASHBOARD_SEARCH_BACKFILL_BATCH_SIZE: number = 100;
export const MAX_DASHBOARD_SEARCH_BACKFILL_BATCH_SIZE: number = 100;

export interface DashboardSearchBackfillOptions {
	batchSize?: number;
}

export interface DashboardSearchBackfillResult {
	/** Total unbackfilled envelope + recipient rows inspected in this batch. */
	scanned: number;
	/** Total envelope + recipient rows updated with normalized search keys. */
	succeeded: number;
	envelopesUpdated: number;
	recipientsUpdated: number;
	hasMore: boolean;
}

export function boundDashboardSearchBackfillBatchSize(batchSize: number | undefined): number {
	const candidate: number = batchSize ?? DEFAULT_DASHBOARD_SEARCH_BACKFILL_BATCH_SIZE;
	if (!Number.isSafeInteger(candidate) || candidate < 1) {
		throw new RangeError('Dashboard search backfill batchSize must be a positive integer.');
	}
	return Math.min(candidate, MAX_DASHBOARD_SEARCH_BACKFILL_BATCH_SIZE);
}
