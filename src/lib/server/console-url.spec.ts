import { describe, expect, it } from 'vitest';
import { parseConsoleUrl } from './console-url';

describe('parseConsoleUrl', () => {
	it('accepts https URLs', () => {
		expect(parseConsoleUrl('https://www.d6e.ai/signkit/console')).toBe(
			'https://www.d6e.ai/signkit/console'
		);
	});

	it('accepts http only for an exact loopback host, like create-signkit and the console origins', () => {
		expect(parseConsoleUrl('http://localhost:5173/signkit/console')).toBe(
			'http://localhost:5173/signkit/console'
		);
		expect(parseConsoleUrl('http://127.0.0.1:5173/')).toBe('http://127.0.0.1:5173/');
		expect(parseConsoleUrl('http://[::1]:5173/')).toBe('http://[::1]:5173/');
		expect(parseConsoleUrl('http://console.example.com/')).toBeNull();
		expect(parseConsoleUrl('http://localhost.example.com/')).toBeNull();
	});

	it('refuses other schemes, credentials, fragments, and unparsable values', () => {
		expect(parseConsoleUrl('javascript:alert(1)')).toBeNull();
		expect(parseConsoleUrl('ftp://www.d6e.ai/')).toBeNull();
		expect(parseConsoleUrl('https://user:pass@www.d6e.ai/')).toBeNull();
		expect(parseConsoleUrl('https://www.d6e.ai/#x')).toBeNull();
		expect(parseConsoleUrl('not a url')).toBeNull();
		expect(parseConsoleUrl(`https://www.d6e.ai/${'a'.repeat(2048)}`)).toBeNull();
	});
});
