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

afterEach((): void => {
	for (const key of Object.keys(privateEnv)) delete privateEnv[key];
	resetRecipientBrandingCacheForTests();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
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

	it('fetches branding with Basic auth, redirect:error, and resolves relative logo paths', async () => {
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
		expect(init.redirect).toBe('error');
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
			.mockResolvedValueOnce(new Response('{"error":"invalid_client"}', { status: 401 }));
		vi.stubGlobal('fetch', fetchMock);

		const firstCall = resolveRecipientBranding({ now: () => 10_000 });
		const secondCall = resolveRecipientBranding({ now: () => 10_001 });
		expect(await secondCall).toBeNull();

		releaseSlowFetch(
			new Response(JSON.stringify({ brandName: 'Revoked Brand', logoUrl: null }), { status: 200 })
		);
		expect(await firstCall).toBeNull();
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
			// Logo fetch must never carry Basic auth and must refuse redirects.
			const headers = new Headers(init?.headers);
			expect(headers.get('authorization')).toBeNull();
			expect(init?.redirect).toBe('error');
			return new Response(pngBytes, {
				status: 200,
				headers: { 'content-type': 'image/png; charset=binary' }
			});
		});
		vi.stubGlobal('fetch', fetchMock);

		const t0: number = 10_000;
		const first = await resolveRecipientBrandingLogo({ now: () => t0 });
		expect(first).toEqual({ bytes: pngBytes, contentType: 'image/png' });

		// Fresh cache hit: no extra logo fetch.
		const second = await resolveRecipientBrandingLogo({ now: () => t0 + 1_000 });
		expect(second).toEqual({ bytes: pngBytes, contentType: 'image/png' });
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
});
