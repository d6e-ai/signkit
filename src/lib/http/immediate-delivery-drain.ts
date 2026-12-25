import type { InvitationDeliveryServiceResolver } from './delivery-drain';
import type { InstanceInvitationDeliveryServiceResolver } from './instance-invitation-delivery-drain';
import {
	logMaintenanceOperationError,
	observeMaintenanceBatchResult
} from '$lib/observability/maintenance-telemetry';

/**
 * Rows one immediate post-command drain may claim. Workers cancel `waitUntil`
 * work 30 seconds after the response, and one slow provider can use most of
 * that (an SMTP connection alone may take 20), so there is time for a single
 * round of concurrent sends. This must not exceed the concurrency of the
 * delivery services: a row claimed for a second round could be cut off mid-send
 * and, once its lease expired, be sent twice. Rows left unclaimed stay due for
 * the scheduled cron.
 */
export const IMMEDIATE_DELIVERY_DRAIN_BATCH_LIMIT: number = 5;

/**
 * Runs a best-effort background task without failing or delaying the HTTP
 * response. On Cloudflare Workers the promise is registered with
 * `platform.context.waitUntil`; on Node/Docker it runs detached in-process.
 * Every error is caught so neither `waitUntil` nor the Node runtime ever sees
 * an unhandled rejection.
 */
export function scheduleBestEffortBackgroundTask(
	platform: Readonly<App.Platform> | undefined,
	task: () => Promise<unknown>
): void {
	const settled: Promise<void> = Promise.resolve()
		.then(task)
		.then(
			(): void => undefined,
			(): void => undefined
		);
	const waitUntil = platform?.context?.waitUntil;
	if (waitUntil !== undefined) {
		waitUntil.call(platform?.context, settled);
	}
}

export function scheduleImmediateInvitationDeliveryDrain(
	platform: Readonly<App.Platform> | undefined,
	resolveService: InvitationDeliveryServiceResolver,
	batchLimit: number = IMMEDIATE_DELIVERY_DRAIN_BATCH_LIMIT
): void {
	scheduleBestEffortBackgroundTask(platform, async (): Promise<void> => {
		let service;
		try {
			service = await resolveService({ platform });
		} catch (error: unknown) {
			logMaintenanceOperationError('immediate_delivery_drain_resolution_failed', error);
			return;
		}
		if (service === null) return;
		const startedAt: number = Date.now();
		try {
			const result = await service.deliverPendingInvitations(batchLimit);
			observeMaintenanceBatchResult('immediate delivery drain', result, Date.now() - startedAt);
		} catch (error: unknown) {
			logMaintenanceOperationError('immediate_delivery_drain_failed', error);
		}
	});
}

export function scheduleImmediateInstanceInvitationDeliveryDrain(
	platform: Readonly<App.Platform> | undefined,
	resolveService: InstanceInvitationDeliveryServiceResolver,
	batchLimit: number = IMMEDIATE_DELIVERY_DRAIN_BATCH_LIMIT
): void {
	scheduleBestEffortBackgroundTask(platform, async (): Promise<void> => {
		let service;
		try {
			service = await resolveService({ platform });
		} catch (error: unknown) {
			logMaintenanceOperationError('immediate_instance_invitation_drain_resolution_failed', error);
			return;
		}
		if (service === null) return;
		const startedAt: number = Date.now();
		try {
			const result = await service.deliverPending(batchLimit);
			observeMaintenanceBatchResult(
				'immediate instance invitation delivery drain',
				result,
				Date.now() - startedAt
			);
		} catch (error: unknown) {
			logMaintenanceOperationError('immediate_instance_invitation_drain_failed', error);
		}
	});
}
