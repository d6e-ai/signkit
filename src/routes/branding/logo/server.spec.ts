import { afterEach, describe, expect, it, vi } from 'vitest';

const privateEnv = vi.hoisted<Record<string, string | undefined>>(() => ({}));
vi.mock('$env/dynamic/private', () => ({ env: privateEnv }));

import {
	BRANDING_PATH,
	buildSameOriginLogoPath,
	resetRecipientBrandingCacheForTests
} from '$lib/server/recipient-branding';
import {
	settleAfterDeadlines,
	unresponsiveEdgePlatform,
	useDeadlineClock
} from '$lib/server/edge-cache-deadline-test-support';
import { GET } from './+server';

function configure(): void {
	Object.assign(privateEnv, {
		D6E_AUTH_BASE_URL: 'https://auth.example.com',
		D6E_AUTH_CLIENT_ID: 'd6e_client',
		D6E_AUTH_CLIENT_SECRET: 'd6es_secret',
		SIGNKIT_CONSOLE_URL: 'https://auth.example.com/signkit/console'
	});
}

function getLogo(path: string, platform?: unknown): Promise<Response> {
	const event = { platform, url: new URL(path, 'https://sign.example.com') };
	return Promise.resolve(GET(event as unknown as Parameters<typeof GET>[0]));
}

afterEach((): void => {
	for (const key of Object.keys(privateEnv)) delete privateEnv[key];
	resetRecipientBrandingCacheForTests();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('GET /branding/logo', () => {
	it('returns 404 with no-store when no OEM logo is configured', async () => {
		const response: Response = await getLogo('/branding/logo?v=0000000000000000');
		expect(response.status).toBe(404);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
	});

	it('serves the validated logo bytes with sandbox CSP and nosniff headers', async () => {
		configure();
		const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).endsWith(BRANDING_PATH)) {
					return new Response(
						JSON.stringify({ brandName: 'Partner', logoUrl: '/assets/logo.svg' }),
						{ status: 200 }
					);
				}
				return new Response(svgBytes, {
					status: 200,
					headers: { 'content-type': 'image/svg+xml' }
				});
			})
		);

		const response: Response = await getLogo(
			await buildSameOriginLogoPath('https://auth.example.com/assets/logo.svg')
		);
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('image/svg+xml');
		expect(response.headers.get('cache-control')).toBe('public, max-age=300');
		expect(response.headers.get('content-security-policy')).toBe(
			"default-src 'none'; sandbox; frame-ancestors 'none'"
		);
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(svgBytes);

		// A path that names another logo, or none, must not be stored with these bytes.
		const otherLogoPath: string = await buildSameOriginLogoPath(
			'https://auth.example.com/assets/new-logo.svg'
		);
		for (const path of [otherLogoPath, '/branding/logo']) {
			const mismatched: Response = await getLogo(path);
			expect(mismatched.status).toBe(200);
			expect(mismatched.headers.get('cache-control')).toBe('no-store');
		}
	});

	it.each([
		// One deadline for the branding record and, if it names a logo, one for its bytes.
		['serves the logo', 200, 200, 2],
		['answers 404', 503, 404, 1]
	])(
		'%s when the edge cache never answers and upstream answers %i',
		async (_name, upstreamStatus, expectedStatus, deadlines) => {
			configure();
			useDeadlineClock();
			vi.stubGlobal(
				'fetch',
				vi.fn(async (input: RequestInfo | URL) =>
					String(input).endsWith(BRANDING_PATH)
						? new Response(JSON.stringify({ brandName: 'Partner', logoUrl: '/assets/logo.png' }), {
								status: upstreamStatus
							})
						: new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } })
				)
			);
			const logo: Promise<Response> = getLogo(
				await buildSameOriginLogoPath('https://auth.example.com/assets/logo.png'),
				unresponsiveEdgePlatform()
			);
			expect((await settleAfterDeadlines(logo, deadlines)).status).toBe(expectedStatus);
		}
	);
});
