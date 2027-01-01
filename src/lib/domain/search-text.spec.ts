import { describe, expect, it } from 'vitest';
import { escapeLikePattern, normalizeSearchText } from './search-text';

describe('normalizeSearchText', () => {
	it('folds ASCII and accented Latin characters identically across cases', () => {
		expect(normalizeSearchText('Überprüfung')).toBe('überprüfung');
		expect(normalizeSearchText('ÜBERPRÜFUNG')).toBe('überprüfung');
		expect(normalizeSearchText('überprüfung')).toBe('überprüfung');
		expect(normalizeSearchText('ÉLODIE')).toBe('élodie');
		expect(normalizeSearchText('Élodie')).toBe('élodie');
		expect(normalizeSearchText('élodie')).toBe('élodie');
	});

	it('normalizes canonically equivalent NFC and NFD sequences to the same key while preserving diacritics', () => {
		// U+0045 + U+0301 (decomposed É) vs U+00C9 (composed É)
		expect(normalizeSearchText('E\u0301lodie')).toBe(normalizeSearchText('Élodie'));
		expect(normalizeSearchText('e\u0301lodie')).toBe(normalizeSearchText('ÉLODIE'));
		// Diacritics are preserved, not stripped.
		expect(normalizeSearchText('Élodie')).not.toBe(normalizeSearchText('elodie'));
		expect(normalizeSearchText('Überprüfung')).not.toBe(normalizeSearchText('uberprufung'));
	});

	it('preserves Japanese scripts and normalizes decomposed voiced kana to NFC', () => {
		expect(normalizeSearchText('契約書')).toBe('契約書');
		// NFD か + U+3099 vs NFC が; NFD ハ + U+309A vs NFC パ
		expect(normalizeSearchText('か\u3099んばる')).toBe('がんばる');
		expect(normalizeSearchText('ハ\u309Aートナー')).toBe('パートナー');
	});

	it('handles mixed scripts deterministically', () => {
		expect(normalizeSearchText('2026年度 NDA (Überprüfung) — 佐藤 ÉLODIE')).toBe(
			'2026年度 nda (überprüfung) — 佐藤 élodie'
		);
	});

	it('applies locale-neutral Unicode default lowercasing to Turkish dotted and dotless I', () => {
		// Locale-neutral: ASCII I -> i (not dotless ı), dotless ı stays ı, İ -> i + U+0307.
		expect(normalizeSearchText('I')).toBe('i');
		expect(normalizeSearchText('i')).toBe('i');
		expect(normalizeSearchText('ı')).toBe('ı');
		expect(normalizeSearchText('İ')).toBe('i\u0307');
		expect(normalizeSearchText('İstanbul')).toBe('i\u0307stanbul');
		expect(normalizeSearchText('İstanbul')).not.toBe(normalizeSearchText('istanbul'));
		expect(normalizeSearchText('Işık')).toBe('işık');
		expect(normalizeSearchText('IŞıK')).toBe('işık');
		expect(normalizeSearchText('IŞIK')).toBe('işik');
		expect(normalizeSearchText('ışık')).toBe('ışık');
		expect(normalizeSearchText('Işık')).not.toBe(normalizeSearchText('ışık'));
		expect(normalizeSearchText('IŞIK')).not.toBe(normalizeSearchText('ışık'));
	});

	it('maps German capital sharp S to lowercase sharp s without ss expansion', () => {
		expect(normalizeSearchText('STRAẞE')).toBe('straße');
		expect(normalizeSearchText('Straße')).toBe('straße');
		expect(normalizeSearchText('Straße')).not.toBe(normalizeSearchText('STRASSE'));
	});

	it('is idempotent and leaves SQL LIKE metacharacters intact', () => {
		const samples: readonly string[] = [
			'Überprüfung 50%_off\\deal',
			'İstanbul Işık ışık',
			'E\u0301LODIE か\u3099',
			'STRAẞE'
		];
		for (const sample of samples) {
			const once: string = normalizeSearchText(sample);
			expect(normalizeSearchText(once)).toBe(once);
		}
		expect(normalizeSearchText('50%_off\\deal')).toBe('50%_off\\deal');
	});
});

describe('escapeLikePattern', () => {
	it('escapes backslash, percent, and underscore for ESCAPE backslash LIKE clauses', () => {
		expect(escapeLikePattern('50%_off\\deal')).toBe('50\\%\\_off\\\\deal');
		expect(escapeLikePattern('plain')).toBe('plain');
	});
});
