/** Darkest channel value from which a pixel counts as white background. */
export const WHITE_BACKGROUND_LEVEL: number = 240;

/** Tiles along the longer side of the grid on which the paper colour is read. */
const GRID_TILES: number = 8;
/** Share of a tile's pixels that are at least as light as the paper colour read from it. */
const PAPER_LIGHT_SHARE: number = 0.35;
/** Share of white pixels that shows a tile's paper is white, however much ink covers it. */
const WHITE_SHARE: number = 0.02;
/** Darkest channel and strongest colour cast (darkest to lightest channel) of paper in a photo. */
const MIN_PAPER_CHANNEL: number = 80;
const MIN_PAPER_NEUTRALITY: number = 0.6;
/** How much darker shadow makes the next tile. Darker than this is solid ink. */
const MIN_PAPER_STEP: number = 0.5;
/** Shadow darkens every channel alike, so a larger shift in tint than this is ink. */
const MIN_PAPER_TINT_MATCH: number = 0.94;
/** Unevenness that is still paper when a tile is darker than everything around it. */
const PAPER_UNEVENNESS: number = 0.03;
/** Smallest share of the picture that must turn out to be bare paper. */
const MIN_PAPER_SHARE: number = 0.2;
/** A pixel this much darker than one two pixels away is on the edge of ink; shadow is softer. */
const INK_EDGE_CONTRAST: number = 0.15;
/** Largest share of ink edges that may turn into background. */
const MAX_LOST_INK_EDGES: number = 0.05;

interface TileGrid {
	readonly tileSize: number;
	readonly columns: number;
	readonly rows: number;
	/** Red, green and blue of the paper in each tile, row by row. */
	readonly colors: Float32Array;
	/** Whether each tile shows some white, row by row. */
	readonly hasWhite: readonly boolean[];
}

/**
 * Lightens a seal photographed on grey, yellowish, or unevenly lit paper in
 * place, as if it had been scanned on white paper, so that the white background
 * removal then works on it. Returns false and leaves the pixels alone when
 * there is nothing to correct (transparent pixels, or paper that is already
 * white) and when the paper cannot be told apart from the rest.
 */
export function whitenPhotographedPaper(
	rgba: Uint8ClampedArray,
	width: number,
	height: number
): boolean {
	if (width < 1 || height < 1 || rgba.length < width * height * 4) return false;
	for (let index: number = 3; index < rgba.length; index += 4) {
		if (rgba[index] < 250) return false;
	}
	const grid: TileGrid = readTiles(rgba, width, height);
	const area: Set<number> = largestPaperArea(grid);
	const rim: Set<number> = paperRim(area, grid);
	const paper: Set<number> = withoutEnclosedInk(area, rim, grid);
	if ([...paper].every((tile: number): boolean => !rim.has(tile) || grid.hasWhite[tile])) {
		return false;
	}
	continuePaperUnderInk(paper, grid);

	const whitened: Uint8ClampedArray = divideByPaper(rgba, width, height, grid);
	let paperPixels: number = 0;
	for (let offset: number = 0; offset < whitened.length; offset += 4) {
		if (isWhitePixel(whitened, offset)) paperPixels += 1;
	}
	if (paperPixels < width * height * MIN_PAPER_SHARE) return false;
	if (losesInkEdges(rgba, whitened, width, height)) return false;
	rgba.set(whitened);
	return true;
}

function isWhitePixel(rgba: Uint8ClampedArray, offset: number): boolean {
	return Math.min(rgba[offset], rgba[offset + 1], rgba[offset + 2]) >= WHITE_BACKGROUND_LEVEL;
}

function readTiles(rgba: Uint8ClampedArray, width: number, height: number): TileGrid {
	const tileSize: number = Math.max(4, Math.ceil(Math.max(width, height) / GRID_TILES));
	const columns: number = Math.ceil(width / tileSize);
	const rows: number = Math.ceil(height / tileSize);
	const colors: Float32Array = new Float32Array(columns * rows * 3);
	const hasWhite: boolean[] = [];
	for (let tile: number = 0; tile < columns * rows; tile += 1) {
		const left: number = (tile % columns) * tileSize;
		const top: number = Math.floor(tile / columns) * tileSize;
		const right: number = Math.min(width, left + tileSize);
		const bottom: number = Math.min(height, top + tileSize);
		const pixels: number = (right - left) * (bottom - top);
		const histograms: Uint32Array[] = [0, 1, 2].map((): Uint32Array => new Uint32Array(256));
		let whitePixels: number = 0;
		for (let y: number = top; y < bottom; y += 1) {
			for (let x: number = left; x < right; x += 1) {
				const offset: number = (y * width + x) * 4;
				histograms.forEach((histogram: Uint32Array, channel: number): void => {
					histogram[rgba[offset + channel]] += 1;
				});
				if (isWhitePixel(rgba, offset)) whitePixels += 1;
			}
		}
		histograms.forEach((histogram: Uint32Array, channel: number): void => {
			let level: number = 255;
			let lighter: number = histogram[level];
			while (lighter < pixels * PAPER_LIGHT_SHARE) lighter += histogram[(level -= 1)];
			colors[tile * 3 + channel] = level;
		});
		hasWhite.push(whitePixels >= pixels * WHITE_SHARE);
	}
	return { tileSize, columns, rows, colors, hasWhite };
}

function isEdge(tile: number, { columns, rows }: TileGrid): boolean {
	const column: number = tile % columns;
	return column === 0 || column === columns - 1 || tile < columns || tile >= columns * (rows - 1);
}

function neighbours(tile: number, { columns, rows }: TileGrid): number[] {
	const column: number = tile % columns;
	return [
		...(column > 0 ? [tile - 1] : []),
		...(column < columns - 1 ? [tile + 1] : []),
		...(tile >= columns ? [tile - columns] : []),
		...(tile < columns * (rows - 1) ? [tile + columns] : [])
	];
}

function tileLight(tile: number, { colors }: TileGrid): number {
	return colors[tile * 3] + colors[tile * 3 + 1] + colors[tile * 3 + 2];
}

/** Finds the largest group of paper-like tiles that differ from each other only by light. */
function largestPaperArea(grid: TileGrid): Set<number> {
	const { colors, hasWhite } = grid;
	const looksLikePaper = (tile: number): boolean => {
		const channels: Float32Array = colors.subarray(tile * 3, tile * 3 + 3);
		const darkest: number = Math.min(...channels);
		return darkest >= MIN_PAPER_CHANNEL && darkest >= Math.max(...channels) * MIN_PAPER_NEUTRALITY;
	};
	const differsByLight = (from: number, to: number): boolean => {
		const ratios: number[] = [0, 1, 2].map(
			(channel: number): number => colors[to * 3 + channel] / colors[from * 3 + channel]
		);
		const low: number = Math.min(...ratios);
		const high: number = Math.max(...ratios);
		return (
			low >= MIN_PAPER_STEP && high <= 1 / MIN_PAPER_STEP && low >= high * MIN_PAPER_TINT_MATCH
		);
	};

	const visited: Set<number> = new Set();
	let largest: Set<number> = new Set();
	for (let start: number = 0; start < hasWhite.length; start += 1) {
		if (visited.has(start) || !looksLikePaper(start)) continue;
		// Iterating a Set also visits the tiles added on the way.
		const area: Set<number> = new Set([start]);
		for (const tile of area) {
			visited.add(tile);
			for (const next of neighbours(tile, grid)) {
				if (looksLikePaper(next) && differsByLight(tile, next)) area.add(next);
			}
		}
		if (area.size > largest.size) largest = area;
	}
	return largest;
}

/**
 * Finds the tiles where the paper ends: at the edge of the picture or, for a
 * sheet that lies within it, at the darker desk around it. There are none when
 * the surroundings are lighter, because the area is then ink on lighter paper.
 */
function paperRim(area: ReadonlySet<number>, grid: TileGrid): Set<number> {
	const edge: number[] = [...grid.hasWhite.keys()].filter((tile) => isEdge(tile, grid));
	const rim: Set<number> = new Set(edge.filter((tile: number): boolean => area.has(tile)));
	if (rim.size > 0) return rim;
	const surroundings: Set<number> = new Set(edge);
	for (const tile of surroundings) {
		for (const next of neighbours(tile, grid)) {
			if (!area.has(next)) surroundings.add(next);
			else if (tileLight(tile, grid) < tileLight(next, grid)) rim.add(next);
			else return new Set();
		}
	}
	return rim;
}

/**
 * Leaves out tiles that are darker than the paper all around them. Pale black
 * ink has the tint of shadow, but shadow falls in from the rim of the paper and
 * a solid patch of ink does not.
 */
function withoutEnclosedInk(
	area: ReadonlySet<number>,
	rim: ReadonlySet<number>,
	grid: TileGrid
): Set<number> {
	const light = (tile: number): number => tileLight(tile, grid);
	// The lightest tile that the darkest way out to the rim has to cross.
	const crossing: number[] = grid.hasWhite.map((_, tile: number): number =>
		rim.has(tile) ? light(tile) : Infinity
	);
	let settled: boolean = false;
	while (!settled) {
		settled = true;
		for (const tile of area) {
			const outside: number = Math.min(
				...neighbours(tile, grid).map((next: number): number => crossing[next])
			);
			const lowest: number = Math.max(light(tile), outside);
			if (lowest < crossing[tile]) {
				crossing[tile] = lowest;
				settled = false;
			}
		}
	}
	return new Set(
		[...area].filter(
			(tile: number): boolean => light(tile) >= crossing[tile] * (1 - PAPER_UNEVENNESS)
		)
	);
}

/** Replaces the colour of the tiles outside `paper` with that of the paper around them. */
function continuePaperUnderInk(paper: ReadonlySet<number>, grid: TileGrid): void {
	const { colors, hasWhite } = grid;
	const known: Set<number> = new Set(paper);
	while (known.size < hasWhite.length) {
		const reached: Map<number, number[]> = new Map();
		hasWhite.forEach((_, tile: number): void => {
			const sources: number[] = neighbours(tile, grid).filter((next) => known.has(next));
			if (!known.has(tile) && sources.length > 0) reached.set(tile, sources);
		});
		for (const [tile, sources] of reached) {
			for (let channel: number = 0; channel < 3; channel += 1) {
				let sum: number = 0;
				for (const source of sources) sum += colors[source * 3 + channel];
				colors[tile * 3 + channel] = sum / sources.length;
			}
			known.add(tile);
		}
	}
}

/** Scales each pixel so that the paper under it, blended between tiles, becomes white. */
function divideByPaper(
	rgba: Uint8ClampedArray,
	width: number,
	height: number,
	{ tileSize, columns, rows, colors }: TileGrid
): Uint8ClampedArray {
	const result: Uint8ClampedArray = new Uint8ClampedArray(rgba);
	for (let y: number = 0; y < height; y += 1) {
		const row: number = Math.min(rows - 1, Math.max(0, (y + 0.5) / tileSize - 0.5));
		const top: number = Math.floor(row) * columns;
		const bottom: number = Math.min(rows - 1, Math.floor(row) + 1) * columns;
		for (let x: number = 0; x < width; x += 1) {
			const column: number = Math.min(columns - 1, Math.max(0, (x + 0.5) / tileSize - 0.5));
			const left: number = Math.floor(column);
			const right: number = Math.min(columns - 1, left + 1);
			for (let channel: number = 0; channel < 3; channel += 1) {
				const blend = (rowStart: number): number =>
					colors[(rowStart + left) * 3 + channel] * (1 - (column - left)) +
					colors[(rowStart + right) * 3 + channel] * (column - left);
				const paper: number =
					blend(top) * (1 - (row - Math.floor(row))) + blend(bottom) * (row - Math.floor(row));
				const offset: number = (y * width + x) * 4 + channel;
				result[offset] = (rgba[offset] * 255) / paper;
			}
		}
	}
	return result;
}

/** Whether ink was taken for shadowed paper, so that its edges would vanish with the paper. */
function losesInkEdges(
	rgba: Uint8ClampedArray,
	whitened: Uint8ClampedArray,
	width: number,
	height: number
): boolean {
	const light = (x: number, y: number): number => {
		if (x < 0 || y < 0 || x >= width || y >= height) return 0;
		const offset: number = (y * width + x) * 4;
		return rgba[offset] + rgba[offset + 1] + rgba[offset + 2];
	};
	let edges: number = 0;
	let lost: number = 0;
	for (let y: number = 0; y < height; y += 1) {
		for (let x: number = 0; x < width; x += 1) {
			const around: number = Math.max(
				light(x - 2, y),
				light(x + 2, y),
				light(x, y - 2),
				light(x, y + 2)
			);
			if (light(x, y) >= around * (1 - INK_EDGE_CONTRAST)) continue;
			edges += 1;
			if (isWhitePixel(whitened, (y * width + x) * 4)) lost += 1;
		}
	}
	return lost > edges * MAX_LOST_INK_EDGES;
}
