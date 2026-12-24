import { afterEach, describe, expect, it, vi } from 'vitest';

const privateEnv = vi.hoisted<Record<string, string | undefined>>(() => ({}));
vi.mock('$env/dynamic/private', () => ({ env: privateEnv }));

import {
	BRANDING_PATH,
	buildSameOriginLogoPath,
	resetRecipientBrandingCacheForTests
} from '$lib/server/recipient-branding';
import { GET } from './+server';

function configure(): void {
	Object.assign(privateEnv, {
		D6E_AUTH_BASE_URL: 'https://auth.example.com',
		D6E_AUTH_CLIENT_ID: 'd6e_client',
		D6E_AUTH_CLIENT_SECRET: 'd6es_secret',
		SIGNKIT_CONSOLE_URL: 'https://auth.example.com/signkit/console'
	});
}

function getLogo(path: string): Promise<Response> {
	const event = { platform: undefined, url: new URL(path, 'https://sign.example.com') };
	return Promise.resolve(GET(event as unknown as Parameters<typeof GET>[0]));
}

afterEach((): void => {
	for (const key of Object.keys(privateEnv)) delete privateEnv[key];
	resetRecipientBrandingCacheForTests();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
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
});
