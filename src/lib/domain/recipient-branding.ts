import { assertWebhookHttpsUrl } from '$lib/security/webhook-url';

/**
 * Pure validation and normalization policy for OEM recipient-page branding
 * supplied by D6E Auth (`/api/v1/console/server-branding`).
 *
 * SignKit keeps no hardcoded list of OEM brands. The cloud holds the source of
 * truth and returns a plain brand name and optional logo URL for this server;
 * this module ensures only safe plain text and constrained image URLs can ever
 * reach recipient HTML pages.
 */

export const RECIPIENT_BRAND_NAME_MAX_LENGTH: number = 80;
export const RECIPIENT_LOGO_URL_MAX_LENGTH: number = 2048;

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Rejects control characters (Cc: CR/LF/TAB/NUL, U+0085), invisible format
 * characters (Cf: zero-width, BiDi marks/overrides/isolates, BOM), and Unicode
 * line/paragraph separators, which can hide or spoof displayed brand text.
 */
const DISALLOWED_TEXT_PATTERN: RegExp = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

export interface RecipientBranding {
	/** Display brand name for headers and titles, or null to use the default app name. */
	name: string | null;
	/** Validated logo image URL, or null when no logo should be rendered. */
	logoUrl: string | null;
}

export type ParseRecipientBrandingResult =
	{ ok: true; branding: RecipientBranding | null } | { ok: false };

/**
 * Validates and normalizes an OEM brand name. Returns null when blank, overly
 * long, or containing control or invisible format characters.
 */
export function parseRecipientBrandName(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	if (DISALLOWED_TEXT_PATTERN.test(value)) return null;
	const trimmed: string = value.trim();
	if (trimmed.length === 0 || trimmed.length > RECIPIENT_BRAND_NAME_MAX_LENGTH) {
		return null;
	}
	return trimmed;
}

/**
 * Validates and normalizes a logo image URL.
 *
 * `baseOrigin` is the operator-configured `D6E_AUTH_BASE_URL` origin. Accepts:
 * - A URL on `baseOrigin` itself, absolute or as a root-relative path starting
 *   with `/` (not `//`, no backslashes, no `..` path segments).
 * - An absolute `https:` URL whose host is a public DNS name on the default
 *   port, under the same host policy as webhook targets.
 * - An absolute `http:` URL for an exact loopback host, only when `baseOrigin`
 *   is itself a loopback host (local development).
 *
 * Rejects IP literals and internal hostnames, `javascript:`, `data:`, `blob:`,
 * other `http:`, protocol-relative URLs, credentials, fragments, control
 * characters, and values longer than {@link RECIPIENT_LOGO_URL_MAX_LENGTH}.
 */
export function parseRecipientLogoUrl(value: unknown, baseOrigin?: string): string | null {
	if (typeof value !== 'string') return null;
	if (DISALLOWED_TEXT_PATTERN.test(value) || value.includes('\\')) return null;
	const trimmed: string = value.trim();
	if (trimmed.length === 0 || trimmed.length > RECIPIENT_LOGO_URL_MAX_LENGTH) return null;
	if (trimmed.includes('#')) return null;

	const base: URL | null = parseLogoBase(baseOrigin);
	let parsed: URL;
	if (trimmed.startsWith('/')) {
		if (trimmed.startsWith('//') || base === null) return null;
		const pathOnly: string = trimmed.split('?', 1)[0] ?? '';
		if (hasTraversalSegment(pathOnly)) return null;
		let decodedPath: string;
		try {
			decodedPath = decodeURIComponent(pathOnly);
		} catch {
			return null;
		}
		if (decodedPath.includes('\\') || hasTraversalSegment(decodedPath)) return null;
		try {
			parsed = new URL(trimmed, base.origin);
		} catch {
			return null;
		}
		if (!isSameOrigin(parsed, base)) return null;
	} else {
		try {
			parsed = new URL(trimmed);
		} catch {
			return null;
		}
		if (!isAllowedLogoTarget(parsed, base)) return null;
	}

	if (
		parsed.username !== '' ||
		parsed.password !== '' ||
		parsed.hash !== '' ||
		parsed.href.length > RECIPIENT_LOGO_URL_MAX_LENGTH
	) {
		return null;
	}
	return parsed.href;
}

/**
 * Parses a JSON response body from `/api/v1/console/server-branding`.
 *
 * Distinguishes a valid "no custom branding" object (`{}` or null fields ->
 * `{ ok: true, branding: null }`) from a structurally invalid payload
 * (`{ ok: false }`) so callers can keep stale cached branding when the upstream
 * returns malformed data.
 */
export function parseRecipientBrandingPayload(
	payload: unknown,
	baseOrigin?: string
): ParseRecipientBrandingResult {
	if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
		return { ok: false };
	}
	const record = payload as Record<string, unknown>;
	const rawName: unknown = record.brandName;
	const rawLogoUrl: unknown = record.logoUrl;

	if (rawName !== undefined && rawName !== null && typeof rawName !== 'string') {
		return { ok: false };
	}
	if (rawLogoUrl !== undefined && rawLogoUrl !== null && typeof rawLogoUrl !== 'string') {
		return { ok: false };
	}

	const name: string | null = parseRecipientBrandName(rawName);
	const logoUrl: string | null = parseRecipientLogoUrl(rawLogoUrl, baseOrigin);
	if (name === null && logoUrl === null) {
		return { ok: true, branding: null };
	}
	return { ok: true, branding: { name, logoUrl } };
}

/** The D6E Auth origin as a URL, or null unless it is `https:` or loopback `http:`. */
function parseLogoBase(baseOrigin: string | undefined): URL | null {
	if (baseOrigin === undefined) return null;
	let base: URL;
	try {
		base = new URL(baseOrigin);
	} catch {
		return null;
	}
	if (base.protocol === 'https:') return base;
	return base.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(base.hostname) ? base : null;
}

function isAllowedLogoTarget(url: URL, base: URL | null): boolean {
	if (base !== null && isSameOrigin(url, base)) return true;
	if (url.protocol === 'http:') {
		return (
			base !== null && LOOPBACK_HOSTNAMES.has(base.hostname) && LOOPBACK_HOSTNAMES.has(url.hostname)
		);
	}
	try {
		assertWebhookHttpsUrl(url.href);
		return true;
	} catch {
		return false;
	}
}

/** Compares scheme and host rather than `origin`, which `blob:` URLs inherit. */
function isSameOrigin(url: URL, base: URL): boolean {
	return url.protocol === base.protocol && url.host === base.host;
}

function hasTraversalSegment(path: string): boolean {
	return path.split('/').some((segment: string): boolean => segment === '..');
}
