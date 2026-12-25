import { describe, expect, it } from 'vitest';
import { applyWhiteBackgroundTransparency } from './signature-stamp';
import { whitenPhotographedPaper } from './signature-stamp-paper';

type Color = readonly [red: number, green: number, blue: number];

interface Picture {
	readonly paper: Color;
	readonly ink: Color;
	/** Opacity of the ink; below 1 the paper shows through. */
	readonly strength?: number;
	/** Whether the ink covers the pixel, from the centre of the picture in shares of its size. */
	readonly seal?: (x: number, y: number) => boolean;
	/** Share of the light that reaches the pixel, by its position from 0 to 1. */
	readonly light?: (x: number, y: number) => number;
	readonly noise?: number;
	/** Colour of what lies around a sheet that covers only the middle of the picture. */
	readonly surroundings?: Color;
}

const SIZE: number = 128;
const VERMILION: Color = [191, 42, 32];
const BLACK: Color = [35, 33, 36];
const BLUE: Color = [40, 60, 150];
const GREY: Color = [200, 199, 196];
const DESK: Color = [120, 82, 50];

const ring = (x: number, y: number): boolean => Math.abs(Math.hypot(x, y) - 0.36) < 0.025;
const roundSeal = (x: number, y: number): boolean =>
	ring(x, y) ||
	(Math.abs(x) < 0.03 && Math.abs(y) < 0.2) ||
	(Math.abs(y) < 0.03 && x > 0 && x < 0.2);
const disc = (x: number, y: number): boolean => Math.hypot(x, y) < 0.36;
const smallSeal = (x: number, y: number): boolean => roundSeal(x * 1.6, y * 1.6);
const smallDisc = (x: number, y: number): boolean => disc(x * 1.6, y * 1.6);
const isOnSheet = (x: number, y: number): boolean => Math.max(Math.abs(x), Math.abs(y)) < 0.36;
const shadow = (x: number): number => 1 - 0.35 * Math.min(1, Math.max(0, (x - 0.4) / 0.4));

function takePicture(picture: Picture): Uint8ClampedArray {
	const { paper, ink, strength = 1, seal = roundSeal, light = () => 1, noise = 3 } = picture;
	const rgba: Uint8ClampedArray = new Uint8ClampedArray(SIZE * SIZE * 4);
	let random: number = 7;
	for (let index: number = 0; index < SIZE * SIZE; index += 1) {
		const x: number = (index % SIZE) / SIZE;
		const y: number = Math.floor(index / SIZE) / SIZE;
		const cover: number = seal(x - 0.5, y - 0.5) ? strength : 0;
		const isPaper: boolean = !picture.surroundings || isOnSheet(x - 0.5, y - 0.5);
		const base: Color = isPaper ? paper : (picture.surroundings ?? paper);
		random = (random * 16807) % 2147483647;
		const grain: number = ((random / 2147483647) * 2 - 1) * noise;
		for (let channel: number = 0; channel < 3; channel += 1) {
			const reflected: number = 1 - cover + (cover * ink[channel]) / 255;
			rgba[index * 4 + channel] = base[channel] * light(x, y) * reflected + grain;
		}
		rgba[index * 4 + 3] = 255;
	}
	return rgba;
}

/** Opacity left on the ink and on the bare paper once the background has been removed. */
function removeBackground(picture: Picture): { ink: number[]; paper: number[] } {
	const rgba: Uint8ClampedArray = takePicture(picture);
	expect(whitenPhotographedPaper(rgba, SIZE, SIZE)).toBe(true);
	applyWhiteBackgroundTransparency(rgba);
	const { seal = roundSeal } = picture;
	const opacity: { ink: number[]; paper: number[] } = { ink: [], paper: [] };
	for (let index: number = 0; index < SIZE * SIZE; index += 1) {
		const x: number = (index % SIZE) / SIZE - 0.5;
		const y: number = Math.floor(index / SIZE) / SIZE - 0.5;
		if (picture.surroundings && !isOnSheet(x, y)) continue;
		opacity[seal(x, y) ? 'ink' : 'paper'].push(rgba[index * 4 + 3]);
	}
	return opacity;
}

function shareAbove(opacities: readonly number[], limit: number): number {
	return opacities.filter((opacity: number): boolean => opacity > limit).length / opacities.length;
}

describe('whitenPhotographedPaper', () => {
	it.each<[string, Picture]>([
		['light grey paper', { paper: [225, 224, 222], ink: VERMILION }],
		['grey paper', { paper: GREY, ink: VERMILION }],
		['dark grey paper', { paper: [167, 165, 163], ink: VERMILION }],
		['yellowish paper', { paper: [228, 214, 180], ink: VERMILION }],
		['black ink', { paper: GREY, ink: BLACK }],
		['blue ink', { paper: GREY, ink: BLUE }],
		['light that falls off', { paper: GREY, ink: VERMILION, light: (x, y) => 1 - 0.2 * (x + y) }],
		['a shadow across the seal', { paper: GREY, ink: VERMILION, light: shadow }],
		['white paper with a shadow', { paper: [250, 249, 247], ink: VERMILION, light: shadow }],
		['a solid vermilion seal', { paper: GREY, ink: VERMILION, seal: disc }],
		['a solid black seal', { paper: GREY, ink: BLACK, seal: disc }],
		['a sheet on a desk', { paper: GREY, ink: VERMILION, seal: smallSeal, surroundings: DESK }]
	])('clears the paper and keeps the ink: %s', (_name, picture) => {
		const opacity = removeBackground(picture);

		expect(shareAbove(opacity.paper, 16)).toBeLessThan(0.03);
		expect(shareAbove(opacity.ink, 250)).toBe(1);
	});

	it.each<[string, Picture]>([
		['vermilion', { paper: GREY, ink: VERMILION }],
		['vermilion in shadow', { paper: GREY, ink: VERMILION, light: shadow }],
		['black', { paper: GREY, ink: BLACK }],
		['blue', { paper: GREY, ink: BLUE }],
		['solid vermilion', { paper: GREY, ink: VERMILION, seal: disc }],
		['solid black', { paper: GREY, ink: BLACK, seal: disc }],
		['on a desk', { paper: GREY, ink: BLACK, seal: smallDisc, surroundings: DESK }]
	])('keeps a faint impression: %s', (_name, picture) => {
		const opacity = removeBackground({ ...picture, strength: 0.3 });

		expect(shareAbove(opacity.paper, 16)).toBeLessThan(0.03);
		expect(shareAbove(opacity.ink, 128)).toBeGreaterThan(0.99);
	});

	it('leaves nothing of a photo without a seal', () => {
		const opacity = removeBackground({ paper: GREY, ink: VERMILION, seal: () => false });

		expect(shareAbove(opacity.paper, 16)).toBe(0);
	});

	it.each<[string, Picture]>([
		['a scan on white paper', { paper: [255, 255, 255], ink: VERMILION }],
		['a scan on off-white paper', { paper: [248, 247, 244], ink: VERMILION }],
		['a pale scan on white paper', { paper: [255, 255, 255], ink: BLACK, strength: 0.15 }],
		['strongly coloured paper', { paper: [220, 90, 80], ink: BLACK }],
		[
			'a pale solid seal on lighter paper, like a sheet on a desk',
			{ paper: [226, 208, 200], ink: BLACK, seal: () => false, surroundings: [232, 231, 229] }
		],
		[
			'a white sheet on a desk',
			{ paper: [255, 255, 255], ink: VERMILION, seal: smallSeal, surroundings: DESK }
		],
		['a picture that is too dark', { paper: [70, 69, 68], ink: VERMILION }],
		[
			'a pale black seal that reaches the edges, like a shadow',
			{ paper: GREY, ink: BLACK, strength: 0.3, seal: (x, y) => disc(x * 0.7, y * 0.7) }
		]
	])('leaves the pixels alone: %s', (_name, picture) => {
		const rgba: Uint8ClampedArray = takePicture(picture);
		const original: Uint8ClampedArray = rgba.slice();

		expect(whitenPhotographedPaper(rgba, SIZE, SIZE)).toBe(false);
		expect(rgba).toEqual(original);
	});

	it('leaves a picture that is already transparent alone', () => {
		const rgba: Uint8ClampedArray = takePicture({ paper: GREY, ink: VERMILION });
		rgba[3] = 0;
		const original: Uint8ClampedArray = rgba.slice();

		expect(whitenPhotographedPaper(rgba, SIZE, SIZE)).toBe(false);
		expect(rgba).toEqual(original);
	});
});
