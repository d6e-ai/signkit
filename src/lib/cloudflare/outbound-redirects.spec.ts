import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestHarness, unstable_readConfig, type TestHarness } from 'wrangler';

/**
 * Runs the server's outbound requests in workerd, which, unlike Node, rejects
 * `redirect: 'error'` before sending the request. Every request that leaves the
 * Worker goes to this process's `fetch`, stubbed here, so nothing reaches the
 * network.
 */
const STUBS: string = './src/lib/testing/outbound-redirects-worker-stubs.ts';
const NOTE_URL: string =
	'https://auth.example.com/api/v1/console/server-invitations/01900000-0000-7000-8000-000000000001';
const WEBHOOK_URL: string = 'https://hooks.example.com/signkit';
const DOH_URL: string = 'https://cloudflare-dns.com/dns-query';
const REDIRECT_TARGET: string = 'https://elsewhere.example.net/';

let worker: TestHarness;
/** `METHOD URL`, without the query, of every request that left the Worker. */
let sent: string[] = [];
/** The URL that answers with a redirect to `REDIRECT_TARGET`, and its status. */
let redirect: { url: string; status: number } | null = null;

function answer(url: URL): Response {
	const target: string = `${url.origin}${url.pathname}`;
	if (target === redirect?.url) {
		return new Response(null, {
			status: redirect.status,
			headers: { location: REDIRECT_TARGET }
		});
	}
	if (target !== DOH_URL) return new Response('{}');
	const isA: boolean = url.searchParams.get('type') === 'A';
	return Response.json({ Status: 0, Answer: isA ? [{ type: 1, data: '1.1.1.1' }] : [] });
}

beforeAll(async (): Promise<void> => {
	vi.stubGlobal('fetch', async (input: string, init: RequestInit): Promise<Response> => {
		const url: URL = new URL(input);
		sent.push(`${init.method} ${url.origin}${url.pathname}`);
		return answer(url);
	});
	const { compatibility_date, compatibility_flags } = unstable_readConfig({
		config: './wrangler.jsonc'
	});
	worker = createTestHarness({
		workers: [
			{
				config: {
					name: 'outbound-redirects',
					main: './src/lib/testing/outbound-redirects-worker.ts',
					compatibility_date,
					compatibility_flags,
					alias: { '$env/dynamic/private': STUBS, 'node:dns/promises': STUBS },
					vars: {
						D6E_AUTH_BASE_URL: 'https://auth.example.com',
						D6E_AUTH_CLIENT_ID: 'd6e_client',
						D6E_AUTH_CLIENT_SECRET: 'd6es_secret',
						SIGNKIT_CONSOLE_URL: 'https://auth.example.com/signkit/console'
					}
				}
			}
		]
	});
	await worker.listen();
}, 60_000);

beforeEach((): void => {
	sent = [];
	redirect = null;
});

afterAll(async (): Promise<void> => {
	await worker.close();
	vi.unstubAllGlobals();
});

describe.each([
	{
		path: '/note',
		url: NOTE_URL,
		requests: [`PUT ${NOTE_URL}`],
		delivered: 'sent',
		refused: 'failed'
	},
	{
		path: '/forget',
		url: NOTE_URL,
		requests: [`DELETE ${NOTE_URL}`],
		delivered: 'sent',
		refused: 'failed'
	},
	{
		path: '/webhook',
		url: WEBHOOK_URL,
		requests: [`GET ${DOH_URL}`, `GET ${DOH_URL}`, `POST ${WEBHOOK_URL}`],
		delivered: { ok: true, status: 200 },
		refused: { ok: false, retryable: true, status: null, errorCode: 'network_error' }
	},
	{
		path: '/resolve',
		url: DOH_URL,
		requests: [`GET ${DOH_URL}`, `GET ${DOH_URL}`],
		delivered: ['1.1.1.1'],
		refused: 'WebhookTargetRejectedError'
	}
])('$path in workerd', ({ path, url, requests, delivered, refused }) => {
	it('sends the request', async () => {
		expect(await (await worker.fetch(path)).json()).toEqual(delivered);
		expect(sent).toEqual(requests);
	});

	it.each([301, 302, 303, 307, 308])(
		'fails on a %i without contacting the redirect target',
		async (status) => {
			redirect = { url, status };
			expect(await (await worker.fetch(path)).json()).toEqual(refused);
			expect(sent).toEqual(requests);
		}
	);
});
