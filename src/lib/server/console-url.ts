import { env } from '$env/dynamic/private';

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Accepts only an absolute https URL, or http for an exact loopback host
 * during local development (the same rule as `SIGNKIT_CONSOLE_ORIGINS` and
 * create-signkit's `--console-url`), without credentials or fragment, so a
 * misconfigured value can never send a browser to another scheme or carry a
 * secret. Returns the normalized URL, or null when the value is not
 * acceptable.
 */
export function parseConsoleUrl(value: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return null;
	}
	const secure: boolean = parsed.protocol === 'https:';
	const loopbackHttp: boolean =
		parsed.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(parsed.hostname);
	if (
		(!secure && !loopbackHttp) ||
		parsed.username !== '' ||
		parsed.password !== '' ||
		parsed.hash !== '' ||
		parsed.href.length > 2048
	) {
		return null;
	}
	return parsed.href;
}

/**
 * The d6e console that lists this server (`SIGNKIT_CONSOLE_URL`), read from
 * the Worker environment first, then the process environment. Returns the
 * normalized URL, or null when unset, blank, or unacceptable: a server without
 * one is not registered with a console and cannot be operated.
 */
export function resolveConsoleUrl(platform?: Readonly<App.Platform>): string | null {
	const raw: string | undefined = platform?.env?.SIGNKIT_CONSOLE_URL ?? env.SIGNKIT_CONSOLE_URL;
	const trimmed: string = raw?.trim() ?? '';
	if (trimmed.length === 0) return null;
	return parseConsoleUrl(trimmed);
}
