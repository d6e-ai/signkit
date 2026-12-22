/**
 * The d6e console brand an invitation was made in (`brand`): the path segment
 * the console is served under on its host, such as `console` for
 * `/signkit/console`. A partner's console has its own segment.
 *
 * This server keeps no list of brands. It checks only the shape, stores the
 * value with the invitation's outbox row, and forwards it in the invitation's
 * note to D6E Auth, which links that brand's console in its email and treats a
 * brand it does not know as its standard console. Without a brand the note is
 * exactly what it was before brands existed.
 */

/** Longest accepted brand. */
export const CONSOLE_BRAND_MAX_LENGTH: number = 40;

/**
 * Lowercase ASCII letters, digits, and hyphens, starting and ending with a
 * letter or digit, 1 to {@link CONSOLE_BRAND_MAX_LENGTH} characters: safe as a
 * URL path segment and as a JSON string without escaping.
 */
export const CONSOLE_BRAND_PATTERN: RegExp = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export function isConsoleBrand(value: unknown): value is string {
	return typeof value === 'string' && CONSOLE_BRAND_PATTERN.test(value);
}
