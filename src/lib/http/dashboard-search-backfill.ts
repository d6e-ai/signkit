import type { RequestHandler } from '@sveltejs/kit';
import type { DashboardSearchBackfillService } from '$lib/application/dashboard/dashboard-search-backfill-runtime';
import { DEFAULT_DASHBOARD_SEARCH_BACKFILL_BATCH_SIZE } from '$lib/adapters/db/dashboard-search-backfill-model';
import {
	logMaintenanceOperationError,
	observeMaintenanceBatchResult
} from '$lib/observability/maintenance-telemetry';
import { parseBearerSecret, secretsEqual } from '$lib/security/bearer-secret';
import { resolveDeliveryWorkerSecret, type DeliveryWorkerSecretResolver } from './delivery-drain';
import { problemResponse } from './problem';

interface ResolverContext {
	platform?: Readonly<App.Platform>;
}

export type DashboardSearchBackfillServiceResolver = (
	context: ResolverContext
) => DashboardSearchBackfillService | null | Promise<DashboardSearchBackfillService | null>;

export function createDashboardSearchBackfillHandler(
	resolveService: DashboardSearchBackfillServiceResolver,
	resolveSecret: DeliveryWorkerSecretResolver = resolveDeliveryWorkerSecret
): RequestHandler {
	return async ({ platform, request, url }): Promise<Response> => {
		const presentedSecret: string | null = parseBearerSecret(request.headers.get('authorization'));
		if (presentedSecret === null) return unauthorized(url.pathname);

		const expectedSecret: string | null = resolveSecret(platform);
		if (expectedSecret === null) {
			return problemResponse({
				type: 'urn:signkit:problem:delivery-worker-unavailable',
				title: 'Delivery worker unavailable',
				status: 503,
				detail: 'The delivery worker is not configured.',
				instance: url.pathname
			});
		}
		if (!(await secretsEqual(presentedSecret, expectedSecret))) return unauthorized(url.pathname);

		let service: DashboardSearchBackfillService | null;
		try {
			service = await resolveService({ platform });
		} catch (error: unknown) {
			logMaintenanceOperationError('dashboard_search_backfill_resolution_failed', error);
			service = null;
		}
		if (service === null) {
			return problemResponse({
				type: 'urn:signkit:problem:persistence-unavailable',
				title: 'Dashboard persistence unavailable',
				status: 503,
				detail: 'The durable dashboard store is not configured for this deployment.',
				instance: url.pathname
			});
		}

		const startedAt: number = Date.now();
		try {
			const result = await service.backfill({
				batchSize: DEFAULT_DASHBOARD_SEARCH_BACKFILL_BATCH_SIZE
			});
			return Response.json(result, {
				status: 200,
				headers: {
					'cache-control': 'no-store',
					...observeMaintenanceBatchResult(
						'dashboard search backfill',
						result,
						Date.now() - startedAt
					)
				}
			});
		} catch (error: unknown) {
			logMaintenanceOperationError('dashboard_search_backfill_failed', error);
			return problemResponse({
				type: 'urn:signkit:problem:dashboard-search-backfill-failed',
				title: 'Dashboard search backfill failed',
				status: 503,
				detail: 'The dashboard search backfill batch could not be processed.',
				instance: url.pathname
			});
		}
	};
}

function unauthorized(instance: string): Response {
	return problemResponse({
		type: 'urn:signkit:problem:delivery-worker-unauthorized',
		title: 'Unauthorized',
		status: 401,
		detail: 'A valid delivery worker credential is required.',
		instance
	});
}
