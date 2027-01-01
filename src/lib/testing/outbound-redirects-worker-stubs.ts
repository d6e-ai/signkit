/** Stands in for `$env/dynamic/private` and `node:dns/promises` in the test Worker. */
export { env } from 'cloudflare:workers';

/** Always fails, so hostnames are resolved over DNS-over-HTTPS. */
export async function lookup(): Promise<never> {
	throw new Error('dns unavailable');
}
