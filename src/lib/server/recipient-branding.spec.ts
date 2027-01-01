import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

const privateEnv = vi.hoisted<Record<string, string | undefined>>(() => ({}));
vi.mock('$env/dynamic/private', () => ({ env: privateEnv }));

import {
	BRANDING_ERROR_RETRY_DELAY_MS,
	BRANDING_FRESH_TTL_MS,
	BRANDING_PATH,
	BRANDING_STALE_TTL_MS,
	MAX_BRANDING_LOGO_BYTES,
	MAX_BRANDING_RESPONSE_BYTES,
	resetRecipientBrandingCacheForTests,
	resolveRecipientBranding,
	resolveRecipientBrandingForPage,
	resolveRecipientBrandingLogo
} from './recipient-branding';
import {
	never,
	settleAfterDeadlines,
	until,
	useDeadlineClock
} from './edge-cache-deadline-test-support';

function configure(overrides: Record<string, string | undefined> = {}): void {
	Object.assign(privateEnv, {
		D6E_AUTH_BASE_URL: 'https://auth.example.com',
		D6E_AUTH_CLIENT_ID: 'd6e_client',
		D6E_AUTH_CLIENT_SECRET: 'd6es_secret',
		SIGNKIT_CONSOLE_URL: 'https://auth.example.com/signkit/console',
		...overrides
	});
}

function createFakeEdgeCache(): {
	cache: Cache;
	store: Map<string, Response>;
	matchMock: ReturnType<typeof vi.fn>;
	putMock: ReturnType<typeof vi.fn>;
	deleteMock: ReturnType<typeof vi.fn>;
} {
	const store: Map<string, Response> = new Map();
	const matchMock = vi.fn(async (request: RequestInfo | URL): Promise<Response | undefined> => {
		const key: string = request instanceof Request ? request.url : String(request);
		const hit: Response | undefined = store.get(key);
		return hit?.clone();
	});
	const putMock = vi.fn(async (request: RequestInfo | URL, response: Response): Promise<void> => {
		const key: string = request instanceof Request ? request.url : String(request);
		store.set(key, response.clone());
	});
	const deleteMock = vi.fn(async (request: RequestInfo | URL): Promise<boolean> => {
		const key: string = request instanceof Request ? request.url : String(request);
		return store.delete(key);
	});
	return {
		cache: { match: matchMock, put: putMock, delete: deleteMock } as unknown as Cache,
		store,
		matchMock,
		putMock,
		deleteMock
	};
}

/** Forgets process-local state while keeping the edge cache, like a new Worker isolate. */
function startColdIsolate(): void {
	resetRecipientBrandingCacheForTests();
}

function edgePlatform(edge: { cache: Cache }): {
	platform: App.Platform;
	settle: () => Promise<void>;
} {
	const pending: Promise<unknown>[] = [];
	const platform = {
		caches: { default: edge.cache },
		context: { waitUntil: (work: Promise<unknown>): number => pending.push(work) }
	} as unknown as App.Platform;
	return {
		platform,
		settle: async (): Promise<void> => {
			await Promise.all(pending);
		}
	};
}

/** A response the test releases by hand, to keep one request in flight. */
function deferredResponse(): {
	promise: Promise<Response>;
	resolve: (response: Response) => void;
	reject: (error: Error) => void;
} {
	let resolve!: (response: Response) => void;
	let reject!: (error: Error) => void;
	const promise: Promise<Response> = new Promise<Response>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	return { promise, resolve, reject };
}

/** A body that delivers its first bytes and then never ends. */
function stalledBody(firstBytes: string = '{'): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller): void {
			controller.enqueue(new TextEncoder().encode(firstBytes));
		}
	});
}

const httpServers: Server[] = [];

async function listen(
	handler: (request: IncomingMessage, response: ServerResponse) => void
): Promise<string> {
	const server: Server = createServer(handler);
	httpServers.push(server);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async (): Promise<void> => {
	for (const server of httpServers.splice(0)) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	for (const key of Object.keys(privateEnv)) delete privateEnv[key];
	resetRecipientBrandingCacheForTests();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('resolveRecipientBranding', () => {
	it('returns null without fetching unless console URL and server client credentials are configured', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);

		expect(await resolveRecipientBranding()).toBeNull();
		configure({ SIGNKIT_CONSOLE_URL: undefined });
		expect(await resolveRecipientBranding()).toBeNull();
		configure({ SIGNKIT_CONSOLE_URL: 'http://console.example.com/' });
		expect(await resolveRecipientBranding()).toBeNull();
		configure({ D6E_AUTH_CLIENT_SECRET: undefined });
		expect(await resolveRecipientBranding()).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('fetches branding with Basic auth, manual redirects, and resolves relative logo paths', async () => {
		configure();
		const fetchMock = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						brandName: 'パートナー電子契約',
						logoUrl: '/assets/brands/partner/logo.png'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
		);
		vi.stubGlobal('fetch', fetchMock);

		const branding = await resolveRecipientBranding({ now: () => 1_000 });
		expect(branding).toEqual({
			name: 'パートナー電子契約',
			logoUrl: 'https://auth.example.com/assets/brands/partner/logo.png'
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(`https://auth.example.com${BRANDING_PATH}`);
		expect(init.method).toBe('GET');
		// Workers rejects 'error' before sending the request.
		expect(init.redirect).toBe('manual');
		const headers = new Headers(init.headers);
		expect(headers.get('authorization')).toBe(`Basic ${btoa('d6e_client:d6es_secret')}`);
		expect(headers.get('accept')).toBe('application/json');
	});

	it('serves fresh cached branding within TTL without re-fetching, then refreshes after TTL', async () => {
		configure();
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ brandName: 'Old Brand', logoUrl: null }), { status: 200 })
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ brandName: 'New Brand', logoUrl: null }), { status: 200 })
			);
		vi.stubGlobal('fetch', fetchMock);

		const t0: number = 10_000;
		expect(await resolveRecipientBranding({ now: () => t0 })).toEqual({
			name: 'Old Brand',
			logoUrl: null
		});
		expect(await resolveRecipientBranding({ now: () => t0 + BRANDING_FRESH_TTL_MS - 1 })).toEqual({
			name: 'Old Brand',
			logoUrl: null
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);

		expect(await resolveRecipientBranding({ now: () => t0 + BRANDING_FRESH_TTL_MS })).toEqual({
			name: 'New Brand',
			logoUrl: null
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('caches 204 and 404 default branding responses so unbranded instances do not re-fetch on every view', async () => {
		configure();
		for (const status of [204, 404]) {
			resetRecipientBrandingCacheForTests();
			const fetchMock = vi.fn(async () => new Response(null, { status }));
			vi.stubGlobal('fetch', fetchMock);
			expect(await resolveRecipientBranding({ now: () => 5_000 })).toBeNull();
			expect(await resolveRecipientBranding({ now: () => 5_500 })).toBeNull();
			expect(fetchMock).toHaveBeenCalledTimes(1);
		}
	});

	it('falls back to stale cached branding up to 24h on transient outages, then defaults after 24h', async () => {
		configure();
		const warn = vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						brandName: 'パートナー電子契約',
						logoUrl: 'https://cdn.example.com/partner.png'
					}),
					{ status: 200 }
				)
			)
			.mockResolvedValueOnce(new Response('upstream down', { status: 503 }))
			.mockRejectedValueOnce(new TypeError('network down d6es_secret'))
			.mockResolvedValueOnce(new Response('still down', { status: 502 }));
		vi.stubGlobal('fetch', fetchMock);

		const t0: number = 100_000;
		expect(await resolveRecipientBranding({ now: () => t0 })).toEqual({
			name: 'パートナー電子契約',
			logoUrl: 'https://cdn.example.com/partner.png'
		});

		// Past fresh TTL, upstream returns 503 -> stale cached branding is preserved.
		expect(await resolveRecipientBranding({ now: () => t0 + BRANDING_FRESH_TTL_MS })).toEqual({
			name: 'パートナー電子契約',
			logoUrl: 'https://cdn.example.com/partner.png'
		});

		// Within the retry backoff window, no additional upstream request is issued.
		expect(
			await resolveRecipientBranding({
				now: () => t0 + BRANDING_FRESH_TTL_MS + BRANDING_ERROR_RETRY_DELAY_MS - 1
			})
		).toEqual({
			name: 'パートナー電子契約',
			logoUrl: 'https://cdn.example.com/partner.png'
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// Still within 24h stale window and past backoff, network throws -> stale cached branding is preserved.
		expect(await resolveRecipientBranding({ now: () => t0 + BRANDING_STALE_TTL_MS - 1 })).toEqual({
			name: 'パートナー電子契約',
			logoUrl: 'https://cdn.example.com/partner.png'
		});

		// Past 24h stale window and past backoff -> falls back to default (null).
		expect(
			await resolveRecipientBranding({
				now: () => t0 + BRANDING_STALE_TTL_MS + BRANDING_ERROR_RETRY_DELAY_MS
			})
		).toBeNull();

		const logged: string = JSON.stringify(warn.mock.calls);
		expect(logged).toContain('recipient_branding_fetch_failed');
		expect(logged).not.toContain('d6es_secret');
	});

	it('clears cached branding and falls back to default on 401/403 authorization rejection', async () => {
		configure();
		const warn = vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		const edge = createFakeEdgeCache();
		const waitUntil = vi.fn();
		const platform = {
			caches: { default: edge.cache },
			context: { waitUntil }
		} as unknown as App.Platform;

		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ brandName: 'Partner Sign', logoUrl: null }), { status: 200 })
			)
			.mockResolvedValueOnce(new Response('{"error":"invalid_client"}', { status: 401 }));
		vi.stubGlobal('fetch', fetchMock);

		const t0: number = 1_000;
		expect(await resolveRecipientBranding({ platform, now: () => t0 })).toEqual({
			name: 'Partner Sign',
			logoUrl: null
		});
		await Promise.all(waitUntil.mock.calls.map(([p]) => p));
		expect(edge.store.size).toBe(1);

		expect(
			await resolveRecipientBranding({ platform, now: () => t0 + BRANDING_FRESH_TTL_MS })
		).toBeNull();
		await Promise.all(waitUntil.mock.calls.map(([p]) => p));
		expect(edge.deleteMock).toHaveBeenCalledTimes(1);
		expect(edge.store.size).toBe(0);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it('holds off repeated requests while D6E Auth keeps answering 401/403, then recovers', async () => {
		configure();
		vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		for (const status of [401, 403]) {
			startColdIsolate();
			const edge = createFakeEdgeCache();
			const { platform, settle } = edgePlatform(edge);
			const body: string = JSON.stringify({
				brandName: 'Partner Sign',
				logoUrl: '/assets/partner.png'
			});
			let upstream: () => Response = () => new Response(body, { status: 200 });
			const fetchMock = vi.fn(async () => upstream());
			vi.stubGlobal('fetch', fetchMock);

			const t0: number = 1_000;
			expect((await resolveRecipientBranding({ platform, now: () => t0 }))?.name).toBe(
				'Partner Sign'
			);
			await settle();

			// 20 page views and 20 logo requests within the retry delay: one upstream request.
			upstream = () => new Response(null, { status });
			const rejectedAt: number = t0 + BRANDING_FRESH_TTL_MS;
			for (let view: number = 0; view < 20; view += 1) {
				const now = (): number => rejectedAt + view * 1_000;
				expect(await resolveRecipientBrandingForPage({ platform, now })).toBeNull();
				expect(await resolveRecipientBrandingLogo({ platform, now })).toBeNull();
				await settle();
			}
			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(edge.store.size).toBe(0);

			// Still rejected after the delay: exactly one more attempt, then held off again.
			const secondAttempt: number = rejectedAt + BRANDING_ERROR_RETRY_DELAY_MS;
			expect(await resolveRecipientBranding({ platform, now: () => secondAttempt })).toBeNull();
			expect(await resolveRecipientBranding({ platform, now: () => secondAttempt + 1 })).toBeNull();
			expect(fetchMock).toHaveBeenCalledTimes(3);

			// Accepted again: branding returns on the next attempt.
			upstream = () => new Response(body, { status: 200 });
			const recoveredAt: number = secondAttempt + BRANDING_ERROR_RETRY_DELAY_MS;
			expect((await resolveRecipientBranding({ platform, now: () => recoveredAt }))?.name).toBe(
				'Partner Sign'
			);
		}
	});

	it('does not revive revoked branding when an outage follows a 401', async () => {
		configure();
		vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		const edge = createFakeEdgeCache();
		const { platform, settle } = edgePlatform(edge);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ brandName: 'Revoked Brand', logoUrl: null }), { status: 200 })
			)
			.mockResolvedValueOnce(new Response(null, { status: 401 }))
			.mockImplementation(async () => new Response(null, { status: 503 }));
		vi.stubGlobal('fetch', fetchMock);

		const t0: number = 1_000;
		await resolveRecipientBranding({ platform, now: () => t0 });
		await settle();
		const rejectedAt: number = t0 + BRANDING_FRESH_TTL_MS;
		expect(await resolveRecipientBranding({ platform, now: () => rejectedAt })).toBeNull();
		await settle();

		const outageAt: number = rejectedAt + BRANDING_ERROR_RETRY_DELAY_MS;
		expect(await resolveRecipientBranding({ platform, now: () => outageAt })).toBeNull();
		startColdIsolate();
		expect(await resolveRecipientBranding({ platform, now: () => outageAt })).toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(4);
	});

	it('treats real 3xx responses as failures without contacting the redirect target', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		const targetRequests: string[] = [];
		const target: string = await listen((request, response) => {
			targetRequests.push(request.url ?? '');
			response.writeHead(200, { 'content-type': 'application/json' });
			response.end(JSON.stringify({ brandName: 'Redirected Brand', logoUrl: null }));
		});
		let redirectBranding: boolean = true;
		const authRequests: string[] = [];
		const auth: string = await listen((request, response) => {
			authRequests.push(request.url ?? '');
			if (request.url === BRANDING_PATH && !redirectBranding) {
				response.writeHead(200, { 'content-type': 'application/json' });
				response.end(JSON.stringify({ brandName: 'Partner Sign', logoUrl: '/logo.png' }));
				return;
			}
			response.writeHead(302, { location: `${target}/stolen` });
			response.end();
		});
		configure({ D6E_AUTH_BASE_URL: auth, SIGNKIT_CONSOLE_URL: `${auth}/signkit/console` });

		expect(await resolveRecipientBranding({ now: () => 1_000 })).toBeNull();
		expect(authRequests).toEqual([BRANDING_PATH]);

		redirectBranding = false;
		startColdIsolate();
		expect(await resolveRecipientBrandingLogo({ now: () => 1_000 })).toBeNull();
		expect(authRequests).toEqual([BRANDING_PATH, BRANDING_PATH, '/logo.png']);

		expect(targetRequests).toEqual([]);
		expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
			{ event: 'recipient_branding_fetch_failed', status: 302 },
			{ event: 'recipient_branding_logo_fetch_failed', status: 302 }
		]);
	});

	it('rejects oversized or malformed responses and falls back safely', async () => {
		configure();
		const warn = vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		const hugeBody: string = JSON.stringify({
			brandName: 'Partner Sign',
			padding: 'x'.repeat(MAX_BRANDING_RESPONSE_BYTES + 1024)
		});
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(hugeBody, { status: 200 }))
			.mockResolvedValueOnce(new Response('<html>error</html>', { status: 200 }))
			.mockResolvedValueOnce(new Response('["not-an-object"]', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		expect(await resolveRecipientBranding({ now: () => 1_000 })).toBeNull();
		expect(
			await resolveRecipientBranding({ now: () => 1_000 + BRANDING_ERROR_RETRY_DELAY_MS })
		).toBeNull();
		expect(
			await resolveRecipientBranding({ now: () => 1_000 + BRANDING_ERROR_RETRY_DELAY_MS * 2 })
		).toBeNull();
		expect(warn).toHaveBeenCalledTimes(3);
	});

	it('prevents an in-flight refresh from repopulating caches after a concurrent 401/403', async () => {
		configure();
		vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		let releaseSlowFetch!: (response: Response) => void;
		const slowPromise: Promise<Response> = new Promise<Response>((resolve) => {
			releaseSlowFetch = resolve;
		});
		const fetchMock = vi
			.fn()
			.mockReturnValueOnce(slowPromise)
			.mockResolvedValueOnce(new Response('{"error":"invalid_client"}', { status: 401 }))
			.mockResolvedValueOnce(new Response(null, { status: 503 }));
		vi.stubGlobal('fetch', fetchMock);
		const edge = createFakeEdgeCache();
		const { platform, settle } = edgePlatform(edge);

		const firstCall = resolveRecipientBranding({ platform, now: () => 10_000 });
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const secondCall = resolveRecipientBranding({ platform, now: () => 10_001 });
		expect(await secondCall).toBeNull();

		releaseSlowFetch(
			new Response(JSON.stringify({ brandName: 'Revoked Brand', logoUrl: null }), { status: 200 })
		);
		expect(await firstCall).toBeNull();
		await settle();
		expect(edge.store.size).toBe(0);

		// Neither memory nor a later outage brings the superseded answer back.
		expect(await resolveRecipientBranding({ platform, now: () => 10_002 })).toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		const outageAt: number = 10_001 + BRANDING_ERROR_RETRY_DELAY_MS;
		expect(await resolveRecipientBranding({ platform, now: () => outageAt })).toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it('does not reuse a stale copy read before a concurrent 401 when its own fetch then fails', async () => {
		configure();
		vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		const edge = createFakeEdgeCache();
		const { platform, settle } = edgePlatform(edge);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ brandName: 'Revoked Brand', logoUrl: null }), { status: 200 })
			)
			.mockResolvedValueOnce(new Response(null, { status: 401 }))
			.mockRejectedValueOnce(new TypeError('network down'))
			.mockImplementation(async () => new Response(null, { status: 503 }));
		vi.stubGlobal('fetch', fetchMock);

		const t0: number = 1_000;
		await resolveRecipientBranding({ platform, now: () => t0 });
		await settle();

		// The first request reads the stale memory entry, then waits on the edge cache
		// while a second request is rejected and clears both caches.
		const staleAt: number = t0 + BRANDING_FRESH_TTL_MS;
		let releaseEdgeRead!: () => void;
		const edgeReadGate: Promise<void> = new Promise<void>((resolve) => {
			releaseEdgeRead = resolve;
		});
		edge.matchMock.mockImplementationOnce(async (): Promise<undefined> => {
			await edgeReadGate;
			return undefined;
		});
		const firstCall = resolveRecipientBranding({ platform, now: () => staleAt });
		await vi.waitFor(() => expect(edge.matchMock).toHaveBeenCalledTimes(2));
		expect(await resolveRecipientBranding({ platform, now: () => staleAt + 1 })).toBeNull();
		await settle();
		releaseEdgeRead();

		expect(await firstCall).toBeNull();
		const outageAt: number = staleAt + 1 + BRANDING_ERROR_RETRY_DELAY_MS;
		expect(await resolveRecipientBranding({ platform, now: () => outageAt })).toBeNull();
	});

	it('keeps newer branding when a request that started earlier fails or answers late', async () => {
		configure();
		vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		const lateOutcomes: ((slow: ReturnType<typeof deferredResponse>) => void)[] = [
			(slow) => slow.reject(new DOMException('timed out', 'TimeoutError')),
			(slow) => slow.resolve(new Response(null, { status: 503 })),
			(slow) =>
				slow.resolve(
					new Response(JSON.stringify({ brandName: 'Old Brand', logoUrl: null }), { status: 200 })
				)
		];
		for (const finishLate of lateOutcomes) {
			startColdIsolate();
			const slow = deferredResponse();
			const fetchMock = vi
				.fn()
				.mockReturnValueOnce(slow.promise)
				.mockResolvedValueOnce(
					new Response(JSON.stringify({ brandName: 'New Brand', logoUrl: null }), { status: 200 })
				);
			vi.stubGlobal('fetch', fetchMock);

			const firstCall = resolveRecipientBranding({ now: () => 1_000 });
			expect((await resolveRecipientBranding({ now: () => 1_500 }))?.name).toBe('New Brand');
			finishLate(slow);
			expect((await firstCall)?.name).toBe('New Brand');

			expect((await resolveRecipientBranding({ now: () => 2_600 }))?.name).toBe('New Brand');
			expect(fetchMock).toHaveBeenCalledTimes(2);
		}
	});

	it('maps upstream logo URLs to same-origin proxy paths for recipient pages', async () => {
		configure();
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({
							brandName: 'パートナー電子契約',
							logoUrl: 'https://cdn.example.com/brands/partner.png'
						}),
						{ status: 200 }
					)
			)
		);

		const pageBranding = await resolveRecipientBrandingForPage({ now: () => 1_000 });
		expect(pageBranding?.name).toBe('パートナー電子契約');
		expect(pageBranding?.logoUrl).toMatch(/^\/branding\/logo\?v=[0-9a-f]{16}$/);
	});

	it('proxies and caches logo bytes without sending credentials, enforcing MIME and byte caps', async () => {
		configure();
		const warn = vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url: string = String(input);
			if (url.endsWith(BRANDING_PATH)) {
				return new Response(
					JSON.stringify({
						brandName: 'パートナー電子契約',
						logoUrl: 'https://auth.example.com/assets/partner.png'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			// Logo fetch must never carry Basic auth and must not follow redirects.
			const headers = new Headers(init?.headers);
			expect(headers.get('authorization')).toBeNull();
			expect(init?.redirect).toBe('manual');
			return new Response(pngBytes, {
				status: 200,
				headers: { 'content-type': 'image/png; charset=binary' }
			});
		});
		vi.stubGlobal('fetch', fetchMock);

		const t0: number = 10_000;
		const first = await resolveRecipientBrandingLogo({ now: () => t0 });
		expect(first).toEqual({
			bytes: pngBytes,
			contentType: 'image/png',
			version: expect.stringMatching(/^[0-9a-f]{16}$/)
		});

		// Fresh cache hit: no extra logo fetch.
		const second = await resolveRecipientBrandingLogo({ now: () => t0 + 1_000 });
		expect(second).toEqual({
			bytes: pngBytes,
			contentType: 'image/png',
			version: expect.stringMatching(/^[0-9a-f]{16}$/)
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// Unsupported content type and oversized logo are rejected.
		resetRecipientBrandingCacheForTests();
		const badFetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						brandName: 'Partner',
						logoUrl: 'https://cdn.example.com/bad-type.html'
					}),
					{ status: 200 }
				)
			)
			.mockResolvedValueOnce(
				new Response('<html>nope</html>', {
					status: 200,
					headers: { 'content-type': 'text/html' }
				})
			)
			.mockResolvedValueOnce(
				new Response(new Uint8Array(MAX_BRANDING_LOGO_BYTES + 1), {
					status: 200,
					headers: { 'content-type': 'image/png' }
				})
			);
		vi.stubGlobal('fetch', badFetchMock);

		expect(await resolveRecipientBrandingLogo({ now: () => 20_000 })).toBeNull();
		expect(
			await resolveRecipientBrandingLogo({ now: () => 20_000 + BRANDING_ERROR_RETRY_DELAY_MS })
		).toBeNull();
		expect(warn).toHaveBeenCalledTimes(2);
	});

	it('uses Cloudflare Edge Cache across cold isolates without exposing client secrets in cache keys', async () => {
		configure();
		const edge = createFakeEdgeCache();
		const waitUntil = vi.fn();
		const platform = {
			caches: { default: edge.cache },
			context: { waitUntil }
		} as unknown as App.Platform;

		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						brandName: 'パートナー電子契約',
						logoUrl: 'https://auth.example.com/partner.png'
					}),
					{ status: 200 }
				)
			)
			.mockRejectedValueOnce(new TypeError('d6e.ai unreachable'));
		vi.stubGlobal('fetch', fetchMock);

		const t0: number = 50_000;
		expect(await resolveRecipientBranding({ platform, now: () => t0 })).toEqual({
			name: 'パートナー電子契約',
			logoUrl: 'https://auth.example.com/partner.png'
		});
		await Promise.all(waitUntil.mock.calls.map(([p]) => p));
		expect(edge.store.size).toBe(1);

		const [cacheKeyUrl] = [...edge.store.keys()];
		expect(cacheKeyUrl).toMatch(/^https:\/\/signkit-branding\.cache\.internal\/v1\/[0-9a-f]{64}$/);
		expect(cacheKeyUrl).not.toContain('d6e_client');
		expect(cacheKeyUrl).not.toContain('d6es_secret');

		// Simulate cold isolate: clear memory cache, still within fresh TTL -> Edge Cache hit without fetch.
		resetRecipientBrandingCacheForTests();
		expect(await resolveRecipientBranding({ platform, now: () => t0 + 60_000 })).toEqual({
			name: 'パートナー電子契約',
			logoUrl: 'https://auth.example.com/partner.png'
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Simulate cold isolate after fresh TTL during cloud outage -> stale Edge Cache fallback.
		resetRecipientBrandingCacheForTests();
		expect(
			await resolveRecipientBranding({ platform, now: () => t0 + BRANDING_FRESH_TTL_MS })
		).toEqual({
			name: 'パートナー電子契約',
			logoUrl: 'https://auth.example.com/partner.png'
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('keeps a removed logo removed across cold isolates when an outage follows', async () => {
		configure();
		vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		const logoBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		const logoUrl: string = 'https://cdn.example.com/partner.png';

		for (const removedStatus of [404, 410]) {
			startColdIsolate();
			const edge = createFakeEdgeCache();
			const { platform, settle } = edgePlatform(edge);
			let logoStatus: number = 200;
			let logoRequests: number = 0;
			vi.stubGlobal(
				'fetch',
				vi.fn(async (input: RequestInfo | URL) => {
					if (String(input).endsWith(BRANDING_PATH)) {
						return new Response(JSON.stringify({ brandName: 'Partner', logoUrl }), { status: 200 });
					}
					logoRequests += 1;
					return logoStatus === 200
						? new Response(logoBytes, { status: 200, headers: { 'content-type': 'image/png' } })
						: new Response(null, { status: logoStatus });
				})
			);
			const minute: number = 60_000;
			const logoAt = async (at: number): Promise<Uint8Array | null> => {
				const asset = await resolveRecipientBrandingLogo({ platform, now: () => at });
				await settle();
				return asset?.bytes ?? null;
			};

			expect(await logoAt(0)).toEqual(logoBytes);

			// Before removal, a cold isolate still reuses the edge image during an outage.
			logoStatus = 503;
			startColdIsolate();
			expect(await logoAt(5.5 * minute)).toEqual(logoBytes);

			// The logo is removed: the edge record is overwritten, not left behind.
			logoStatus = removedStatus;
			expect(await logoAt(6 * minute)).toBeNull();

			// A cold isolate reuses the removal without asking again.
			logoStatus = 503;
			startColdIsolate();
			const requestsBefore: number = logoRequests;
			expect(await logoAt(7 * minute)).toBeNull();
			expect(logoRequests).toBe(requestsBefore);

			// Past the fresh TTL the outage is observed, and the old logo stays gone.
			for (const at of [12 * minute, 13 * minute, 23 * 60 * minute, 25 * 60 * minute]) {
				startColdIsolate();
				expect(await logoAt(at)).toBeNull();
			}
			expect(logoRequests).toBe(requestsBefore + 4);

			// A logo published again at the same URL is picked up.
			logoStatus = 200;
			startColdIsolate();
			expect(await logoAt(25 * 60 * minute + 1)).toEqual(logoBytes);
		}
	});

	it('prefers a newer edge removal over an older logo still held in memory', async () => {
		configure();
		vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		const edge = createFakeEdgeCache();
		const { platform, settle } = edgePlatform(edge);
		const logoBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		let logoStatus: number = 200;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).endsWith(BRANDING_PATH)) {
					return new Response(
						JSON.stringify({ brandName: 'Partner', logoUrl: 'https://cdn.example.com/a.png' }),
						{ status: 200 }
					);
				}
				return logoStatus === 200
					? new Response(logoBytes, { status: 200, headers: { 'content-type': 'image/png' } })
					: new Response(null, { status: logoStatus });
			})
		);

		expect(await resolveRecipientBrandingLogo({ platform, now: () => 0 })).not.toBeNull();
		await settle();

		// Another isolate records the removal at the edge while this one keeps its memory.
		vi.resetModules();
		const otherIsolate = await import('./recipient-branding');
		logoStatus = 404;
		const removedAt: number = BRANDING_FRESH_TTL_MS;
		expect(
			await otherIsolate.resolveRecipientBrandingLogo({ platform, now: () => removedAt })
		).toBeNull();
		await settle();

		logoStatus = 503;
		const outageAt: number = removedAt + BRANDING_FRESH_TTL_MS;
		expect(await resolveRecipientBrandingLogo({ platform, now: () => outageAt })).toBeNull();
	});

	it('keeps a logo removed when a request that started earlier answers late', async () => {
		configure();
		vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
		const logoBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		const image = (): Response =>
			new Response(logoBytes, { status: 200, headers: { 'content-type': 'image/png' } });
		const lateResponses: (() => Response)[] = [image, () => new Response(null, { status: 503 })];

		for (const lateResponse of lateResponses) {
			startColdIsolate();
			const edge = createFakeEdgeCache();
			const { platform, settle } = edgePlatform(edge);
			let logoResponse: () => Response | Promise<Response> = image;
			let logoRequests: number = 0;
			vi.stubGlobal(
				'fetch',
				vi.fn(async (input: RequestInfo | URL) => {
					if (String(input).endsWith(BRANDING_PATH)) {
						return new Response(
							JSON.stringify({ brandName: 'Partner', logoUrl: 'https://cdn.example.com/a.png' }),
							{ status: 200 }
						);
					}
					logoRequests += 1;
					return logoResponse();
				})
			);
			expect(await resolveRecipientBrandingLogo({ platform, now: () => 0 })).not.toBeNull();
			await settle();

			// One request is still waiting for the image when another learns it is gone.
			const slow = deferredResponse();
			logoResponse = () => slow.promise;
			const startedAt: number = BRANDING_FRESH_TTL_MS;
			const firstCall = resolveRecipientBrandingLogo({ platform, now: () => startedAt });
			await vi.waitFor(() => expect(logoRequests).toBe(2));
			logoResponse = () => new Response(null, { status: 404 });
			expect(
				await resolveRecipientBrandingLogo({ platform, now: () => startedAt + 500 })
			).toBeNull();
			await settle();
			slow.resolve(lateResponse());
			expect(await firstCall).toBeNull();
			await settle();

			// Memory and the edge cache both keep the removal, also during an outage.
			logoResponse = () => new Response(null, { status: 503 });
			expect(
				await resolveRecipientBrandingLogo({ platform, now: () => startedAt + 1_000 })
			).toBeNull();
			startColdIsolate();
			expect(
				await resolveRecipientBrandingLogo({ platform, now: () => startedAt + 2_000 })
			).toBeNull();
			expect(logoRequests).toBe(3);
			startColdIsolate();
			const outageAt: number = startedAt + BRANDING_FRESH_TTL_MS + 1_000;
			expect(await resolveRecipientBrandingLogo({ platform, now: () => outageAt })).toBeNull();
			expect(logoRequests).toBe(4);
		}
	});
});

describe('edge cache deadline', () => {
	const LOGO_URL: string = 'https://cdn.example.com/partner.png';
	const LOGO_BYTES: Uint8Array<ArrayBuffer> = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	const BRANDING_TIMEOUT_EVENT: string = 'recipient_branding_edge_cache_timeout';
	const LOGO_TIMEOUT_EVENT: string = 'recipient_branding_logo_edge_cache_timeout';

	interface Upstream {
		fetchMock: ReturnType<typeof vi.fn>;
		down: boolean;
		brandName: string;
	}

	function stubUpstream(): Upstream {
		const upstream: Upstream = { fetchMock: vi.fn(), down: false, brandName: 'Partner' };
		upstream.fetchMock.mockImplementation(async (input: RequestInfo | URL): Promise<Response> => {
			if (upstream.down) return new Response(null, { status: 503 });
			return String(input).endsWith(BRANDING_PATH)
				? new Response(JSON.stringify({ brandName: upstream.brandName, logoUrl: LOGO_URL }))
				: new Response(LOGO_BYTES, { headers: { 'content-type': 'image/png' } });
		});
		vi.stubGlobal('fetch', upstream.fetchMock);
		return upstream;
	}

	const stalledReads: Record<string, () => Promise<Response>> = {
		'the lookup never answers': never,
		'the body never ends': async () =>
			new Response(stalledBody(), {
				headers: { 'content-type': 'image/png', 'x-signkit-cached-at': '1000' }
			})
	};

	it.each(Object.entries(stalledReads))(
		'answers pages from upstream when %s, and refills the edge cache',
		async (_name, stalledRead) => {
			configure();
			const { events } = useDeadlineClock();
			const upstream = stubUpstream();
			const edge = createFakeEdgeCache();
			edge.matchMock.mockImplementation(stalledRead);
			const { platform, settle } = edgePlatform(edge);

			const page = resolveRecipientBrandingForPage({ platform, now: () => 1_000 });
			expect(await settleAfterDeadlines(page, 1)).toEqual({
				name: 'Partner',
				logoUrl: expect.stringMatching(/^\/branding\/logo\?v=[0-9a-f]{16}$/)
			});
			expect(events()).toEqual([BRANDING_TIMEOUT_EVENT]);
			await settle();
			expect(edge.store.size).toBe(1);

			// The answer is in memory: the next view waits for neither cache nor upstream.
			await resolveRecipientBrandingForPage({ platform, now: () => 2_000 });
			expect(edge.matchMock).toHaveBeenCalledTimes(1);
			expect(upstream.fetchMock).toHaveBeenCalledTimes(1);
		}
	);

	it.each(Object.entries(stalledReads))(
		'serves the logo after at most two deadlines when %s',
		async (_name, stalledRead) => {
			configure();
			const { events } = useDeadlineClock();
			stubUpstream();
			const edge = createFakeEdgeCache();
			edge.matchMock.mockImplementation(stalledRead);
			const { platform, settle } = edgePlatform(edge);

			const logo = resolveRecipientBrandingLogo({ platform, now: () => 1_000 });
			expect((await settleAfterDeadlines(logo, 2))?.bytes).toEqual(LOGO_BYTES);
			expect(events()).toEqual([BRANDING_TIMEOUT_EVENT, LOGO_TIMEOUT_EVENT]);
			await settle();
			expect(edge.store.size).toBe(2);
		}
	);

	it('shows default branding when cache and upstream both fail, and waits again only after the retry delay', async () => {
		configure();
		useDeadlineClock();
		const upstream = stubUpstream();
		upstream.down = true;
		const edge = createFakeEdgeCache();
		edge.matchMock.mockImplementation(never);
		const { platform } = edgePlatform(edge);

		const first = resolveRecipientBrandingForPage({ platform, now: () => 1_000 });
		expect(await settleAfterDeadlines(first, 1)).toBeNull();
		const withinDelay: number = 1_000 + BRANDING_ERROR_RETRY_DELAY_MS - 1;
		expect(await resolveRecipientBranding({ platform, now: () => withinDelay })).toBeNull();
		expect(await resolveRecipientBrandingLogo({ platform, now: () => withinDelay })).toBeNull();
		expect(edge.matchMock).toHaveBeenCalledTimes(1);
		expect(upstream.fetchMock).toHaveBeenCalledTimes(1);

		// Both recover: branding is back on the first attempt after the delay.
		upstream.down = false;
		edge.matchMock.mockImplementation(async () => undefined);
		expect((await resolveRecipientBranding({ platform, now: () => withinDelay + 1 }))?.name).toBe(
			'Partner'
		);
	});

	it('keeps stale branding and logo from memory when cache and upstream both fail', async () => {
		configure();
		useDeadlineClock();
		const upstream = stubUpstream();
		const edge = createFakeEdgeCache();
		const { platform } = edgePlatform(edge);
		await resolveRecipientBrandingLogo({ platform, now: () => 0 });

		upstream.down = true;
		edge.matchMock.mockImplementation(never);
		const staleAt: number = BRANDING_FRESH_TTL_MS;
		const logo = resolveRecipientBrandingLogo({ platform, now: () => staleAt });
		expect((await settleAfterDeadlines(logo, 2))?.bytes).toEqual(LOGO_BYTES);
		expect((await resolveRecipientBranding({ platform, now: () => staleAt }))?.name).toBe(
			'Partner'
		);
	});

	it('discards a lookup that succeeds after the deadline, without reading its body', async () => {
		configure();
		useDeadlineClock();
		const upstream = stubUpstream();
		upstream.brandName = 'New Brand';
		const edge = createFakeEdgeCache();
		const lookup = deferredResponse();
		edge.matchMock.mockReturnValueOnce(lookup.promise);
		const { platform, settle } = edgePlatform(edge);

		const first = resolveRecipientBranding({ platform, now: () => 1_000 });
		expect((await settleAfterDeadlines(first, 1))?.name).toBe('New Brand');
		await settle();

		// Claims to be newer than the answer already given, and must still not replace it.
		const cancel = vi.fn();
		const late: string = JSON.stringify({
			branding: { name: 'Late Brand', logoUrl: null },
			cachedAt: 1_500
		});
		const body = new ReadableStream<Uint8Array>({
			start: (controller): void => controller.enqueue(new TextEncoder().encode(late)),
			cancel
		});
		lookup.resolve(new Response(body));
		await until(() => cancel.mock.calls.length === 1);
		expect((await resolveRecipientBranding({ platform, now: () => 2_000 }))?.name).toBe(
			'New Brand'
		);
		startColdIsolate();
		expect((await resolveRecipientBranding({ platform, now: () => 2_000 }))?.name).toBe(
			'New Brand'
		);
		expect(upstream.fetchMock).toHaveBeenCalledTimes(1);
	});

	it('leaves no unhandled rejection when a read fails after the deadline', async () => {
		configure();
		useDeadlineClock();
		stubUpstream();
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		try {
			const lookup = deferredResponse();
			let failBody!: (error: Error) => void;
			const failingBody = new ReadableStream<Uint8Array>({
				start: (controller): void => {
					failBody = (error): void => controller.error(error);
				}
			});
			const lateBodyCancel = deferredResponse();
			const uncancellableBody = new ReadableStream<Uint8Array>({
				cancel: (): Promise<never> => Promise.reject(new Error('cancel failed'))
			});
			const cases: [() => Promise<Response>, () => void][] = [
				[() => lookup.promise, () => lookup.reject(new Error('cache unavailable'))],
				[async () => new Response(failingBody), () => failBody(new Error('connection lost'))],
				[
					() => lateBodyCancel.promise,
					() => lateBodyCancel.resolve(new Response(uncancellableBody))
				]
			];
			for (const [stalledRead, failLate] of cases) {
				startColdIsolate();
				const edge = createFakeEdgeCache();
				edge.matchMock.mockImplementationOnce(stalledRead);
				const { platform } = edgePlatform(edge);
				const page = resolveRecipientBranding({ platform, now: () => 1_000 });
				expect((await settleAfterDeadlines(page, 1))?.name).toBe('Partner');
				failLate();
				for (let turn: number = 0; turn < 5; turn += 1) {
					await new Promise<void>((resolve) => setImmediate(resolve));
				}
			}
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});

	it('does not serve branding revoked by a concurrent 401 while the lookup was stalled', async () => {
		configure();
		useDeadlineClock();
		const upstream = stubUpstream();
		const edge = createFakeEdgeCache();
		const { platform, settle } = edgePlatform(edge);
		await resolveRecipientBranding({ platform, now: () => 0 });
		await settle();

		const staleAt: number = BRANDING_FRESH_TTL_MS;
		edge.matchMock.mockImplementationOnce(never);
		const stalled = resolveRecipientBranding({ platform, now: () => staleAt });
		await until(() => vi.getTimerCount() === 1);
		upstream.fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
		expect(await resolveRecipientBranding({ platform, now: () => staleAt + 1 })).toBeNull();
		await settle();

		expect(await settleAfterDeadlines(stalled, 1)).toBeNull();
		await settle();
		expect(upstream.fetchMock).toHaveBeenCalledTimes(2);
		expect(edge.store.size).toBe(0);
	});

	it('honours a removed logo even when the body of its record never ends', async () => {
		configure();
		const { events } = useDeadlineClock();
		const upstream = stubUpstream();
		const edge = createFakeEdgeCache();
		const { platform } = edgePlatform(edge);
		await resolveRecipientBrandingLogo({ platform, now: () => 0 });

		// Another isolate recorded the removal; this one still holds the old image.
		upstream.down = true;
		const staleAt: number = BRANDING_FRESH_TTL_MS;
		edge.matchMock.mockImplementation(async (request: Request): Promise<Response | undefined> =>
			request.url.includes('/logo-v1/')
				? new Response(new ReadableStream({ cancel: never }), {
						headers: { 'x-signkit-cached-at': String(staleAt), 'x-signkit-logo-absent': '1' }
					})
				: undefined
		);
		expect(await resolveRecipientBrandingLogo({ platform, now: () => staleAt })).toBeNull();
		expect(events()).not.toContain(LOGO_TIMEOUT_EVENT);
	});

	it('leaves no timer or log behind when the cache answers or fails in time', async () => {
		configure();
		const { events } = useDeadlineClock();
		const upstream = stubUpstream();
		const edge = createFakeEdgeCache();
		const { platform, settle } = edgePlatform(edge);
		const read = async (): Promise<void> => {
			startColdIsolate();
			const logo = await resolveRecipientBrandingLogo({ platform, now: () => 1_000 });
			expect(logo?.bytes).toEqual(LOGO_BYTES);
			expect(vi.getTimerCount()).toBe(0);
			await settle();
		};

		await read(); // miss
		expect(upstream.fetchMock).toHaveBeenCalledTimes(2);
		await read(); // hit
		expect(upstream.fetchMock).toHaveBeenCalledTimes(2);
		edge.matchMock.mockRejectedValue(new Error('cache unavailable'));
		await read(); // failure
		expect(upstream.fetchMock).toHaveBeenCalledTimes(4);
		expect(events()).toEqual([]);
	});
});
