import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InvitationDeliveryService } from '$lib/application/delivery/delivery-service';
import { InstanceInvitationDeliveryService } from '$lib/application/instance-invitations/instance-invitation-delivery-service';
import type { InstanceInvitationDeliveryStore } from '$lib/ports/instance-invitation-delivery-store';
import type { InstanceInvitationDeliveryPayloadSealer } from '$lib/security/instance-invitation-delivery-payload';
import {
	IMMEDIATE_DELIVERY_DRAIN_BATCH_LIMIT,
	scheduleBestEffortBackgroundTask,
	scheduleImmediateInstanceInvitationDeliveryDrain,
	scheduleImmediateInvitationDeliveryDrain
} from './immediate-delivery-drain';

afterEach((): void => {
	vi.restoreAllMocks();
});

describe('scheduleBestEffortBackgroundTask', () => {
	it('registers the task with platform.context.waitUntil using the context receiver on Workers', async () => {
		const promises: Promise<unknown>[] = [];
		const context = {
			marker: 'workers-ctx',
			waitUntil(this: { marker: string }, promise: Promise<unknown>): void {
				expect(this.marker).toBe('workers-ctx');
				promises.push(promise);
			}
		};
		let ran: boolean = false;
		scheduleBestEffortBackgroundTask({ context } as unknown as App.Platform, async () => {
			ran = true;
		});
		expect(promises).toHaveLength(1);
		await expect(promises[0]).resolves.toBeUndefined();
		expect(ran).toBe(true);
	});

	it('runs detached without blocking on non-Workers runtimes and swallows rejections', async () => {
		let release!: () => void;
		const blocker: Promise<void> = new Promise((resolve) => {
			release = resolve;
		});
		let completed: boolean = false;
		scheduleBestEffortBackgroundTask(undefined, async () => {
			await blocker;
			completed = true;
			throw new Error('detached failure');
		});
		expect(completed).toBe(false);
		release();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(completed).toBe(true);
	});

	it('catches synchronous throws from the task factory', async () => {
		const waitUntil = vi.fn();
		scheduleBestEffortBackgroundTask({ context: { waitUntil } } as unknown as App.Platform, () => {
			throw new Error('sync boom');
		});
		expect(waitUntil).toHaveBeenCalledTimes(1);
		await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
	});
});

describe('scheduleImmediateInvitationDeliveryDrain', () => {
	it('drains a bounded batch via waitUntil on Workers', async () => {
		const deliverPendingInvitations = vi.fn(async () => ({
			claimed: 1,
			delivered: 1,
			retryableFailed: 0,
			permanentlyFailed: 0,
			integrityFailed: 0,
			stale: 0,
			outcomes: []
		}));
		const waitUntil = vi.fn();
		const platform = { context: { waitUntil } } as unknown as App.Platform;

		scheduleImmediateInvitationDeliveryDrain(
			platform,
			async () => ({ deliverPendingInvitations }) as unknown as InvitationDeliveryService
		);

		expect(waitUntil).toHaveBeenCalledTimes(1);
		await waitUntil.mock.calls[0][0];
		expect(deliverPendingInvitations).toHaveBeenCalledWith(IMMEDIATE_DELIVERY_DRAIN_BATCH_LIMIT);
	});

	it('no-ops silently when delivery is not configured', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const waitUntil = vi.fn();
		scheduleImmediateInvitationDeliveryDrain(
			{ context: { waitUntil } } as unknown as App.Platform,
			async () => null
		);
		await waitUntil.mock.calls[0][0];
		expect(errorSpy).not.toHaveBeenCalled();
	});

	it('swallows resolver and drain errors and logs only the safe error name', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const waitUntil = vi.fn();
		const platform = { context: { waitUntil } } as unknown as App.Platform;

		scheduleImmediateInvitationDeliveryDrain(platform, async () => {
			throw new TypeError('secret=d6es_top_secret recipient@example.com');
		});
		scheduleImmediateInvitationDeliveryDrain(
			platform,
			async () =>
				({
					deliverPendingInvitations: async () => {
						throw new RangeError('provider body token=skr1_secret');
					}
				}) as unknown as InvitationDeliveryService
		);

		expect(waitUntil).toHaveBeenCalledTimes(2);
		await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

		const logged: string = JSON.stringify(errorSpy.mock.calls);
		expect(logged).toContain('immediate_delivery_drain_resolution_failed');
		expect(logged).toContain('immediate_delivery_drain_failed');
		expect(logged).toContain('TypeError');
		expect(logged).toContain('RangeError');
		expect(logged).not.toMatch(/d6es_top_secret|recipient@example\.com|skr1_secret|provider body/);
	});

	it('reports a batch with failed deliveries to the maintenance alert without per-item details', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const waitUntil = vi.fn();
		scheduleImmediateInvitationDeliveryDrain(
			{ context: { waitUntil } } as unknown as App.Platform,
			async () =>
				({
					deliverPendingInvitations: async () => ({
						claimed: 3,
						delivered: 1,
						retryableFailed: 1,
						permanentlyFailed: 1,
						integrityFailed: 0,
						stale: 0,
						outcomes: [
							{ deliveryId: 'private-delivery', state: 'failed', code: 'recipient_rejected' }
						]
					})
				}) as unknown as InvitationDeliveryService
		);
		await waitUntil.mock.calls[0][0];

		expect(errorSpy).toHaveBeenCalledOnce();
		expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
			event: 'scheduled_maintenance_batch_failed',
			job: 'immediate delivery drain',
			durationMs: expect.any(Number),
			claimed: 3,
			delivered: 1,
			retryableFailed: 1,
			permanentlyFailed: 1,
			integrityFailed: 0,
			stale: 0
		});
	});

	it('reports a healthy batch without raising the alert', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
		const waitUntil = vi.fn();
		scheduleImmediateInvitationDeliveryDrain(
			{ context: { waitUntil } } as unknown as App.Platform,
			async () =>
				({
					deliverPendingInvitations: async () => ({
						claimed: 1,
						delivered: 1,
						retryableFailed: 0,
						permanentlyFailed: 0,
						integrityFailed: 0,
						stale: 0,
						outcomes: []
					})
				}) as unknown as InvitationDeliveryService
		);
		await waitUntil.mock.calls[0][0];

		expect(errorSpy).not.toHaveBeenCalled();
		expect(logSpy).toHaveBeenCalledOnce();
		expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({
			event: 'scheduled_maintenance_batch_completed',
			job: 'immediate delivery drain',
			delivered: 1
		});
	});
});

describe('scheduleImmediateInstanceInvitationDeliveryDrain', () => {
	it('works on every invitation it claims at once', async () => {
		let claimed: number = 0;
		let started: number = 0;
		let release!: () => void;
		const held: Promise<void> = new Promise((resolve) => {
			release = resolve;
		});
		const store = {
			claimPending: async ({ limit }: { limit: number }) => {
				claimed = limit;
				return Array.from({ length: limit }, (_, index: number) => ({
					deliveryId: `delivery-${index}`
				}));
			},
			readClaimed: async (): Promise<null> => {
				started += 1;
				await held;
				return null;
			}
		} as unknown as InstanceInvitationDeliveryStore;
		const service = new InstanceInvitationDeliveryService(
			store,
			{} as InstanceInvitationDeliveryPayloadSealer,
			async () => 'sent'
		);
		const waitUntil = vi.fn();

		scheduleImmediateInstanceInvitationDeliveryDrain(
			{ context: { waitUntil } } as unknown as App.Platform,
			async () => service
		);
		await vi.waitFor((): void => expect(started).toBeGreaterThan(0));
		expect(started).toBe(claimed);

		release();
		await waitUntil.mock.calls[0][0];
		expect(started).toBe(claimed);
	});

	it('reports a batch with failed invitations to the maintenance alert', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const waitUntil = vi.fn();
		scheduleImmediateInstanceInvitationDeliveryDrain(
			{ context: { waitUntil } } as unknown as App.Platform,
			async () =>
				({
					deliverPending: async () => ({
						claimed: 1,
						delivered: 0,
						retryableFailed: 0,
						permanentlyFailed: 1,
						stale: 0
					})
				}) as unknown as InstanceInvitationDeliveryService
		);
		await waitUntil.mock.calls[0][0];

		expect(errorSpy).toHaveBeenCalledOnce();
		expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
			event: 'scheduled_maintenance_batch_failed',
			job: 'immediate instance invitation delivery drain',
			durationMs: expect.any(Number),
			claimed: 1,
			delivered: 0,
			retryableFailed: 0,
			permanentlyFailed: 1,
			stale: 0
		});
	});

	it('drains a bounded batch via waitUntil and swallows errors without leaking messages', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const deliverPending = vi.fn(async () => {
			throw new Error('secret=d6es_client_secret invitee@example.com');
		});
		const waitUntil = vi.fn();
		const platform = { context: { waitUntil } } as unknown as App.Platform;

		scheduleImmediateInstanceInvitationDeliveryDrain(
			platform,
			async () => ({ deliverPending }) as unknown as InstanceInvitationDeliveryService
		);

		expect(waitUntil).toHaveBeenCalledTimes(1);
		await waitUntil.mock.calls[0][0];
		expect(deliverPending).toHaveBeenCalledWith(IMMEDIATE_DELIVERY_DRAIN_BATCH_LIMIT);

		const logged: string = JSON.stringify(errorSpy.mock.calls);
		expect(logged).toContain('immediate_instance_invitation_drain_failed');
		expect(logged).not.toMatch(/d6es_client_secret|invitee@example\.com/);
	});
});
