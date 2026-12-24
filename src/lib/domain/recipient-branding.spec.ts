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

	it('rejects empty, overly long, non-string, and control-character values', () => {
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
			'Brand\u202eName',
			'Brand\u2066Name'
		]) {
			expect(parseRecipientBrandName(value)).toBeNull();
		}
	});
});

describe('parseRecipientLogoUrl', () => {
	it('accepts absolute HTTPS URLs and loopback HTTP URLs for local development', () => {
		expect(parseRecipientLogoUrl('https://auth.example.com/assets/partner.png')).toBe(
			'https://auth.example.com/assets/partner.png'
		);
		expect(parseRecipientLogoUrl('http://localhost:5173/logo.svg')).toBe(
			'http://localhost:5173/logo.svg'
		);
		expect(parseRecipientLogoUrl('http://127.0.0.1:8787/logo.png')).toBe(
			'http://127.0.0.1:8787/logo.png'
		);
		expect(parseRecipientLogoUrl('http://[::1]:3000/logo.png')).toBe('http://[::1]:3000/logo.png');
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
