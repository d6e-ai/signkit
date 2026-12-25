import {
	parseRecipientBrandingPayload,
	type ParseRecipientBrandingResult,
	type RecipientBranding
} from '$lib/domain/recipient-branding';
import { resolveConsoleUrl } from './console-url';
import { serverClientCredentials, type ServerClientCredentials } from './d6e-auth';

/**
 * Resolves OEM branding (display name and logo image) for recipient pages from
 * D6E Auth (`GET {D6E_AUTH_BASE_URL}/api/v1/console/server-branding`).
 *
 * Design guarantees:
 * - Server-to-server only: recipient capability tokens, cookies, and envelope
 *   identifiers never leave this server, and recipient browsers load logos only
 *   from this server's same-origin `/branding/logo` endpoint so the strict
 *   `img-src 'self' data:` CSP remains intact.
 * - Authenticated as this registered SignKit server (`Basic client_id:secret`)
 *   for the branding metadata call only. Both fetches use `redirect: 'manual'`
 *   and treat any 3xx as a failure, so neither credentials nor requests ever
 *   reach a redirect target. (Cloudflare Workers rejects `redirect: 'error'`
 *   before sending the request.) Logo image fetches send no credentials.
 * - Bounded latency and memory: short timeouts on upstream fetches and on edge
 *   cache reads (an overdue read counts as a miss), capped response bodies, LRU
 *   caches storing plain data values only (never request-bound Promises, to
 *   stay safe on Cloudflare Workers), generation tracking so an in-flight
 *   refresh cannot repopulate caches after a 401/403 revocation, newest-wins
 *   writes so a slow request cannot undo a later one's result, and a short
 *   retry backoff so upstream outages and rejections do not add a request (and
 *   its latency) to every page load.
 * - Two-tier cache + stale-on-error fallback: fresh responses are served for
 *   5 minutes without network I/O. On transient upstream failure (timeout,
 *   network error, 5xx, malformed body), cached data up to 24 hours old is
 *   reused; otherwise it falls back cleanly to default (`null`) so signing
 *   never breaks even if `d6e.ai` is down.
 */

export const BRANDING_PATH: string = '/api/v1/console/server-branding';
export const BRANDING_LOGO_ROUTE_PATH: string = '/branding/logo';
export const BRANDING_TIMEOUT_MS: number = 1_500;
/**
 * Longest one edge cache read, lookup and body together, may hold up a
 * response. Far above a normal read, which stays inside one data center, and
 * well below the upstream timeout: past this point, asking upstream is the
 * better use of the visitor's time. Added to `BRANDING_TIMEOUT_MS` once for a
 * page and twice for the logo route, that is 2 and 4 seconds at worst.
 */
export const BRANDING_EDGE_CACHE_TIMEOUT_MS: number = 500;
export const MAX_BRANDING_RESPONSE_BYTES: number = 16 * 1024;
export const MAX_BRANDING_LOGO_BYTES: number = 256 * 1024;
export const BRANDING_FRESH_TTL_MS: number = 5 * 60 * 1000;
export const BRANDING_STALE_TTL_MS: number = 24 * 60 * 60 * 1000;
export const BRANDING_ERROR_RETRY_DELAY_MS: number = 30 * 1000;

const MAX_MEMORY_CACHE_ENTRIES: number = 8;
const EDGE_CACHE_ORIGIN: string = 'https://signkit-branding.cache.internal';
const EDGE_CACHED_AT_HEADER: string = 'x-signkit-cached-at';
/** Marks an edge record that remembers the upstream logo as removed (404/410). */
const EDGE_LOGO_ABSENT_HEADER: string = 'x-signkit-logo-absent';

const ALLOWED_LOGO_CONTENT_TYPES: ReadonlySet<string> = new Set([
	'image/png',
	'image/jpeg',
	'image/webp',
	'image/gif',
	'image/avif',
	'image/svg+xml'
]);

interface CachedBrandingRecord {
	branding: RecipientBranding | null;
	cachedAt: number;
	/** Suppresses repeated upstream fetches during a sustained outage or rejection. */
	retryAfter?: number;
}

export interface RecipientBrandingLogoAsset {
	bytes: Uint8Array;
	contentType: string;
}

export interface RecipientBrandingLogo extends RecipientBrandingLogoAsset {
	/** The `v` value of the page path that names this logo's upstream URL. */
	version: string;
}

interface CachedLogoRecord {
	asset: RecipientBrandingLogoAsset | null;
	cachedAt: number;
	retryAfter?: number;
}

const memoryCache: Map<string, CachedBrandingRecord> = new Map();
const memoryCacheGenerations: Map<string, number> = new Map();
const logoMemoryCache: Map<string, CachedLogoRecord> = new Map();

export interface ResolveRecipientBrandingContext {
	platform?: Readonly<App.Platform>;
	/** Clock injection for deterministic tests. */
	now?: () => number;
}

/**
 * Clears the process-local branding and logo caches. Intended for tests only.
 */
export function resetRecipientBrandingCacheForTests(): void {
	memoryCache.clear();
	memoryCacheGenerations.clear();
	logoMemoryCache.clear();
}

/**
 * Resolves the upstream OEM branding metadata, or `null` for default SignKit
 * branding. Never throws.
 */
export async function resolveRecipientBranding(
	context: ResolveRecipientBrandingContext = {}
): Promise<RecipientBranding | null> {
	if (resolveConsoleUrl(context.platform) === null) return null;
	const credentials: ServerClientCredentials | null = serverClientCredentials();
	if (credentials === null) return null;

	const nowMs: number = (context.now ?? Date.now)();
	const cacheKey: string = `${credentials.baseUrl}\0${credentials.clientId}`;
	// Captured with the memory read, before any await: a 401/403 seen by another
	// request from here on invalidates everything this one has read or will read.
	const startedGeneration: number = currentGeneration(cacheKey);

	const memoryEntry: CachedBrandingRecord | undefined = readLruEntry(memoryCache, cacheKey);
	if (memoryEntry !== undefined) {
		if (isFresh(memoryEntry.cachedAt, nowMs)) return memoryEntry.branding;
		if (isInRetryBackoff(memoryEntry.retryAfter, nowMs)) {
			return isStaleUsable(memoryEntry.cachedAt, nowMs) ? memoryEntry.branding : null;
		}
	}

	let staleCandidate: CachedBrandingRecord | null =
		memoryEntry !== undefined && isStaleUsable(memoryEntry.cachedAt, nowMs) ? memoryEntry : null;

	const edgeCache: Cache | null = resolveEdgeCache(context.platform);
	let edgeCacheRequest: Request | null = null;
	if (edgeCache !== null) {
		edgeCacheRequest = await buildEdgeCacheRequest('v1', cacheKey);
		const edgeEntry: CachedBrandingRecord | null = await readBrandingEdgeCache(
			edgeCache,
			edgeCacheRequest,
			credentials.baseUrl
		);
		if (currentGeneration(cacheKey) !== startedGeneration) return null;
		if (edgeEntry !== null) {
			if (isFresh(edgeEntry.cachedAt, nowMs)) {
				const concurrent: CachedBrandingRecord | undefined = readConcurrentEntry(
					memoryCache,
					cacheKey,
					memoryEntry
				);
				if (concurrent !== undefined && concurrent.cachedAt > edgeEntry.cachedAt) {
					return concurrent.branding;
				}
				writeLruEntry(memoryCache, cacheKey, edgeEntry);
				return edgeEntry.branding;
			}
			if (
				isStaleUsable(edgeEntry.cachedAt, nowMs) &&
				(staleCandidate === null || edgeEntry.cachedAt > staleCandidate.cachedAt)
			) {
				staleCandidate = edgeEntry;
			}
		}
	}

	const outcome: FetchBrandingOutcome = await fetchBrandingFromCloud(credentials);

	if (outcome.kind === 'unauthorized') {
		memoryCacheGenerations.set(cacheKey, currentGeneration(cacheKey) + 1);
		// Replace the revoked branding with the default, and hold off the next
		// attempt so a rejected client does not send one request per page view.
		writeLruEntry(memoryCache, cacheKey, defaultBrandingBackoffRecord(nowMs));
		if (edgeCache !== null && edgeCacheRequest !== null) {
			scheduleEdgeCacheDelete(context.platform, edgeCache, edgeCacheRequest);
		}
		return null;
	}

	// If a concurrent request observed a 401/403 while this one was in flight, do
	// not serve or cache the superseded result, nor the stale copy read before it.
	if (currentGeneration(cacheKey) !== startedGeneration) return null;
	const concurrent: CachedBrandingRecord | undefined = readConcurrentEntry(
		memoryCache,
		cacheKey,
		memoryEntry
	);

	if (outcome.kind === 'ok') {
		// A request that started later already stored its answer: keep the newer one.
		if (concurrent !== undefined && concurrent.cachedAt > nowMs) return concurrent.branding;
		const freshRecord: CachedBrandingRecord = { branding: outcome.branding, cachedAt: nowMs };
		writeLruEntry(memoryCache, cacheKey, freshRecord);
		if (edgeCache !== null && edgeCacheRequest !== null) {
			scheduleBrandingEdgeCacheWrite(context.platform, edgeCache, edgeCacheRequest, freshRecord);
		}
		return outcome.branding;
	}

	// This request failed, but another one stored something newer meanwhile.
	if (concurrent !== undefined && isNewerThan(concurrent, staleCandidate)) {
		return concurrent.branding;
	}

	// Transient outage: record a short retry backoff so subsequent page loads
	// serve stale branding (or default) without hitting the timeout every time.
	const backoffRecord: CachedBrandingRecord =
		staleCandidate !== null
			? {
					branding: staleCandidate.branding,
					cachedAt: staleCandidate.cachedAt,
					retryAfter: nowMs + BRANDING_ERROR_RETRY_DELAY_MS
				}
			: defaultBrandingBackoffRecord(nowMs);
	writeLruEntry(memoryCache, cacheKey, backoffRecord);
	return staleCandidate?.branding ?? null;
}

/** Default branding that is never fresh or stale-usable, only a retry backoff. */
function defaultBrandingBackoffRecord(nowMs: number): CachedBrandingRecord {
	return {
		branding: null,
		cachedAt: nowMs - BRANDING_STALE_TTL_MS - 1,
		retryAfter: nowMs + BRANDING_ERROR_RETRY_DELAY_MS
	};
}

/**
 * Resolves OEM branding shaped for recipient HTML pages: any valid upstream
 * logo URL is mapped to this server's same-origin `/branding/logo?v=<hash>`
 * proxy path so browsers stay within `img-src 'self' data:` and never contact
 * external hosts directly.
 */
export async function resolveRecipientBrandingForPage(
	context: ResolveRecipientBrandingContext = {}
): Promise<RecipientBranding | null> {
	const branding: RecipientBranding | null = await resolveRecipientBranding(context);
	if (branding === null) return null;
	const logoUrl: string | null =
		branding.logoUrl === null ? null : await buildSameOriginLogoPath(branding.logoUrl);
	return { name: branding.name, logoUrl };
}

/**
 * Resolves the proxied OEM logo image bytes for `GET /branding/logo`.
 * Returns `null` when no logo is configured or the upstream asset cannot be
 * served safely.
 */
export async function resolveRecipientBrandingLogo(
	context: ResolveRecipientBrandingContext = {}
): Promise<RecipientBrandingLogo | null> {
	const branding: RecipientBranding | null = await resolveRecipientBranding(context);
	if (branding === null || branding.logoUrl === null) return null;
	const [asset, version]: [RecipientBrandingLogoAsset | null, string] = await Promise.all([
		resolveLogoAsset(context, branding.logoUrl),
		buildLogoVersion(branding.logoUrl)
	]);
	return asset === null ? null : { ...asset, version };
}

async function resolveLogoAsset(
	context: ResolveRecipientBrandingContext,
	logoUrl: string
): Promise<RecipientBrandingLogoAsset | null> {
	const nowMs: number = (context.now ?? Date.now)();

	const memoryEntry: CachedLogoRecord | undefined = readLruEntry(logoMemoryCache, logoUrl);
	if (memoryEntry !== undefined) {
		if (isFresh(memoryEntry.cachedAt, nowMs)) return memoryEntry.asset;
		if (isInRetryBackoff(memoryEntry.retryAfter, nowMs)) {
			return isStaleUsable(memoryEntry.cachedAt, nowMs) ? memoryEntry.asset : null;
		}
	}

	let staleCandidate: CachedLogoRecord | null =
		memoryEntry !== undefined && isStaleUsable(memoryEntry.cachedAt, nowMs) ? memoryEntry : null;

	const edgeCache: Cache | null = resolveEdgeCache(context.platform);
	let edgeCacheRequest: Request | null = null;
	if (edgeCache !== null) {
		edgeCacheRequest = await buildEdgeCacheRequest('logo-v1', logoUrl);
		const edgeEntry: CachedLogoRecord | null = await readLogoEdgeCache(edgeCache, edgeCacheRequest);
		if (edgeEntry !== null) {
			if (isFresh(edgeEntry.cachedAt, nowMs)) {
				const concurrent: CachedLogoRecord | undefined = readConcurrentEntry(
					logoMemoryCache,
					logoUrl,
					memoryEntry
				);
				if (concurrent !== undefined && concurrent.cachedAt > edgeEntry.cachedAt) {
					return concurrent.asset;
				}
				writeLruEntry(logoMemoryCache, logoUrl, edgeEntry);
				return edgeEntry.asset;
			}
			if (
				isStaleUsable(edgeEntry.cachedAt, nowMs) &&
				(staleCandidate === null || edgeEntry.cachedAt > staleCandidate.cachedAt)
			) {
				staleCandidate = edgeEntry;
			}
		}
	}

	const outcome: FetchLogoOutcome = await fetchLogoFromUpstream(logoUrl);
	const concurrent: CachedLogoRecord | undefined = readConcurrentEntry(
		logoMemoryCache,
		logoUrl,
		memoryEntry
	);
	if (outcome.kind === 'ok') {
		// A request that started later already stored its answer (for example, that
		// the logo was removed): keep the newer one in both caches.
		if (concurrent !== undefined && concurrent.cachedAt > nowMs) return concurrent.asset;
		const freshRecord: CachedLogoRecord = { asset: outcome.asset, cachedAt: nowMs };
		writeLruEntry(logoMemoryCache, logoUrl, freshRecord);
		if (edgeCache !== null && edgeCacheRequest !== null) {
			// A removed logo (404/410) overwrites the cached image, so another isolate
			// cannot revive it as a stale fallback during a later outage.
			scheduleLogoEdgeCacheWrite(context.platform, edgeCache, edgeCacheRequest, freshRecord);
		}
		return outcome.asset;
	}

	// This request failed, but another one stored something newer meanwhile.
	if (concurrent !== undefined && isNewerThan(concurrent, staleCandidate)) {
		return concurrent.asset;
	}

	const backoffRecord: CachedLogoRecord =
		staleCandidate !== null
			? {
					asset: staleCandidate.asset,
					cachedAt: staleCandidate.cachedAt,
					retryAfter: nowMs + BRANDING_ERROR_RETRY_DELAY_MS
				}
			: {
					asset: null,
					cachedAt: nowMs - BRANDING_STALE_TTL_MS - 1,
					retryAfter: nowMs + BRANDING_ERROR_RETRY_DELAY_MS
				};
	writeLruEntry(logoMemoryCache, logoUrl, backoffRecord);
	return staleCandidate?.asset ?? null;
}

export async function buildSameOriginLogoPath(upstreamLogoUrl: string): Promise<string> {
	return `${BRANDING_LOGO_ROUTE_PATH}?v=${await buildLogoVersion(upstreamLogoUrl)}`;
}

async function buildLogoVersion(upstreamLogoUrl: string): Promise<string> {
	return (await sha256Hex(upstreamLogoUrl)).slice(0, 16);
}

type FetchBrandingOutcome =
	| { kind: 'ok'; branding: RecipientBranding | null }
	| { kind: 'unauthorized' }
	| { kind: 'transient_error' };

type FetchLogoOutcome =
	{ kind: 'ok'; asset: RecipientBrandingLogoAsset | null } | { kind: 'transient_error' };

async function fetchBrandingFromCloud(
	credentials: ServerClientCredentials
): Promise<FetchBrandingOutcome> {
	try {
		const response: Response = await fetch(`${credentials.baseUrl}${BRANDING_PATH}`, {
			method: 'GET',
			headers: {
				authorization: basicAuthorization(credentials),
				accept: 'application/json'
			},
			// The client secret must never follow a redirect: a 3xx is returned as is
			// and handled as a failure below.
			redirect: 'manual',
			signal: AbortSignal.timeout(BRANDING_TIMEOUT_MS)
		});

		if (response.status === 204 || response.status === 404) {
			await response.body?.cancel().catch((): void => undefined);
			return { kind: 'ok', branding: null };
		}

		if (response.status === 401 || response.status === 403) {
			await response.body?.cancel().catch((): void => undefined);
			console.warn(
				JSON.stringify({ event: 'recipient_branding_fetch_failed', status: response.status })
			);
			return { kind: 'unauthorized' };
		}

		if (!response.ok) {
			await response.body?.cancel().catch((): void => undefined);
			console.warn(
				JSON.stringify({ event: 'recipient_branding_fetch_failed', status: response.status })
			);
			return { kind: 'transient_error' };
		}

		const rawBytes: Uint8Array | null = await readBoundedBytes(
			response,
			MAX_BRANDING_RESPONSE_BYTES
		);
		if (rawBytes === null) {
			console.warn(
				JSON.stringify({ event: 'recipient_branding_fetch_failed', reason: 'response_too_large' })
			);
			return { kind: 'transient_error' };
		}

		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(new TextDecoder().decode(rawBytes));
		} catch {
			console.warn(
				JSON.stringify({ event: 'recipient_branding_fetch_failed', reason: 'invalid_json' })
			);
			return { kind: 'transient_error' };
		}

		const validated: ParseRecipientBrandingResult = parseRecipientBrandingPayload(
			parsedJson,
			credentials.baseUrl
		);
		if (!validated.ok) {
			console.warn(
				JSON.stringify({ event: 'recipient_branding_fetch_failed', reason: 'invalid_payload' })
			);
			return { kind: 'transient_error' };
		}

		return { kind: 'ok', branding: validated.branding };
	} catch (error: unknown) {
		console.warn(
			JSON.stringify({
				event: 'recipient_branding_fetch_failed',
				reason: error instanceof Error ? error.name : 'unknown_error'
			})
		);
		return { kind: 'transient_error' };
	}
}

async function fetchLogoFromUpstream(logoUrl: string): Promise<FetchLogoOutcome> {
	try {
		const response: Response = await fetch(logoUrl, {
			method: 'GET',
			headers: {
				accept: 'image/avif,image/webp,image/png,image/jpeg,image/svg+xml,image/gif'
			},
			// Never send credentials and never follow redirects to untrusted targets:
			// a 3xx is returned as is and handled as a failure below.
			redirect: 'manual',
			signal: AbortSignal.timeout(BRANDING_TIMEOUT_MS)
		});

		if (response.status === 404 || response.status === 410) {
			await response.body?.cancel().catch((): void => undefined);
			return { kind: 'ok', asset: null };
		}

		if (!response.ok) {
			await response.body?.cancel().catch((): void => undefined);
			console.warn(
				JSON.stringify({ event: 'recipient_branding_logo_fetch_failed', status: response.status })
			);
			return { kind: 'transient_error' };
		}

		const contentType: string | null = normalizeAllowedLogoContentType(
			response.headers.get('content-type')
		);
		if (contentType === null) {
			await response.body?.cancel().catch((): void => undefined);
			console.warn(
				JSON.stringify({
					event: 'recipient_branding_logo_fetch_failed',
					reason: 'unsupported_content_type'
				})
			);
			return { kind: 'transient_error' };
		}

		const bytes: Uint8Array | null = await readBoundedBytes(response, MAX_BRANDING_LOGO_BYTES);
		if (bytes === null || bytes.byteLength === 0) {
			console.warn(
				JSON.stringify({
					event: 'recipient_branding_logo_fetch_failed',
					reason: bytes === null ? 'response_too_large' : 'empty_response'
				})
			);
			return { kind: 'transient_error' };
		}

		return { kind: 'ok', asset: { bytes, contentType } };
	} catch (error: unknown) {
		console.warn(
			JSON.stringify({
				event: 'recipient_branding_logo_fetch_failed',
				reason: error instanceof Error ? error.name : 'unknown_error'
			})
		);
		return { kind: 'transient_error' };
	}
}

function normalizeAllowedLogoContentType(raw: string | null): string | null {
	if (raw === null) return null;
	const mimeType: string = (raw.split(';', 1)[0] ?? '').trim().toLowerCase();
	return ALLOWED_LOGO_CONTENT_TYPES.has(mimeType) ? mimeType : null;
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
	const contentLengthHeader: string | null = response.headers.get('content-length');
	if (contentLengthHeader !== null) {
		const declaredLength: number = Number(contentLengthHeader);
		if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
			await response.body?.cancel().catch((): void => undefined);
			return null;
		}
	}

	const body: ReadableStream<Uint8Array> | null = response.body;
	if (body === null) {
		const buffer: ArrayBuffer = await response.arrayBuffer();
		return buffer.byteLength <= maxBytes ? new Uint8Array(buffer) : null;
	}

	const reader: ReadableStreamDefaultReader<Uint8Array> = body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes: number = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value === undefined) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel().catch((): void => undefined);
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const combined: Uint8Array = new Uint8Array(totalBytes);
	let offset: number = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return combined;
}

function basicAuthorization(credentials: ServerClientCredentials): string {
	const bytes: Uint8Array = new TextEncoder().encode(
		`${credentials.clientId}:${credentials.clientSecret}`
	);
	let binary: string = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return `Basic ${btoa(binary)}`;
}

function currentGeneration(cacheKey: string): number {
	return memoryCacheGenerations.get(cacheKey) ?? 0;
}

function isFresh(cachedAt: number, nowMs: number): boolean {
	return nowMs >= cachedAt && nowMs - cachedAt < BRANDING_FRESH_TTL_MS;
}

function isStaleUsable(cachedAt: number, nowMs: number): boolean {
	return nowMs >= cachedAt && nowMs - cachedAt < BRANDING_STALE_TTL_MS;
}

function isInRetryBackoff(retryAfter: number | undefined, nowMs: number): boolean {
	return retryAfter !== undefined && nowMs < retryAfter;
}

function isNewerThan(record: { cachedAt: number }, other: { cachedAt: number } | null): boolean {
	return other === null || record.cachedAt > other.cachedAt;
}

/**
 * The record another request stored in memory while this one awaited I/O, or
 * undefined when the entry is still the one this request started with.
 */
function readConcurrentEntry<T>(
	cache: Map<string, T>,
	cacheKey: string,
	initial: T | undefined
): T | undefined {
	const latest: T | undefined = cache.get(cacheKey);
	return latest === initial ? undefined : latest;
}

function readLruEntry<T>(cache: Map<string, T>, cacheKey: string): T | undefined {
	const existing: T | undefined = cache.get(cacheKey);
	if (existing === undefined) return undefined;
	cache.delete(cacheKey);
	cache.set(cacheKey, existing);
	return existing;
}

function writeLruEntry<T>(cache: Map<string, T>, cacheKey: string, record: T): void {
	cache.delete(cacheKey);
	cache.set(cacheKey, record);
	if (cache.size > MAX_MEMORY_CACHE_ENTRIES) {
		const oldestKey: string | undefined = cache.keys().next().value;
		if (oldestKey !== undefined) cache.delete(oldestKey);
	}
}

function resolveEdgeCache(platform: Readonly<App.Platform> | undefined): Cache | null {
	const cachesObject = platform?.caches as (CacheStorage & { default?: Cache }) | undefined;
	return cachesObject?.default ?? null;
}

async function sha256Hex(value: string): Promise<string> {
	const digest: ArrayBuffer = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(value)
	);
	return Array.from(new Uint8Array(digest), (byte: number): string =>
		byte.toString(16).padStart(2, '0')
	).join('');
}

async function buildEdgeCacheRequest(namespace: string, cacheKey: string): Promise<Request> {
	const hex: string = await sha256Hex(cacheKey);
	return new Request(`${EDGE_CACHE_ORIGIN}/${namespace}/${hex}`, { method: 'GET' });
}

async function readBrandingEdgeCache(
	cache: Cache,
	request: Request,
	baseOrigin: string
): Promise<CachedBrandingRecord | null> {
	return readEdgeCache(
		'recipient_branding_edge_cache_timeout',
		cache,
		request,
		async (response: Response): Promise<CachedBrandingRecord | null> => {
			const parsed: unknown = await response.json();
			if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
			const record = parsed as Record<string, unknown>;
			if (typeof record.cachedAt !== 'number' || !Number.isFinite(record.cachedAt)) return null;
			if (record.branding === null) {
				return { branding: null, cachedAt: record.cachedAt };
			}
			if (typeof record.branding !== 'object' || Array.isArray(record.branding)) return null;
			const storedBranding = record.branding as Record<string, unknown>;
			const validated: ParseRecipientBrandingResult = parseRecipientBrandingPayload(
				{
					brandName: storedBranding.name,
					logoUrl: storedBranding.logoUrl
				},
				baseOrigin
			);
			if (!validated.ok) return null;
			return { branding: validated.branding, cachedAt: record.cachedAt };
		}
	);
}

async function readLogoEdgeCache(cache: Cache, request: Request): Promise<CachedLogoRecord | null> {
	return readEdgeCache(
		'recipient_branding_logo_edge_cache_timeout',
		cache,
		request,
		async (response: Response): Promise<CachedLogoRecord | null> => {
			const cachedAtRaw: string | null = response.headers.get(EDGE_CACHED_AT_HEADER);
			const cachedAt: number = cachedAtRaw === null ? Number.NaN : Number(cachedAtRaw);
			if (!Number.isFinite(cachedAt)) return null;
			if (response.headers.has(EDGE_LOGO_ABSENT_HEADER)) {
				// The headers are the whole record, so a slow body must not hide a removal.
				void response.body?.cancel().catch((): void => undefined);
				return { asset: null, cachedAt };
			}
			const contentType: string | null = normalizeAllowedLogoContentType(
				response.headers.get('content-type')
			);
			if (contentType === null) return null;
			const bytes: Uint8Array | null = await readBoundedBytes(response, MAX_BRANDING_LOGO_BYTES);
			if (bytes === null || bytes.byteLength === 0) return null;
			return { asset: { bytes, contentType }, cachedAt };
		}
	);
}

/**
 * Runs one edge cache read, from the lookup to the last body byte. A read that
 * fails, or is not done within `BRANDING_EDGE_CACHE_TIMEOUT_MS`, is a miss.
 *
 * The Cache API accepts neither a timeout nor an abort signal, so an overdue
 * read is left to the runtime, which drops it when the request ends. Whatever
 * it still delivers is discarded here and never reaches the memory cache, so it
 * cannot replace a newer record.
 */
async function readEdgeCache<T>(
	timeoutEvent: string,
	cache: Cache,
	request: Request,
	decode: (response: Response) => Promise<T | null>
): Promise<T | null> {
	let overdue: boolean = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline: Promise<null> = new Promise<null>((resolve): void => {
		timer = setTimeout((): void => {
			overdue = true;
			console.warn(JSON.stringify({ event: timeoutEvent }));
			resolve(null);
		}, BRANDING_EDGE_CACHE_TIMEOUT_MS);
	});
	const read = async (): Promise<T | null> => {
		const response: Response | undefined = await cache.match(request);
		if (response === undefined) return null;
		if (overdue) {
			// Nobody reads this body any more: free it instead of buffering it.
			await response.body?.cancel();
			return null;
		}
		return decode(response);
	};
	try {
		// The race also handles a rejection that arrives after the deadline.
		return await Promise.race([read(), deadline]);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

function scheduleBrandingEdgeCacheWrite(
	platform: Readonly<App.Platform> | undefined,
	cache: Cache,
	request: Request,
	record: CachedBrandingRecord
): void {
	const maxAgeSeconds: number = Math.floor(BRANDING_STALE_TTL_MS / 1000);
	const response: Response = new Response(JSON.stringify(record), {
		headers: {
			'content-type': 'application/json; charset=utf-8',
			'cache-control': `public, max-age=${maxAgeSeconds}`
		}
	});
	scheduleBackgroundWork(
		platform,
		cache.put(request, response).catch((): void => undefined)
	);
}

function scheduleLogoEdgeCacheWrite(
	platform: Readonly<App.Platform> | undefined,
	cache: Cache,
	request: Request,
	record: CachedLogoRecord
): void {
	const maxAgeSeconds: number = Math.floor(BRANDING_STALE_TTL_MS / 1000);
	const headers: Headers = new Headers({
		'cache-control': `public, max-age=${maxAgeSeconds}`,
		[EDGE_CACHED_AT_HEADER]: String(record.cachedAt)
	});
	let body: Uint8Array<ArrayBuffer> | null = null;
	if (record.asset === null) {
		headers.set(EDGE_LOGO_ABSENT_HEADER, '1');
	} else {
		headers.set('content-type', record.asset.contentType);
		body = new Uint8Array(record.asset.bytes.byteLength);
		body.set(record.asset.bytes);
	}
	const response: Response = new Response(body, { headers });
	scheduleBackgroundWork(
		platform,
		cache.put(request, response).catch((): void => undefined)
	);
}

function scheduleEdgeCacheDelete(
	platform: Readonly<App.Platform> | undefined,
	cache: Cache,
	request: Request
): void {
	scheduleBackgroundWork(
		platform,
		cache.delete(request).catch((): void => undefined)
	);
}

function scheduleBackgroundWork(
	platform: Readonly<App.Platform> | undefined,
	work: Promise<unknown>
): void {
	const waitUntil = platform?.context?.waitUntil;
	if (waitUntil !== undefined) {
		waitUntil.call(platform?.context, work);
	}
}
