import { describe, expect, it } from 'vitest';
import {
	parseRecipientBrandingPayload,
	parseRecipientBrandName,
	parseRecipientLogoUrl,
	RECIPIENT_BRAND_NAME_MAX_LENGTH,
	RECIPIENT_LOGO_URL_MAX_LENGTH
} from './recipient-branding';

describe('parseRecipientBrandName', () => {
	it('accepts trimmed plain-text brand names within the length bound', () => {
		expect(parseRecipientBrandName('  パートナー電子契約  ')).toBe('パートナー電子契約');
		expect(parseRecipientBrandName('A'.repeat(RECIPIENT_BRAND_NAME_MAX_LENGTH))).toBe(
			'A'.repeat(RECIPIENT_BRAND_NAME_MAX_LENGTH)
		);
	});

	it('rejects empty, overly long, non-string, control, and invisible format values', () => {
		for (const value of [
			undefined,
			null,
			42,
			'',
			'   ',
			'A'.repeat(RECIPIENT_BRAND_NAME_MAX_LENGTH + 1),
			'Brand\nName',
			'Brand\rName',
			'Brand\tName',
			'Brand\u0000Name',
			'Brand\u0085Name',
			'Brand\u00adName',
			'Brand\u200bName',
			'Brand\u200eName',
			'Brand\u2028Name',
			'Brand\u2029Name',
			'Brand\u202eName',
			'Brand\u2066Name',
			'\ufeffBrand',
			'\u200b'
		]) {
			expect(parseRecipientBrandName(value), JSON.stringify(value)).toBeNull();
		}
	});
});

describe('parseRecipientLogoUrl', () => {
	it('accepts absolute HTTPS URLs on public hosts', () => {
		for (const value of [
			'https://auth.example.com/assets/partner.png',
			'https://cdn.example.net/partner.png?v=2'
		]) {
			expect(parseRecipientLogoUrl(value)).toBe(value);
			expect(parseRecipientLogoUrl(value, 'https://auth.example.com')).toBe(value);
		}
	});

	it('accepts loopback HTTP URLs only when the D6E Auth origin is itself loopback', () => {
		for (const value of [
			'http://localhost:5173/logo.svg',
			'http://127.0.0.1:8787/logo.png',
			'http://[::1]:3000/logo.png'
		]) {
			expect(parseRecipientLogoUrl(value, 'http://localhost:5173')).toBe(value);
			expect(parseRecipientLogoUrl(value, 'http://127.0.0.1:4000')).toBe(value);
			expect(parseRecipientLogoUrl(value, 'https://auth.example.com'), value).toBeNull();
			expect(parseRecipientLogoUrl(value), value).toBeNull();
		}
		expect(
			parseRecipientLogoUrl('http://cdn.example.com/logo.png', 'http://localhost:5173')
		).toBeNull();
	});

	it('rejects IP literals, internal hostnames, and non-default ports', () => {
		for (const value of [
			'https://10.0.0.5/logo.png',
			'https://172.16.0.1/logo.png',
			'https://192.168.1.1/logo.png',
			'https://169.254.169.254/latest/meta-data/',
			'https://127.0.0.1/logo.png',
			'https://127.1/logo.png',
			'https://2130706433/logo.png',
			'https://0x7f.0.0.1/logo.png',
			'https://[::1]/logo.png',
			'https://[fd00::1]/logo.png',
			'https://[::ffff:10.0.0.5]/logo.png',
			'https://localhost/logo.png',
			'https://localhost./logo.png',
			'https://app.localhost/logo.png',
			'https://printer.local/logo.png',
			'https://svc.internal/logo.png',
			'https://svc.internal./logo.png',
			'https://metadata.google.internal/logo.png',
			'https://intranet/logo.png',
			'https://example.com:8443/logo.png'
		]) {
			expect(parseRecipientLogoUrl(value, 'https://auth.example.com'), value).toBeNull();
			expect(parseRecipientLogoUrl(value, 'http://localhost:5173'), value).toBeNull();
		}
	});

	it('accepts logos on the operator-configured D6E Auth origin, absolute or relative', () => {
		const base: string = 'https://auth.corp.internal:8443';
		const expected: string = 'https://auth.corp.internal:8443/logo.png';
		expect(parseRecipientLogoUrl('/logo.png', base)).toBe(expected);
		expect(parseRecipientLogoUrl(expected, base)).toBe(expected);
		expect(parseRecipientLogoUrl('https://auth.corp.internal/logo.png', base)).toBeNull();
		expect(
			parseRecipientLogoUrl('https://user:pass@auth.corp.internal:8443/logo.png', base)
		).toBeNull();
	});

	it('resolves root-relative logo paths against a trusted baseOrigin', () => {
		expect(
			parseRecipientLogoUrl('/assets/brands/partner/logo.png', 'https://auth.example.com')
		).toBe('https://auth.example.com/assets/brands/partner/logo.png');
		expect(parseRecipientLogoUrl('/assets/logo.png', 'http://localhost:5173')).toBe(
			'http://localhost:5173/assets/logo.png'
		);
		expect(parseRecipientLogoUrl('/assets/logo.png')).toBeNull();
		expect(parseRecipientLogoUrl('/assets/logo.png', 'http://cdn.example.com')).toBeNull();
	});

	it('rejects dangerous schemes, credentials, fragments, traversal, and oversized URLs', () => {
		const oversized: string = `https://auth.example.com/${'a'.repeat(RECIPIENT_LOGO_URL_MAX_LENGTH)}`;
		for (const value of [
			undefined,
			null,
			123,
			'',
			'   ',
			'http://cdn.example.com/logo.png',
			'javascript:alert(1)',
			'data:image/svg+xml,<svg/>',
			'blob:https://auth.example.com/123',
			'//evil.example.com/logo.png',
			'/\\evil.example.com/logo.png',
			'/assets/../secret.png',
			'/assets/%2e%2e/secret.png',
			'/assets/%2E%2E/secret.png',
			'/logo.png#',
			'https://user:pass@auth.example.com/logo.png',
			'https://auth.example.com/logo.png#fragment',
			'https://auth.example.com/logo.png#',
			'https://auth.example.com/logo.png\n',
			'https://auth.example.com/lo\u200bgo.png',
			oversized
		]) {
			expect(parseRecipientLogoUrl(value, 'https://auth.example.com')).toBeNull();
		}
	});
});

describe('parseRecipientBrandingPayload', () => {
	it('parses valid branding payloads and resolves relative logo paths', () => {
		expect(
			parseRecipientBrandingPayload(
				{ brandName: 'パートナー電子契約', logoUrl: '/brands/partner.png' },
				'https://auth.example.com'
			)
		).toEqual({
			ok: true,
			branding: {
				name: 'パートナー電子契約',
				logoUrl: 'https://auth.example.com/brands/partner.png'
			}
		});
	});

	it('treats empty or all-null objects as valid default branding', () => {
		expect(parseRecipientBrandingPayload({}, 'https://www.d6e.ai')).toEqual({
			ok: true,
			branding: null
		});
		expect(
			parseRecipientBrandingPayload({ brandName: null, logoUrl: null }, 'https://www.d6e.ai')
		).toEqual({
			ok: true,
			branding: null
		});
	});

	it('drops an unsafe logo URL while preserving a valid brand name', () => {
		expect(
			parseRecipientBrandingPayload(
				{ brandName: 'Partner Sign', logoUrl: 'javascript:alert(1)' },
				'https://auth.example.com'
			)
		).toEqual({
			ok: true,
			branding: { name: 'Partner Sign', logoUrl: null }
		});
		expect(
			parseRecipientBrandingPayload(
				{ brandName: 'Partner Sign', logoUrl: 'https://169.254.169.254/logo.png' },
				'https://auth.example.com'
			)
		).toEqual({
			ok: true,
			branding: { name: 'Partner Sign', logoUrl: null }
		});
	});

	it('rejects structurally invalid payloads so callers can retain stale caches', () => {
		for (const payload of [
			null,
			'string',
			[],
			{ brandName: 123 },
			{ logoUrl: { href: 'https://www.d6e.ai/logo.png' } }
		]) {
			expect(parseRecipientBrandingPayload(payload, 'https://www.d6e.ai')).toEqual({ ok: false });
		}
	});
});
