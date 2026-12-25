import type { InvitationDeliveryServiceResolver } from './delivery-drain';
import type { InstanceInvitationDeliveryServiceResolver } from './instance-invitation-delivery-drain';
import { logMaintenanceOperationError } from '$lib/observability/maintenance-telemetry';

/**
 * Bounded batch size for immediate post-command best-effort drains.
 * Keeps post-request work small while still clearing typical multi-recipient
 * envelopes in a single pass; any remainder is picked up by the scheduled cron.
 */
export const IMMEDIATE_DELIVERY_DRAIN_BATCH_LIMIT: number = 10;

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
		try {
			await service.deliverPendingInvitations(batchLimit);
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
		try {
			await service.deliverPending(batchLimit);
		} catch (error: unknown) {
			logMaintenanceOperationError('immediate_instance_invitation_drain_failed', error);
		}
	});
}
