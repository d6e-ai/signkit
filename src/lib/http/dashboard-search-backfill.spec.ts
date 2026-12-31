import type { RequestEvent } from '@sveltejs/kit';
import { describe, expect, it, vi } from 'vitest';
import { createDashboardSearchBackfillHandler } from './dashboard-search-backfill';

const PATHNAME: string = '/api/v1/system/dashboard-search/backfill';
const SECRET: string = 'delivery-worker-secret-0123456789abcdef';

function event(authorization?: string): RequestEvent {
	const headers: HeadersInit = authorization === undefined ? {} : { authorization };
	return {
		request: new Request(`https://signkit.example${PATHNAME}`, { method: 'POST', headers }),
		url: new URL(`https://signkit.example${PATHNAME}`),
		platform: undefined
	} as unknown as RequestEvent;
}

describe('POST /api/v1/system/dashboard-search/backfill', () => {
	it('rejects missing or invalid delivery-worker credentials with 401', async () => {
		const backfill = vi.fn();
		const handler = createDashboardSearchBackfillHandler(
			() => ({ backfill }),
			() => SECRET
		);
		expect((await handler(event())).status).toBe(401);
		expect((await handler(event('Bearer wrong-secret'))).status).toBe(401);
		expect(backfill).not.toHaveBeenCalled();
	});

	it('returns 503 when the worker secret or durable store is unavailable', async () => {
		const noSecret = createDashboardSearchBackfillHandler(
			() => ({ backfill: vi.fn() }),
			() => null
		);
		expect((await noSecret(event(`Bearer ${SECRET}`))).status).toBe(503);

		const noStore = createDashboardSearchBackfillHandler(
			() => null,
			() => SECRET
		);
		expect((await noStore(event(`Bearer ${SECRET}`))).status).toBe(503);
	});

	it('runs one bounded backfill batch and returns non-cacheable observed counts', async () => {
		const logSpy = vi.spyOn(console, 'log').mockImplementation((): void => undefined);
		const backfill = vi.fn().mockResolvedValue({
			scanned: 3,
			succeeded: 3,
			envelopesUpdated: 2,
			recipientsUpdated: 1,
			hasMore: false
		});
		const handler = createDashboardSearchBackfillHandler(
			() => ({ backfill }),
			() => SECRET
		);

		const response = await handler(event(`Bearer ${SECRET}`));
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('x-signkit-maintenance-batch-observed')).toBe('1');
		await expect(response.json()).resolves.toEqual({
			scanned: 3,
			succeeded: 3,
			envelopesUpdated: 2,
			recipientsUpdated: 1,
			hasMore: false
		});
		expect(backfill).toHaveBeenCalledWith({ batchSize: 100 });
		logSpy.mockRestore();
	});
});
