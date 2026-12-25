import { validateSignaturePngBytes } from '$lib/application/documents/signature-asset';
import { WHITE_BACKGROUND_LEVEL, whitenPhotographedPaper } from './signature-stamp-paper';

/** Square pixel dimension for generated circular stamps; 256x256 fits well inside the 600x200 decode pixel budget. */
export const STAMP_CANVAS_SIZE: number = 256;
/** Traditional Japanese vermilion ink (shuiro). */
export const STAMP_COLOR: string = '#c82820';
/** Outer ring stroke width ratio relative to canvas size. */
export const STAMP_STROKE_RATIO: number = 0.043;
/** Outer margin ratio so anti-aliased ring edges never clip against canvas bounds. */
export const STAMP_OUTER_MARGIN_RATIO: number = 0.03;
export const STAMP_FONT_FAMILY: string =
	'"Yu Mincho", "Hiragino Mincho ProN", "Noto Serif JP", "MS PMincho", Georgia, serif';
export const MAX_STAMP_TEXT_LENGTH: number = 12;

/** Maximum source file size accepted before client-side resizing into a bounded PNG. */
export const MAX_STAMP_UPLOAD_FILE_BYTES: number = 5 * 1024 * 1024;
/** Sizes tried in order until the server-side signature limits accept the rendered image. */
export const STAMP_UPLOAD_DIMENSION_STEPS: readonly number[] = [256, 200, 160, 128, 96];

export const ALLOWED_STAMP_IMAGE_MIME_TYPES: readonly string[] = [
	'image/png',
	'image/jpeg',
	'image/webp'
];
/** Opacity (of 255) below which ink would not be noticeable on the page. */
const MIN_VISIBLE_ALPHA: number = 16;
/** In a corrected photo, uneven paper can leave faint specks, so ink has to amount to more. */
const MIN_VISIBLE_PHOTO_ALPHA: number = 128;
const MIN_VISIBLE_PHOTO_SHARE: number = 0.001;

export type StampSubMode = 'generate' | 'upload';

export interface HankoGlyphPlacement {
	text: string;
	x: number;
	y: number;
	fontSize: number;
	scaleX: number;
	scaleY: number;
	/** Clockwise turn in radians, for marks that change direction in vertical text. */
	rotation?: number;
	maxWidth?: number;
}

export interface HankoLayout {
	size: number;
	center: number;
	radius: number;
	strokeWidth: number;
	innerRadius: number;
	glyphs: readonly HankoGlyphPlacement[];
}

export type StampImageValidationResult =
	{ ok: true } | { ok: false; reason: 'unsupported_type' | 'file_too_large' };

/**
 * `Script=Han` also covers the compatibility and supplementary-plane kanji that
 * real surnames use, such as U+FA11 and U+20BB7.
 */
const CJK_OR_KANA_PATTERN: RegExp = /[\u3040-\u30ff\u3006\p{Script=Han}]/u;
/** One or more kanji, kana, or full-width characters, each with any combining marks. */
const SEAL_VERTICAL_PATTERN: RegExp =
	/^(?:[\u3040-\u30ff\u3006\uff01-\uff60\p{Script=Han}]\p{M}*)+$/u;
/** A base character together with its variation selectors and combining marks. */
const SEAL_CHARACTER_PATTERN: RegExp = /\P{M}\p{M}*|\p{M}+/gu;
/** The long vowel mark is a horizontal bar that stands upright in vertical text. */
const LONG_VOWEL_MARK: string = '\u30fc';

/** Splits text without separating a kanji from the selector that picks its variant. */
function sealCharacters(text: string): string[] {
	return text.match(SEAL_CHARACTER_PATTERN) ?? [];
}

/**
 * Derives an editable default seal surname from a signer's display name.
 * Japanese/CJK names follow family-name-first order; Latin names follow
 * family-name-last order. Single unspaced tokens are kept intact (up to 4
 * CJK characters or MAX_STAMP_TEXT_LENGTH Latin characters) so 1- to 4-character
 * surnames are never split incorrectly.
 */
export function defaultStampText(signerName: string): string {
	const normalized: string = signerName.replaceAll('\u3000', ' ').trim();
	if (normalized.length === 0) return '';
	const tokens: string[] = normalized
		.split(/\s+/)
		.filter((token: string): boolean => token.length > 0);
	if (tokens.length === 0) return '';

	if (tokens.length === 1) {
		const chars: string[] = sealCharacters(tokens[0]);
		const limit: number = CJK_OR_KANA_PATTERN.test(tokens[0]) ? 4 : MAX_STAMP_TEXT_LENGTH;
		return chars.slice(0, limit).join('');
	}

	const preferred: string = CJK_OR_KANA_PATTERN.test(tokens[0])
		? tokens[0]
		: tokens[tokens.length - 1];
	const limit: number = CJK_OR_KANA_PATTERN.test(preferred) ? 6 : MAX_STAMP_TEXT_LENGTH;
	return sealCharacters(preferred).slice(0, limit).join('');
}

/**
 * Computes deterministic ring and glyph geometry for a circular Japanese seal.
 * Uses vertical layout for 1-3 CJK/kana characters, traditional right-to-left
 * 2-column vertical seal grid for 4-6 CJK/kana characters, and centered 1- or
 * 2-line horizontal typography for Latin or mixed text.
 */
export function computeHankoLayout(text: string, size: number = STAMP_CANVAS_SIZE): HankoLayout {
	const center: number = size / 2;
	const strokeWidth: number = Math.max(1, Math.round(size * STAMP_STROKE_RATIO));
	const radius: number = center - strokeWidth / 2 - size * STAMP_OUTER_MARGIN_RATIO;
	const innerRadius: number = radius - strokeWidth / 2;

	const trimmed: string = text.replaceAll('\u3000', ' ').trim();
	if (trimmed.length === 0) {
		return { size, center, radius, strokeWidth, innerRadius, glyphs: [] };
	}

	const compact: string = trimmed.replace(/\s+/g, '');
	const compactChars: string[] = sealCharacters(compact).slice(0, MAX_STAMP_TEXT_LENGTH);

	if (compactChars.length <= 6 && SEAL_VERTICAL_PATTERN.test(compact)) {
		return {
			size,
			center,
			radius,
			strokeWidth,
			innerRadius,
			glyphs: layoutVerticalCjkSeal(compactChars, center, innerRadius).map(turnLongVowelMark)
		};
	}

	return {
		size,
		center,
		radius,
		strokeWidth,
		innerRadius,
		glyphs: layoutHorizontalSeal(trimmed, center, innerRadius)
	};
}

function turnLongVowelMark(glyph: HankoGlyphPlacement): HankoGlyphPlacement {
	return glyph.text === LONG_VOWEL_MARK ? { ...glyph, rotation: Math.PI / 2 } : glyph;
}

function layoutVerticalCjkSeal(
	chars: readonly string[],
	center: number,
	innerRadius: number
): HankoGlyphPlacement[] {
	const count: number = chars.length;

	if (count === 1) {
		return [
			{
				text: chars[0],
				x: center,
				y: center,
				fontSize: innerRadius * 1.28,
				scaleX: 0.96,
				scaleY: 1
			}
		];
	}

	if (count === 2) {
		const dy: number = innerRadius * 0.43;
		const fontSize: number = innerRadius * 0.78;
		return [
			{ text: chars[0], x: center, y: center - dy, fontSize, scaleX: 1, scaleY: 0.94 },
			{ text: chars[1], x: center, y: center + dy, fontSize, scaleX: 1, scaleY: 0.94 }
		];
	}

	if (count === 3) {
		const dy: number = innerRadius * 0.54;
		const fontSize: number = innerRadius * 0.56;
		return [
			{ text: chars[0], x: center, y: center - dy, fontSize, scaleX: 1.04, scaleY: 0.92 },
			{ text: chars[1], x: center, y: center, fontSize, scaleX: 1.04, scaleY: 0.92 },
			{ text: chars[2], x: center, y: center + dy, fontSize, scaleX: 1.04, scaleY: 0.92 }
		];
	}

	if (count === 4) {
		// Traditional Japanese right-to-left vertical 2x2 grid:
		// top-right, bottom-right, top-left, bottom-left.
		const dx: number = innerRadius * 0.36;
		const dy: number = innerRadius * 0.36;
		const fontSize: number = innerRadius * 0.62;
		return [
			{ text: chars[0], x: center + dx, y: center - dy, fontSize, scaleX: 0.9, scaleY: 0.96 },
			{ text: chars[1], x: center + dx, y: center + dy, fontSize, scaleX: 0.9, scaleY: 0.96 },
			{ text: chars[2], x: center - dx, y: center - dy, fontSize, scaleX: 0.9, scaleY: 0.96 },
			{ text: chars[3], x: center - dx, y: center + dy, fontSize, scaleX: 0.9, scaleY: 0.96 }
		];
	}

	// 5 or 6 characters: 2-column vertical right-to-left grid (3 in right column, 2-3 in left).
	const rightChars: readonly string[] = chars.slice(0, 3);
	const leftChars: readonly string[] = chars.slice(3);
	const dx: number = innerRadius * 0.34;
	const fontSize: number = innerRadius * 0.44;
	const glyphs: HankoGlyphPlacement[] = [];

	const placeColumn = (columnChars: readonly string[], x: number): void => {
		const step: number = innerRadius * 0.45;
		const startY: number = center - ((columnChars.length - 1) * step) / 2;
		columnChars.forEach((char: string, index: number): void => {
			glyphs.push({
				text: char,
				x,
				y: startY + index * step,
				fontSize,
				scaleX: 0.92,
				scaleY: 0.94
			});
		});
	};

	placeColumn(rightChars, center + dx);
	placeColumn(leftChars, center - dx);
	return glyphs;
}

function layoutHorizontalSeal(
	trimmed: string,
	center: number,
	innerRadius: number
): HankoGlyphPlacement[] {
	const clipped: string = Array.from(trimmed).slice(0, MAX_STAMP_TEXT_LENGTH).join('');
	const lines: string[] = splitHorizontalLines(clipped);
	if (lines.length === 1) {
		const maxWidth: number = innerRadius * 1.72;
		const charCount: number = Math.max(1, Array.from(lines[0]).length);
		const fontSize: number = Math.min(innerRadius * 0.72, (maxWidth / charCount) * 1.45);
		return [
			{
				text: lines[0],
				x: center,
				y: center,
				fontSize,
				scaleX: 1,
				scaleY: 1,
				maxWidth
			}
		];
	}

	const dy: number = innerRadius * 0.3;
	const chordWidth: number = 2 * Math.sqrt(Math.max(0, innerRadius * innerRadius - dy * dy)) * 0.84;
	const longestLine: number = Math.max(
		...lines.map((line: string): number => Array.from(line).length)
	);
	const fontSize: number = Math.min(
		innerRadius * 0.48,
		(chordWidth / Math.max(1, longestLine)) * 1.45
	);

	return [
		{
			text: lines[0],
			x: center,
			y: center - dy,
			fontSize,
			scaleX: 1,
			scaleY: 1,
			maxWidth: chordWidth
		},
		{
			text: lines[1],
			x: center,
			y: center + dy,
			fontSize,
			scaleX: 1,
			scaleY: 1,
			maxWidth: chordWidth
		}
	];
}

function splitHorizontalLines(text: string): string[] {
	const chars: string[] = Array.from(text);
	if (chars.length <= 7 && !text.includes(' ')) {
		return [text];
	}
	const spaceIndex: number = text.indexOf(' ');
	if (spaceIndex > 0 && spaceIndex < text.length - 1) {
		const first: string = text.slice(0, spaceIndex).trim();
		const second: string = text.slice(spaceIndex + 1).trim();
		if (first.length > 0 && second.length > 0) return [first, second];
	}
	if (chars.length <= 7) return [text];
	const midpoint: number = Math.ceil(chars.length / 2);
	return [chars.slice(0, midpoint).join(''), chars.slice(midpoint).join('')];
}

/**
 * Draws the vermilion circular seal onto a square transparent canvas.
 * Returns false when `text` is empty (leaving the canvas cleared).
 */
export function renderHankoToCanvas(canvas: HTMLCanvasElement, text: string): boolean {
	const ctx: CanvasRenderingContext2D | null = canvas.getContext('2d');
	if (!ctx) return false;
	const size: number = canvas.width || STAMP_CANVAS_SIZE;
	ctx.clearRect(0, 0, size, canvas.height || size);

	const layout: HankoLayout = computeHankoLayout(text, size);
	if (layout.glyphs.length === 0) return false;

	ctx.save();
	ctx.strokeStyle = STAMP_COLOR;
	ctx.lineWidth = layout.strokeWidth;
	ctx.beginPath();
	ctx.arc(layout.center, layout.center, layout.radius, 0, Math.PI * 2);
	ctx.stroke();

	ctx.fillStyle = STAMP_COLOR;
	ctx.textAlign = 'center';
	ctx.textBaseline = 'middle';

	for (const glyph of layout.glyphs) {
		ctx.save();
		ctx.translate(glyph.x, glyph.y);
		ctx.scale(glyph.scaleX, glyph.scaleY);
		if (glyph.rotation !== undefined) ctx.rotate(glyph.rotation);
		ctx.font = `600 ${glyph.fontSize}px ${STAMP_FONT_FAMILY}`;
		if (glyph.maxWidth !== undefined) {
			ctx.fillText(glyph.text, 0, 0, glyph.maxWidth);
		} else {
			ctx.fillText(glyph.text, 0, 0);
		}
		ctx.restore();
	}
	ctx.restore();
	return true;
}

/** Validates MIME type and raw file size of a user-selected seal image. */
export function validateStampImageFile(file: {
	type: string;
	size: number;
}): StampImageValidationResult {
	if (!ALLOWED_STAMP_IMAGE_MIME_TYPES.includes(file.type)) {
		return { ok: false, reason: 'unsupported_type' };
	}
	if (file.size <= 0 || file.size > MAX_STAMP_UPLOAD_FILE_BYTES) {
		return { ok: false, reason: 'file_too_large' };
	}
	return { ok: true };
}

/**
 * Scales source image dimensions down to fit within `maxDimension` while
 * preserving exact aspect ratio and staying within the signature pixel cap.
 */
export function fitStampDimensions(
	width: number,
	height: number,
	maxDimension: number = STAMP_CANVAS_SIZE
): { width: number; height: number } {
	const safeW: number = Math.max(1, Math.round(width));
	const safeH: number = Math.max(1, Math.round(height));
	const longest: number = Math.max(safeW, safeH);
	if (longest <= maxDimension) {
		return { width: safeW, height: safeH };
	}
	const scale: number = maxDimension / longest;
	return {
		width: Math.max(1, Math.round(safeW * scale)),
		height: Math.max(1, Math.round(safeH * scale))
	};
}

/**
 * Detects whether an RGBA raster is fully opaque with a near-white background
 * (e.g. a scanned JPEG/PNG seal on white paper). Returns false for images that
 * already contain transparent pixels.
 */
export function detectOpaqueWhiteBackground(
	rgba: Uint8ClampedArray,
	width: number,
	height: number
): boolean {
	if (width < 1 || height < 1 || rgba.length < width * height * 4) return false;
	for (let index: number = 3; index < rgba.length; index += 4) {
		if (rgba[index] < 250) return false;
	}
	const corners: readonly [number, number][] = [
		[0, 0],
		[width - 1, 0],
		[0, height - 1],
		[width - 1, height - 1]
	];
	let whiteCorners: number = 0;
	for (const [x, y] of corners) {
		const offset: number = (y * width + x) * 4;
		if (rgba[offset] >= 235 && rgba[offset + 1] >= 235 && rgba[offset + 2] >= 235) {
			whiteCorners += 1;
		}
	}
	return whiteCorners >= 3;
}

/**
 * Knocks out near-white background pixels in place with soft anti-aliased edge
 * feathering. Zeroing RGB on fully transparent pixels keeps PDF image stream
 * compression small and prevents white fringes when scaled.
 */
export function applyWhiteBackgroundTransparency(rgba: Uint8ClampedArray): void {
	const hardThreshold: number = WHITE_BACKGROUND_LEVEL;
	const softThreshold: number = 210;
	const span: number = hardThreshold - softThreshold;

	for (let offset: number = 0; offset < rgba.length; offset += 4) {
		const alpha: number = rgba[offset + 3];
		if (alpha === 0) {
			rgba[offset] = 0;
			rgba[offset + 1] = 0;
			rgba[offset + 2] = 0;
			continue;
		}
		const minChannel: number = Math.min(rgba[offset], rgba[offset + 1], rgba[offset + 2]);
		if (minChannel >= hardThreshold) {
			rgba[offset] = 0;
			rgba[offset + 1] = 0;
			rgba[offset + 2] = 0;
			rgba[offset + 3] = 0;
		} else if (minChannel > softThreshold) {
			const factor: number = (hardThreshold - minChannel) / span;
			rgba[offset + 3] = Math.round(alpha * factor);
		}
	}
}

export interface DecodedStampSource {
	readonly source: CanvasImageSource;
	readonly width: number;
	readonly height: number;
	readonly hasOpaqueWhiteBackground: boolean;
	close(): void;
}

/** Reports whether any pixel would leave a noticeable mark on the page. */
function hasVisibleInk(rgba: Uint8ClampedArray, isCorrectedPhoto: boolean): boolean {
	const minAlpha: number = isCorrectedPhoto ? MIN_VISIBLE_PHOTO_ALPHA : MIN_VISIBLE_ALPHA;
	const minPixels: number = isCorrectedPhoto ? (rgba.length / 4) * MIN_VISIBLE_PHOTO_SHARE : 1;
	let pixels: number = 0;
	for (let index: number = 3; index < rgba.length; index += 4) {
		if (rgba[index] >= minAlpha) pixels += 1;
		if (pixels >= minPixels) return true;
	}
	return false;
}

/** Decodes an uploaded image File locally without creating external or blob URLs. */
export async function decodeStampImageFile(file: File): Promise<DecodedStampSource> {
	let source: CanvasImageSource;
	let width: number;
	let height: number;
	let close: () => void = (): void => {};

	if (typeof createImageBitmap === 'function') {
		const bitmap: ImageBitmap = await createImageBitmap(file);
		source = bitmap;
		width = bitmap.width;
		height = bitmap.height;
		close = (): void => bitmap.close();
	} else {
		const dataUrl: string = await new Promise<string>((resolve, reject) => {
			const reader: FileReader = new FileReader();
			reader.onload = (): void => resolve(String(reader.result ?? ''));
			reader.onerror = (): void => reject(new Error('failed to read image file'));
			reader.readAsDataURL(file);
		});
		const image: HTMLImageElement = await new Promise<HTMLImageElement>((resolve, reject) => {
			const element: HTMLImageElement = new Image();
			element.onload = (): void => resolve(element);
			element.onerror = (): void => reject(new Error('failed to decode image file'));
			element.src = dataUrl;
		});
		source = image;
		width = image.naturalWidth;
		height = image.naturalHeight;
	}

	if (width < 1 || height < 1) {
		close();
		throw new Error('decoded image has no pixels');
	}

	const probeDims = fitStampDimensions(width, height, 64);
	const probeCanvas: HTMLCanvasElement = document.createElement('canvas');
	probeCanvas.width = probeDims.width;
	probeCanvas.height = probeDims.height;
	const probeCtx: CanvasRenderingContext2D | null = probeCanvas.getContext('2d');
	let hasOpaqueWhiteBackground: boolean = false;
	if (probeCtx) {
		probeCtx.drawImage(source, 0, 0, probeDims.width, probeDims.height);
		const pixels: ImageData = probeCtx.getImageData(0, 0, probeDims.width, probeDims.height);
		hasOpaqueWhiteBackground =
			detectOpaqueWhiteBackground(pixels.data, probeDims.width, probeDims.height) ||
			whitenPhotographedPaper(pixels.data, probeDims.width, probeDims.height);
	}

	return { source, width, height, hasOpaqueWhiteBackground, close };
}

export interface RenderedStampPng {
	readonly bytes: Uint8Array<ArrayBuffer>;
	readonly width: number;
	readonly height: number;
	readonly canvas: HTMLCanvasElement;
}

export type StampRenderResult =
	{ ok: true; stamp: RenderedStampPng } | { ok: false; reason: 'blank' | 'too_complex' };

/**
 * Renders a decoded uploaded seal onto a clean bounded transparent PNG canvas,
 * preserving aspect ratio. Each size is checked with the signing server's own
 * limits, not only its PNG byte count: the executed agreement re-encodes the
 * pixels without PNG's predictors, so a smooth image can be a small PNG and
 * still be refused. An image with nothing visible in it is refused too, because
 * it would mark the field as stamped while the agreement shows nothing.
 */
export async function renderUploadedStampToPng(
	decoded: DecodedStampSource,
	options: { removeWhiteBackground: boolean }
): Promise<StampRenderResult> {
	// A photo that is not corrected at the first size stays as it is at every size.
	let isCorrectedPhoto: boolean = options.removeWhiteBackground;
	for (const maxDimension of STAMP_UPLOAD_DIMENSION_STEPS) {
		const dims = fitStampDimensions(decoded.width, decoded.height, maxDimension);
		const canvas: HTMLCanvasElement = document.createElement('canvas');
		canvas.width = dims.width;
		canvas.height = dims.height;
		const ctx: CanvasRenderingContext2D | null = canvas.getContext('2d');
		if (!ctx) throw new Error('2d canvas context is unavailable');

		ctx.drawImage(decoded.source, 0, 0, dims.width, dims.height);
		const imageData: ImageData = ctx.getImageData(0, 0, dims.width, dims.height);
		if (options.removeWhiteBackground) {
			isCorrectedPhoto &&= whitenPhotographedPaper(imageData.data, dims.width, dims.height);
			applyWhiteBackgroundTransparency(imageData.data);
			ctx.putImageData(imageData, 0, 0);
		}
		if (!hasVisibleInk(imageData.data, isCorrectedPhoto)) return { ok: false, reason: 'blank' };

		const blob: Blob | null = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
		if (!blob) throw new Error('canvas produced no image data');
		const bytes: Uint8Array<ArrayBuffer> = new Uint8Array(await blob.arrayBuffer());
		if (validateSignaturePngBytes(bytes).outcome === 'ok') {
			return { ok: true, stamp: { bytes, width: dims.width, height: dims.height, canvas } };
		}
	}
	return { ok: false, reason: 'too_complex' };
}
