import { describe, expect, it, vi } from 'vitest';
import type { RecipientSignerChangeInput } from '$lib/application/signing/recipient-signer-change';
import type { PublishSignerChangeResult } from '$lib/ports/recipient-signer-change-store';
import { createRecipientRequestEvent } from './recipient-request-event-test-support';
import { createRecipientSignerChangeHandler } from './recipient-signer-change';

const envelopeId: string = '01910000-0000-7000-8000-000000000001';
const recipientId: string = '01910000-0000-7000-8000-000000000002';
const token: string = `skr1_${'A'.repeat(43)}`;
const defaultBody = { envelopeId, recipientId, name: 'President', email: 'p@example.test' };
const published: PublishSignerChangeResult = {
	outcome: 'published',
	result: { envelopeId, recipientId, changedAt: '2026-11-02T00:00:00.000Z' }
};

function setup(result: PublishSignerChangeResult = published, mode?: 'bearer') {
	const change = vi.fn<(input: RecipientSignerChangeInput) => Promise<PublishSignerChangeResult>>(
		async () => result
	);
	const handler = createRecipientSignerChangeHandler(
		() => ({ change }),
		async () => token,
		mode
	);
	return { change, handler };
}

function event(overrides: Partial<Parameters<typeof createRecipientRequestEvent>[0]> = {}) {
	const created = createRecipientRequestEvent({
		pathname: '/api/v1/signing/signer-change',
		defaultBody,
		idempotencyKey: 'change-1',
		...overrides
	});
	const set = vi.fn();
	created.cookies.set = set;
	return { ...created, set };
}

describe('signer change handler', () => {
	it.each(['published', 'replayed'] as const)(
		'answers %s without touching a cookie',
		async (outcome) => {
			const { change, handler } = setup({ ...published, outcome } as PublishSignerChangeResult);
			const request = event();
			const response: Response = await handler(request.event as never);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				signerChanged: { envelopeId, recipientId, changedAt: '2026-11-02T00:00:00.000Z' }
			});
			expect(response.headers.get('cache-control')).toBe('no-store');
			expect(response.headers.get('idempotency-replayed')).toBe(
				outcome === 'replayed' ? 'true' : null
			);
			expect(change).toHaveBeenCalledWith({
				token,
				expectedEnvelopeId: envelopeId,
				expectedRecipientId: recipientId,
				idempotencyKey: 'change-1',
				name: 'President',
				email: 'p@example.test'
			});
			expect(request.set).not.toHaveBeenCalled();
			expect(request.deleted).not.toHaveBeenCalled();
		}
	);

	it.each<[PublishSignerChangeResult['outcome'], number, string, boolean]>([
		['not_found', 404, 'recipient-access-not-found', false],
		['context_mismatch', 404, 'recipient-access-not-found', false],
		['invalid_identity', 400, 'invalid-recipient-signer-change-command', false],
		['not_allowed', 409, 'signer-change-not-allowed', false],
		['already_opened', 409, 'signer-change-already-opened', false],
		['limit_reached', 409, 'signer-change-limit-reached', false],
		['recipient_conflict', 409, 'signer-change-recipient-conflict', false],
		['delivery_in_flight', 409, 'signer-change-delivery-in-flight', true],
		['idempotency_conflict', 409, 'signer-change-idempotency-conflict', false],
		['audit_conflict', 409, 'audit-head-conflict', true],
		['integrity_error', 503, 'signer-change-integrity-error', false]
	])('maps %s to %i', async (outcome, status, type, retryable) => {
		const request = event();
		const response: Response = await setup({ outcome } as PublishSignerChangeResult).handler(
			request.event as never
		);
		expect(response.status).toBe(status);
		expect(((await response.json()) as { type: string }).type).toBe(`urn:signkit:problem:${type}`);
		expect(response.headers.has('retry-after')).toBe(retryable);
		expect(request.deleted).not.toHaveBeenCalled();
	});

	it.each<[string, unknown]>([
		['an invalid address', { ...defaultBody, email: 'not-an-address' }],
		['an empty name', { ...defaultBody, name: '  ' }],
		['a name with a line break', { ...defaultBody, name: 'A\r\nBcc: x@example.test' }],
		['a long name', { ...defaultBody, name: 'a'.repeat(201) }],
		['an unknown key', { ...defaultBody, role: 'approver' }],
		['no recipient', { envelopeId, name: 'A', email: 'a@example.test' }]
	])('refuses %s', async (_name, body) => {
		const { change, handler } = setup();
		const response: Response = await handler(event({ body }).event as never);
		expect(response.status).toBe(400);
		expect(change).not.toHaveBeenCalled();
	});

	it('requires this origin, an Idempotency-Key, and a session', async () => {
		const { change, handler } = setup();
		const call = async (overrides: Parameters<typeof event>[0]): Promise<number> =>
			(await handler(event(overrides).event as never)).status;
		expect(await call({ origin: 'https://evil.example' })).toBe(403);
		expect(await call({ origin: null })).toBe(403);
		expect(await call({ idempotencyKey: undefined })).toBe(400);
		const noSession = event();
		noSession.cookies.get = vi.fn(() => undefined) as never;
		expect((await handler(noSession.event as never)).status).toBe(404);
		expect(change).not.toHaveBeenCalled();
	});

	it('accepts only an explicit capability on the browserless endpoint', async () => {
		const { change, handler } = setup(published, 'bearer');
		const ok: Response = await handler(
			event({ origin: null, authorization: `Bearer ${token}` }).event as never
		);
		expect(ok.status).toBe(200);
		expect(change).toHaveBeenCalledOnce();
		const refused: Response = await handler(event({ origin: null }).event as never);
		expect(refused.status).toBe(404);
	});

	it('answers 503, and logs no name or address, when the command fails', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const handler = createRecipientSignerChangeHandler(
			() => ({
				change: async () => {
					throw new Error('failed for p@example.test');
				}
			}),
			async () => token
		);
		expect((await handler(event().event as never)).status).toBe(503);
		expect(JSON.stringify(log.mock.calls)).not.toContain('example.test');
		log.mockRestore();
		const missing = createRecipientSignerChangeHandler(
			() => null,
			async () => token
		);
		expect((await missing(event().event as never)).status).toBe(503);
	});
});
