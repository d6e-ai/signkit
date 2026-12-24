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
 * Rejects ASCII control characters (including CR/LF/TAB/NUL) and Unicode BiDi
 * override/isolate controls that can spoof displayed brand text.
 */
// eslint-disable-next-line no-control-regex
const DISALLOWED_TEXT_CONTROL_PATTERN: RegExp = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;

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
 * long, or containing control characters.
 */
export function parseRecipientBrandName(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	if (DISALLOWED_TEXT_CONTROL_PATTERN.test(value)) return null;
	const trimmed: string = value.trim();
	if (trimmed.length === 0 || trimmed.length > RECIPIENT_BRAND_NAME_MAX_LENGTH) {
		return null;
	}
	return trimmed;
}

/**
 * Validates and normalizes a logo image URL.
 *
 * Accepts:
 * - An absolute `https:` URL (or `http:` only for an exact loopback host in
 *   local development), with no credentials or fragment.
 * - A root-relative path starting with `/` (not `//`, no backslashes, no `..`
 *   path segments) when `baseOrigin` is a valid origin, resolved against that
 *   origin and verified to stay on the same origin.
 *
 * Rejects `javascript:`, `data:`, `blob:`, non-loopback `http:`, protocol-
 * relative URLs, credentials, fragments, control characters, and values longer
 * than {@link RECIPIENT_LOGO_URL_MAX_LENGTH}.
 */
export function parseRecipientLogoUrl(value: unknown, baseOrigin?: string): string | null {
	if (typeof value !== 'string') return null;
	if (DISALLOWED_TEXT_CONTROL_PATTERN.test(value) || value.includes('\\')) return null;
	const trimmed: string = value.trim();
	if (trimmed.length === 0 || trimmed.length > RECIPIENT_LOGO_URL_MAX_LENGTH) return null;
	if (trimmed.includes('#')) return null;

	let parsed: URL;
	if (trimmed.startsWith('/')) {
		if (trimmed.startsWith('//') || baseOrigin === undefined) return null;
		let base: URL;
		try {
			base = new URL(baseOrigin);
		} catch {
			return null;
		}
		if (!isAllowedLogoOrigin(base)) return null;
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
		if (parsed.origin !== base.origin) return null;
	} else {
		try {
			parsed = new URL(trimmed);
		} catch {
			return null;
		}
		if (!isAllowedLogoOrigin(parsed)) return null;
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

function isAllowedLogoOrigin(url: URL): boolean {
	if (url.protocol === 'https:') return true;
	return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname);
}

function hasTraversalSegment(path: string): boolean {
	return path.split('/').some((segment: string): boolean => segment === '..');
}
