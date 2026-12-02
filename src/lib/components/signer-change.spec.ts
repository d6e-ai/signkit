import { describe, expect, it, vi } from 'vitest';
import { createSignerChangeClient, isValidSignerChangeDraft } from './signer-change';

const envelopeId: string = '01910000-0000-7000-8000-000000000001';
const recipientId: string = '01910000-0000-7000-8000-000000000002';
const draft = { name: ' President ', email: ' p@example.test ' };

function receipt(): Response {
	return Response.json({
		signerChanged: { envelopeId, recipientId, changedAt: '2026-11-02T00:00:00.000Z' }
	});
}

function problem(status: number, type: string, headers: Record<string, string> = {}): Response {
	return new Response(
		JSON.stringify({ type: `urn:signkit:problem:${type}`, title: 't', status, detail: 'd' }),
		{ status, headers: { 'content-type': 'application/problem+json', ...headers } }
	);
}

function client(...responses: (Response | Error)[]) {
	let key = 0;
	const fetch = vi.fn(async (): Promise<Response> => {
		const next = responses.shift();
		if (next === undefined || next instanceof Error) throw next ?? new Error('no response');
		return next;
	});
	return {
		fetch,
		...createSignerChangeClient({
			envelopeId,
			recipientId,
			fetch: fetch as unknown as typeof globalThis.fetch,
			newIdempotencyKey: () => `key-${(key += 1)}`
		})
	};
}

function sentKeys(fetch: ReturnType<typeof vi.fn>): string[] {
	return (fetch.mock.calls as unknown as [string, { headers: Record<string, string> }][]).map(
		([, init]) => init.headers['idempotency-key']
	);
}

describe('signer change client', () => {
	it('reuses one key while repeating an attempt and mints another after an edit', async () => {
		const { change, fetch } = client(new Error('offline'), receipt(), receipt());
		expect(await change(draft)).toBe('retry');
		expect(await change(draft)).toBe('changed');
		expect(await change({ ...draft, email: 'q@example.test' })).toBe('changed');
		expect(sentKeys(fetch)).toEqual(['key-1', 'key-1', 'key-2']);
	});

	it.each<[Response, string]>([
		[problem(404, 'recipient-access-not-found'), 'link_closed'],
		[problem(409, 'signer-change-recipient-conflict'), 'recipient_conflict'],
		[problem(400, 'invalid-recipient-signer-change-command'), 'invalid'],
		[problem(409, 'signer-change-already-opened'), 'not_available'],
		[problem(409, 'signer-change-not-allowed'), 'not_available'],
		[problem(409, 'audit-head-conflict', { 'retry-after': '1' }), 'retry'],
		[problem(503, 'recipient-signer-change-unavailable'), 'retry'],
		[Response.json({ signerChanged: { envelopeId: 'other', recipientId } }), 'retry'],
		[new Response('not json'), 'retry']
	])('classifies a response', async (response, outcome) => {
		expect(await client(response).change(draft)).toBe(outcome);
	});

	it('validates the trimmed name and address', () => {
		expect(isValidSignerChangeDraft(draft)).toBe(true);
		expect(isValidSignerChangeDraft({ ...draft, name: '  ' })).toBe(false);
		expect(isValidSignerChangeDraft({ ...draft, name: 'A\nB' })).toBe(false);
		expect(isValidSignerChangeDraft({ ...draft, email: 'nope' })).toBe(false);
	});
});
