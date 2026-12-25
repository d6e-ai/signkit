import { describe, expect, it } from 'vitest';
import { emittedImageStreamBytes } from '$lib/adapters/pdf/pdf-composer';
import { decodePng } from '$lib/adapters/pdf/png-image';
import { encodeTestPng } from '$lib/adapters/pdf/png-image-test-support';
import {
	MAX_SIGNATURE_ASSET_BYTES,
	MAX_SIGNATURE_EMITTED_IMAGE_BYTES,
	SignatureAssetApplication
} from '$lib/application/documents/signature-asset';
import { InMemoryObjectStore } from '$lib/ports/object-store-test-support';
import type { RecipientSigningContext } from '$lib/ports/recipient-access-store';
import { InMemorySignatureAssetLedger } from '$lib/ports/signature-asset-ledger-test-support';
import {
	applyWhiteBackgroundTransparency,
	computeHankoLayout,
	defaultStampText,
	detectOpaqueWhiteBackground,
	fitStampDimensions,
	MAX_STAMP_UPLOAD_FILE_BYTES,
	STAMP_CANVAS_SIZE,
	validateStampImageFile
} from './signature-stamp';

/** Synthesizes a 256x256 transparent RGBA PNG shaped like the generated circular vermilion seal. */
function circularHankoPng(size: number = STAMP_CANVAS_SIZE): Uint8Array {
	const samples: Uint8Array = new Uint8Array(size * size * 4);
	const center: number = size / 2;
	const outerRadius: number = size * 0.44;
	const innerRadius: number = outerRadius - 11;
	for (let y: number = 0; y < size; y += 1) {
		for (let x: number = 0; x < size; x += 1) {
			const dx: number = x - center;
			const dy: number = y - center;
			const dist: number = Math.hypot(dx, dy);
			const onRing: boolean = dist <= outerRadius && dist >= innerRadius;
			const onStroke: boolean = Math.abs(dx) < 12 && Math.abs(dy) < outerRadius * 0.65;
			if (!onRing && !onStroke) continue;
			const offset: number = (y * size + x) * 4;
			samples.set([200, 40, 32, 255], offset);
		}
	}
	return encodeTestPng({ width: size, height: size, colorType: 6, samples, filterType: 1 });
}

describe('defaultStampText', () => {
	it('extracts family name from space-separated Japanese names (half-width and full-width spaces)', () => {
		expect(defaultStampText('柳澤 賢仁')).toBe('柳澤');
		expect(defaultStampText('柳澤\u3000賢仁')).toBe('柳澤');
		expect(defaultStampText('  長谷川  健太  ')).toBe('長谷川');
	});

	it('extracts family name from Western display names', () => {
		expect(defaultStampText('Kenji Yanagisawa')).toBe('Yanagisawa');
		expect(defaultStampText('Alex M. Rivera')).toBe('Rivera');
	});

	it('preserves 1- to 4-character unspaced Japanese tokens without arbitrarily splitting surnames', () => {
		expect(defaultStampText('林')).toBe('林');
		expect(defaultStampText('佐藤')).toBe('佐藤');
		expect(defaultStampText('長谷川')).toBe('長谷川');
		expect(defaultStampText('勅使河原')).toBe('勅使河原');
	});

	it('recognizes rare and variant kanji surnames as family-name-first', () => {
		expect(defaultStampText('\u{20bb7} 太郎')).toBe('\u{20bb7}');
		expect(defaultStampText('\ufa11 花子')).toBe('\ufa11');
		expect(defaultStampText('\u{20bb7}田 太郎')).toBe('\u{20bb7}田');
	});

	it('never separates a kanji from its variation selector when capping', () => {
		expect(defaultStampText('葛\u{e0100}城太郎')).toBe('葛\u{e0100}城太郎');
	});

	it('caps overlong unspaced tokens and handles empty strings', () => {
		expect(defaultStampText('長谷川太郎')).toBe('長谷川太');
		expect(defaultStampText('SuperLongSurnameName')).toBe('SuperLongSur');
		expect(defaultStampText('   ')).toBe('');
	});
});

describe('computeHankoLayout', () => {
	it('returns no glyphs for empty or whitespace-only input', () => {
		expect(computeHankoLayout('')).toMatchObject({ size: STAMP_CANVAS_SIZE, glyphs: [] });
		expect(computeHankoLayout('  \u3000 ')).toMatchObject({ glyphs: [] });
	});

	it('lays out 1 to 3 CJK characters vertically along the center axis inside the ring', () => {
		const one = computeHankoLayout('林');
		expect(one.glyphs).toHaveLength(1);
		expect(one.glyphs[0].x).toBe(one.center);
		expect(one.glyphs[0].y).toBe(one.center);

		const two = computeHankoLayout('柳澤');
		expect(two.glyphs.map((g) => g.text)).toEqual(['柳', '澤']);
		expect(two.glyphs[0].x).toBe(two.center);
		expect(two.glyphs[1].x).toBe(two.center);
		expect(two.glyphs[0].y).toBeLessThan(two.glyphs[1].y);

		const three = computeHankoLayout('長谷川');
		expect(three.glyphs.map((g) => g.text)).toEqual(['長', '谷', '川']);
		expect(three.glyphs[0].y).toBeLessThan(three.glyphs[1].y);
		expect(three.glyphs[1].y).toBeLessThan(three.glyphs[2].y);
	});

	it('lays out 4 CJK characters in traditional right-to-left 2x2 vertical seal order', () => {
		const four = computeHankoLayout('勅使河原');
		expect(four.glyphs.map((g) => g.text)).toEqual(['勅', '使', '河', '原']);
		// Right column: top-right -> bottom-right
		expect(four.glyphs[0].x).toBeGreaterThan(four.center);
		expect(four.glyphs[1].x).toBeGreaterThan(four.center);
		expect(four.glyphs[0].y).toBeLessThan(four.glyphs[1].y);
		// Left column: top-left -> bottom-left
		expect(four.glyphs[2].x).toBeLessThan(four.center);
		expect(four.glyphs[3].x).toBeLessThan(four.center);
		expect(four.glyphs[2].y).toBeLessThan(four.glyphs[3].y);
	});

	it('stacks rare, compatibility and variant kanji vertically like any other surname', () => {
		for (const [name, expected] of [
			['山\ufa11', ['山', '\ufa11']],
			['\u{20bb7}田', ['\u{20bb7}', '田']],
			['葛\u{e0100}城', ['葛\u{e0100}', '城']],
			['か\u3099とう', ['か\u3099', 'と', 'う']]
		] as const) {
			const layout = computeHankoLayout(name);
			expect(layout.glyphs.map((glyph) => glyph.text)).toEqual(expected);
			expect(layout.glyphs.every((glyph) => glyph.x === layout.center)).toBe(true);
		}
	});

	it('turns the long vowel mark upright in vertical text only', () => {
		expect(computeHankoLayout('ミラー').glyphs.map((glyph) => glyph.rotation ?? 0)).toEqual([
			0,
			0,
			Math.PI / 2
		]);
		const horizontal = computeHankoLayout('ミラーA');
		expect(horizontal.glyphs.every((glyph) => glyph.rotation === undefined)).toBe(true);
	});

	it('keeps every glyph center strictly inside the inner ring radius across all character counts', () => {
		for (const sample of [
			'林',
			'柳澤',
			'長谷川',
			'勅使河原',
			'山田商事印',
			'Rivera',
			'Yanagisawa'
		]) {
			const layout = computeHankoLayout(sample);
			expect(layout.glyphs.length).toBeGreaterThan(0);
			for (const glyph of layout.glyphs) {
				const dist: number = Math.hypot(glyph.x - layout.center, glyph.y - layout.center);
				expect(dist).toBeLessThan(layout.innerRadius);
			}
		}
	});

	it('splits long Latin text into two centered lines bounded by the circle chord width', () => {
		const shortLatin = computeHankoLayout('Rivera');
		expect(shortLatin.glyphs).toHaveLength(1);
		expect(shortLatin.glyphs[0].text).toBe('Rivera');
		expect(shortLatin.glyphs[0].maxWidth).toBeGreaterThan(0);

		const longLatin = computeHankoLayout('Yanagisawa');
		expect(longLatin.glyphs).toHaveLength(2);
		expect(longLatin.glyphs[0].y).toBeLessThan(longLatin.glyphs[1].y);
		expect(longLatin.glyphs[0].maxWidth).toBeLessThan(longLatin.innerRadius * 2);
	});
});

describe('stamp image validation and preprocessing', () => {
	it('accepts PNG, JPEG, and WebP within the file size cap and rejects others', () => {
		expect(validateStampImageFile({ type: 'image/png', size: 1024 })).toEqual({ ok: true });
		expect(validateStampImageFile({ type: 'image/jpeg', size: 1024 })).toEqual({ ok: true });
		expect(validateStampImageFile({ type: 'image/webp', size: 1024 })).toEqual({ ok: true });
		expect(validateStampImageFile({ type: 'image/svg+xml', size: 1024 })).toEqual({
			ok: false,
			reason: 'unsupported_type'
		});
		expect(validateStampImageFile({ type: 'image/gif', size: 1024 })).toEqual({
			ok: false,
			reason: 'unsupported_type'
		});
		expect(validateStampImageFile({ type: 'image/png', size: 0 })).toEqual({
			ok: false,
			reason: 'file_too_large'
		});
		expect(
			validateStampImageFile({ type: 'image/png', size: MAX_STAMP_UPLOAD_FILE_BYTES + 1 })
		).toEqual({
			ok: false,
			reason: 'file_too_large'
		});
	});

	it('scales oversized images down while preserving aspect ratio and leaves small images intact', () => {
		expect(fitStampDimensions(1024, 512, 256)).toEqual({ width: 256, height: 128 });
		expect(fitStampDimensions(500, 1000, 256)).toEqual({ width: 128, height: 256 });
		expect(fitStampDimensions(200, 200, 256)).toEqual({ width: 200, height: 200 });
	});

	it('detects opaque white-background scans without misclassifying already-transparent PNGs', () => {
		// 2x2 opaque white image
		const opaqueWhite = new Uint8ClampedArray([
			255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 200, 40, 32, 255
		]);
		expect(detectOpaqueWhiteBackground(opaqueWhite, 2, 2)).toBe(true);

		// Same image with one transparent pixel -> already has transparency
		const transparent = new Uint8ClampedArray(opaqueWhite);
		transparent[3] = 0;
		expect(detectOpaqueWhiteBackground(transparent, 2, 2)).toBe(false);

		// Dark background -> not white
		const dark = new Uint8ClampedArray(16).fill(255);
		dark[0] = dark[1] = dark[2] = 20;
		dark[4] = dark[5] = dark[6] = 20;
		expect(detectOpaqueWhiteBackground(dark, 2, 2)).toBe(false);
	});

	it('knocks out near-white background pixels while preserving vermilion seal ink', () => {
		const rgba = new Uint8ClampedArray([
			255,
			255,
			255,
			255, // pure white -> fully transparent, RGB zeroed
			200,
			40,
			32,
			255, // vermilion red -> preserved
			225,
			225,
			225,
			255 // soft feathering zone -> partial alpha
		]);
		applyWhiteBackgroundTransparency(rgba);

		expect([...rgba.slice(0, 4)]).toEqual([0, 0, 0, 0]);
		expect([...rgba.slice(4, 8)]).toEqual([200, 40, 32, 255]);
		expect(rgba[11]).toBeGreaterThan(0);
		expect(rgba[11]).toBeLessThan(255);
	});

	it('fits well inside SignKit server signature-asset upload and emitted-stream limits', async () => {
		const png: Uint8Array = circularHankoPng();
		expect(png.byteLength).toBeLessThanOrEqual(MAX_SIGNATURE_ASSET_BYTES);
		expect(emittedImageStreamBytes(decodePng(png))).toBeLessThanOrEqual(
			MAX_SIGNATURE_EMITTED_IMAGE_BYTES
		);

		const context: RecipientSigningContext = {
			envelopeId: '01900000-0000-7000-8000-000000000001',
			recipientId: '01900000-0000-7000-8000-000000000002',
			recipientName: '柳澤 賢仁',
			recipientLocale: 'ja',
			recipientRole: 'signer',
			recipientStatus: 'viewed',
			envelopeTitle: '業務委託契約書',
			envelopeStatus: 'sent',
			expiresAt: '2026-09-20T00:00:00.000Z',
			sentRevision: {
				commitSha: '0123456789abcdef0123456789abcdef01234567',
				archiveKey: 'archive-key',
				archiveSha256: 'a'.repeat(64)
			}
		};
		const result = await new SignatureAssetApplication(
			{ resolve: async () => context },
			new InMemoryObjectStore(),
			new InMemorySignatureAssetLedger()
		).store({
			token: 'token',
			expectedEnvelopeId: context.envelopeId,
			expectedRecipientId: context.recipientId,
			pngBytes: png
		});
		expect(result.outcome).toBe('stored');
	});
});
