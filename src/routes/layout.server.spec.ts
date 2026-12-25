import { isHttpError, isRedirect } from '@sveltejs/kit';
import { afterEach, describe, expect, it, vi } from 'vitest';

const privateEnv = vi.hoisted<Record<string, string | undefined>>(() => ({}));
vi.mock('$env/dynamic/private', () => ({ env: privateEnv }));

const { resetRecipientBrandingCacheForTests } = await import('$lib/server/recipient-branding');
const { settleAfterDeadlines, unresponsiveEdgePlatform, useDeadlineClock } =
	await import('$lib/server/edge-cache-deadline-test-support');
const { load } = await import('./+layout.server');

const CONSOLE_URL: string = 'https://console.example.com/signkit/console';

function event(pathname: string, consoleUrl?: string): Parameters<typeof load>[0] {
	return {
		platform: consoleUrl === undefined ? undefined : { env: { SIGNKIT_CONSOLE_URL: consoleUrl } },
		url: new URL(`https://signkit.example${pathname}`)
	} as unknown as Parameters<typeof load>[0];
}

async function outcome(
	result: unknown
): Promise<{ redirect: string } | { status: number } | { data: unknown }> {
	try {
		return { data: await result };
	} catch (caught: unknown) {
		if (isRedirect(caught)) return { redirect: caught.location };
		if (isHttpError(caught)) return { status: caught.status };
		throw caught;
	}
}

afterEach((): void => {
	for (const key of Object.keys(privateEnv)) delete privateEnv[key];
	resetRecipientBrandingCacheForTests();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('root layout', () => {
	it('renders recipient pages on every server with default branding when cloud branding is unconfigured', async () => {
		for (const pathname of [
			'/s/token',
			'/sign',
			'/ja/sign/01900000-0000-7000-8000-000000000001',
			'/c/token/view'
		]) {
			expect(await outcome(load(event(pathname, CONSOLE_URL)))).toEqual({
				data: { branding: null }
			});
			expect(await outcome(load(event(pathname)))).toEqual({
				data: { branding: null }
			});
		}
	});

	it('resolves cloud OEM branding on recipient pages and skips branding fetches on redirected operator pages', async () => {
		Object.assign(privateEnv, {
			D6E_AUTH_BASE_URL: 'https://console.example.com',
			D6E_AUTH_CLIENT_ID: 'd6e_client',
			D6E_AUTH_CLIENT_SECRET: 'd6es_secret'
		});
		const fetchMock = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						brandName: 'パートナー電子契約',
						logoUrl: '/brands/partner.png'
					}),
					{ status: 200 }
				)
		);
		vi.stubGlobal('fetch', fetchMock);

		// Redirected operator paths must not query cloud branding.
		expect(await outcome(load(event('/', CONSOLE_URL)))).toEqual({ redirect: CONSOLE_URL });
		expect(fetchMock).not.toHaveBeenCalled();

		expect(
			await outcome(load(event('/ja/sign/01900000-0000-7000-8000-000000000001', CONSOLE_URL)))
		).toEqual({
			data: {
				branding: {
					name: 'パートナー電子契約',
					logoUrl: expect.stringMatching(/^\/branding\/logo\?v=[0-9a-f]{16}$/)
				}
			}
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it.each([
		['with OEM branding', 200, { name: 'Partner', logoUrl: null }],
		['with default branding', 503, null]
	])(
		'renders recipient pages %s when the edge cache never answers and upstream answers %i',
		async (_name, upstreamStatus, branding) => {
			Object.assign(privateEnv, {
				D6E_AUTH_BASE_URL: 'https://console.example.com',
				D6E_AUTH_CLIENT_ID: 'd6e_client',
				D6E_AUTH_CLIENT_SECRET: 'd6es_secret'
			});
			useDeadlineClock();
			vi.stubGlobal(
				'fetch',
				vi.fn(
					async () =>
						new Response(JSON.stringify({ brandName: 'Partner', logoUrl: null }), {
							status: upstreamStatus
						})
				)
			);
			const recipientEvent = event('/sign', CONSOLE_URL);
			Object.assign(recipientEvent.platform!, unresponsiveEdgePlatform());
			expect(await settleAfterDeadlines(outcome(load(recipientEvent)), 1)).toEqual({
				data: { branding }
			});
		}
	);

	it('sends every other page, including old operator links, to the console', async () => {
		for (const pathname of [
			'/',
			'/ja',
			'/envelopes/01900000-0000-7000-8000-000000000001',
			'/settings/api-keys',
			'/setup',
			'/invitations/accept',
			'/signed-out',
			'/no-such-page'
		]) {
			expect(await outcome(load(event(pathname, CONSOLE_URL)))).toEqual({ redirect: CONSOLE_URL });
		}
	});

	it('answers 503 for operator pages when no acceptable console URL is configured', async () => {
		for (const consoleUrl of [undefined, '', '   ', 'http://console.example.com/']) {
			expect(await outcome(load(event('/', consoleUrl)))).toEqual({ status: 503 });
		}
	});
});
