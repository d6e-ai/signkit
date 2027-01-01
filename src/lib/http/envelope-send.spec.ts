import type { RequestEvent } from '@sveltejs/kit';
import { describe, expect, it, vi } from 'vitest';
import type { InvitationDeliveryService } from '$lib/application/delivery/delivery-service';
import type {
	EnvelopeSendApplicationPort,
	SendEnvelopeResult
} from '$lib/application/envelopes/send';
import { createEnvelopeSendHandler, type EnvelopeSendApplicationResolver } from './envelope-send';
import { createHttpRequestEvent, instanceScopedLocals } from './http-handler-test-support';
import { IMMEDIATE_DELIVERY_DRAIN_BATCH_LIMIT } from './immediate-delivery-drain';

const envelopeId: string = '01900000-0000-7000-8000-000000000001';
const readyAuditEventId: string = '01900000-0000-7000-8000-000000000099';

function locals(state: App.Locals['identityState'] = 'active'): App.Locals {
	return instanceScopedLocals(state);
}
function event(input: {
	body?: string;
	headers?: HeadersInit;
	locals?: App.Locals;
	platform?: Readonly<App.Platform>;
}): RequestEvent {
	const requestEvent = createHttpRequestEvent({
		pathname: `/api/v1/envelopes/${envelopeId}/send`,
		method: 'POST',
		body: input.body,
		headers: input.headers,
		locals: input.locals ?? locals(),
		params: { envelopeId },
		jsonBodyContentType: true
	});
	if (input.platform !== undefined) {
		(requestEvent as { platform?: Readonly<App.Platform> }).platform = input.platform;
	}
	return requestEvent;
}
function body(): string {
	return JSON.stringify({ expectedGeneration: 2, expectedReadyAuditEventId: readyAuditEventId });
}
function application(result?: SendEnvelopeResult): EnvelopeSendApplicationPort {
	return {
		send: vi.fn(
			async (): Promise<SendEnvelopeResult> =>
				result ?? {
					outcome: 'published',
					result: {
						envelopeId,
						status: 'sent',
						generation: 2,
						commitSha: 'commit-2',
						readyAuditEventId,
						queuedDeliveryCount: 1,
						reservedCapabilityCount: 2,
						initialCapabilityExpiresAt: '2026-09-25T00:00:00.000Z',
						updatedAt: '2026-09-11T00:00:00.000Z',
						auditEventId: 'audit-3'
					}
				}
		)
	};
}

describe('envelope send HTTP handler', () => {
	it('authorizes before parsing or resolving dependencies', async () => {
		const resolver: EnvelopeSendApplicationResolver = vi.fn(() => null);
		const response: Response = await createEnvelopeSendHandler(resolver)(
			event({ locals: locals('anonymous'), body: '{', headers: { 'idempotency-key': 'send-1' } })
		);
		expect(response.status).toBe(401);
		expect(resolver).not.toHaveBeenCalled();
	});
	it('passes only authenticated scope and returns a secret-free 202 receipt', async () => {
		const app: EnvelopeSendApplicationPort = application();
		const response: Response = await createEnvelopeSendHandler(() => app)(
			event({ body: body(), headers: { 'idempotency-key': 'send-1' } })
		);
		expect(response.status).toBe(202);
		expect(app.send).toHaveBeenCalledWith(
			{ id: 'user-1', createdByUserId: 'user-1', actorType: 'user' },
			envelopeId,
			{
				idempotencyKey: 'send-1',
				expectedGeneration: 2,
				expectedReadyAuditEventId: readyAuditEventId
			}
		);
		const text: string = await response.text();
		expect(JSON.parse(text)).toMatchObject({
			sent: { envelopeId, status: 'sent', queuedDeliveryCount: 1 }
		});
		expect(text).not.toMatch(/capabilityHash|sealedCapability|skr1_|deliveryId/);
	});
	it.each([
		['idempotency_conflict', 409, 'urn:signkit:problem:send-idempotency-conflict'],
		['not_found', 404, 'urn:signkit:problem:envelope-not-found'],
		['not_ready', 409, 'urn:signkit:problem:envelope-not-ready'],
		['generation_conflict', 409, 'urn:signkit:problem:draft-generation-conflict'],
		['audit_conflict', 409, 'urn:signkit:problem:audit-head-conflict'],
		['integrity_error', 503, 'urn:signkit:problem:send-integrity-error'],
		['send_budget_exceeded', 400, 'urn:signkit:problem:send-completion-budget-exceeded']
	] as const)('maps %s to a problem', async (outcome, status, type) => {
		const response: Response = await createEnvelopeSendHandler(() => application({ outcome }))(
			event({ body: body(), headers: { 'idempotency-key': 'send-1' } })
		);
		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({ type, status });
	});
	it('marks idempotent replay', async () => {
		const published = application();
		const result: SendEnvelopeResult = await published.send(
			{ id: 'x', createdByUserId: 'x' },
			envelopeId,
			{ idempotencyKey: 'x', expectedGeneration: 2, expectedReadyAuditEventId: readyAuditEventId }
		);
		if (result.outcome !== 'published') throw new Error('fixture failed');
		const response: Response = await createEnvelopeSendHandler(() =>
			application({ outcome: 'replayed', result: result.result })
		)(event({ body: body(), headers: { 'idempotency-key': 'send-1' } }));
		expect(response.headers.get('idempotency-replayed')).toBe('true');
	});

	it('triggers an immediate bounded delivery drain via waitUntil on published send', async () => {
		const deliverPendingInvitations = vi.fn(async () => ({
			claimed: 1,
			delivered: 1,
			retryableFailed: 0,
			permanentlyFailed: 0,
			integrityFailed: 0,
			stale: 0,
			outcomes: []
		}));
		const resolveDelivery = vi.fn(
			async () => ({ deliverPendingInvitations }) as unknown as InvitationDeliveryService
		);
		const waitUntil = vi.fn();
		const platform = { context: { waitUntil } } as unknown as App.Platform;

		const response: Response = await createEnvelopeSendHandler(
			() => application(),
			resolveDelivery
		)(event({ body: body(), headers: { 'idempotency-key': 'send-1' }, platform }));

		expect(response.status).toBe(202);
		expect(waitUntil).toHaveBeenCalledTimes(1);
		await waitUntil.mock.calls[0][0];
		expect(resolveDelivery).toHaveBeenCalledWith({ platform });
		expect(deliverPendingInvitations).toHaveBeenCalledWith(IMMEDIATE_DELIVERY_DRAIN_BATCH_LIMIT);
	});

	it('does not trigger immediate delivery drain on replay, error, or zero queued deliveries', async () => {
		const published = application();
		const result: SendEnvelopeResult = await published.send(
			{ id: 'x', createdByUserId: 'x' },
			envelopeId,
			{ idempotencyKey: 'x', expectedGeneration: 2, expectedReadyAuditEventId: readyAuditEventId }
		);
		if (result.outcome !== 'published') throw new Error('fixture failed');

		for (const outcome of [
			{ outcome: 'replayed', result: result.result } as SendEnvelopeResult,
			{ outcome: 'not_ready' } as SendEnvelopeResult,
			{
				outcome: 'published',
				result: { ...result.result, queuedDeliveryCount: 0 }
			} as SendEnvelopeResult
		]) {
			const resolveDelivery = vi.fn(async () => null);
			const waitUntil = vi.fn();
			const platform = { context: { waitUntil } } as unknown as App.Platform;

			await createEnvelopeSendHandler(
				() => application(outcome),
				resolveDelivery
			)(event({ body: body(), headers: { 'idempotency-key': 'send-1' }, platform }));

			expect(waitUntil).not.toHaveBeenCalled();
			expect(resolveDelivery).not.toHaveBeenCalled();
		}
	});

	it('swallows immediate delivery drain failures without affecting the 202 response', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const waitUntil = vi.fn();
		const platform = { context: { waitUntil } } as unknown as App.Platform;
		const resolveDelivery = vi.fn(
			async () =>
				({
					deliverPendingInvitations: async () => {
						throw new Error('smtp auth secret=abc');
					}
				}) as unknown as InvitationDeliveryService
		);

		try {
			const response: Response = await createEnvelopeSendHandler(
				() => application(),
				resolveDelivery
			)(event({ body: body(), headers: { 'idempotency-key': 'send-1' }, platform }));

			expect(response.status).toBe(202);
			expect(waitUntil).toHaveBeenCalledTimes(1);
			await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
			expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('secret=abc');
		} finally {
			errorSpy.mockRestore();
		}
	});
});
