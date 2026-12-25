import { expect, vi } from 'vitest';
import { BRANDING_EDGE_CACHE_TIMEOUT_MS } from './recipient-branding';

const REAL_TIME_LIMIT_MS: number = 2_000;

export function never(): Promise<never> {
	return new Promise<never>((): void => undefined);
}

/** An edge cache on which no operation, read or write, is ever answered. */
export function unresponsiveEdgePlatform(): Pick<App.Platform, 'caches' | 'ctx'> {
	return {
		caches: { default: { match: never, put: never, delete: never } },
		ctx: { waitUntil: (): void => undefined }
	} as unknown as Pick<App.Platform, 'caches' | 'ctx'>;
}

/**
 * Puts `setTimeout` under test control and collects the logged events. Hashing
 * and streams stay on real time. Call `vi.useRealTimers()` after the test.
 */
export function useDeadlineClock(): { events: () => unknown[] } {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	const warn = vi.spyOn(console, 'warn').mockImplementation((): void => undefined);
	return {
		events: (): unknown[] =>
			warn.mock.calls.map(([line]): unknown => JSON.parse(String(line)).event)
	};
}

/** Waits in real time, so that the test clock does not move. */
export async function until(condition: () => boolean): Promise<void> {
	const giveUpAt: number = performance.now() + REAL_TIME_LIMIT_MS;
	while (!condition()) {
		if (performance.now() > giveUpAt) expect.fail('The awaited condition never came true.');
		await new Promise<void>((resolve): void => void setImmediate(resolve));
	}
}

/** Asserts that exactly this many deadlines, one after the other, hold up the work. */
export async function settleAfterDeadlines<T>(work: Promise<T>, deadlines: number): Promise<T> {
	let settled: boolean = false;
	const markSettled = (): void => {
		settled = true;
	};
	work.then(markSettled, markSettled);
	for (let deadline: number = 0; deadline < deadlines; deadline += 1) {
		await until((): boolean => vi.getTimerCount() === 1);
		await vi.advanceTimersByTimeAsync(BRANDING_EDGE_CACHE_TIMEOUT_MS - 1);
		expect(settled).toBe(false);
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
	}
	await until((): boolean => settled);
	expect(vi.getTimerCount()).toBe(0);
	return work;
}
