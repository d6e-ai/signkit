import { join, normalize, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Parser, extract as tarExtract, type EntryData } from 'tar';
import { MAX_EXTRACT_ENTRIES, MAX_EXTRACT_UNCOMPRESSED_BYTES } from '../constants.js';
import { generic } from '../cli/errors.js';
import type { FileSystem } from '../runtime/fs.js';
import type { ReleaseManifest } from './manifest.js';

export interface ExtractedBundle {
	root: string;
	main: string;
	assetsDirectory: string;
	migrationsDirectory: string;
	configPath: string;
}

export interface BundleExtractor {
	extract(
		archive: Uint8Array,
		destDir: string,
		manifest: ReleaseManifest
	): Promise<ExtractedBundle>;
}

export interface ExtractLimits {
	maxUncompressedBytes?: number;
	maxEntries?: number;
}

const ALLOWED_TAR_TYPES = new Set(['File', 'OldFile', 'Directory', 'ContiguousFile']);
const REGULAR_FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);
// Besides file bytes, a tar stream holds a 512-byte header and at most 511 bytes of padding per
// member, the end-of-archive blocks, and the record padding that tar programs add at the end.
const TAR_STREAM_SLACK_BYTES = 64 * 1024;

export function createTarGzExtractor(fs: FileSystem): BundleExtractor {
	return {
		async extract(archive, destDir, manifest) {
			await fs.mkdir(destDir);
			await extractTarGz(archive, destDir);
			return locateBundle(fs, destDir, manifest);
		}
	};
}

export function isAllowedTarEntryType(type: string): boolean {
	return ALLOWED_TAR_TYPES.has(type);
}

export function isRegularTarFileType(type: string): boolean {
	return REGULAR_FILE_TYPES.has(type);
}

export async function extractTarGz(
	archive: Uint8Array,
	destDir: string,
	limits: ExtractLimits = {}
): Promise<void> {
	const root = resolve(destDir);
	const budget = createTarBudget(limits);
	await assertSafeTarContents(archive, root, budget);
	const extractBudget = createTarBudget(limits);
	await tarExtract({
		cwd: root,
		input: archive,
		strict: true,
		preservePaths: false,
		filter(entryPath, entry) {
			accountTarMember(entryPath, entry, root, extractBudget);
			return true;
		}
	});
}

/**
 * Reads the whole archive before anything is written. The stream must be gzip, each member is
 * checked, and the decompressed stream is bounded. The parser reports every member header that is
 * not a PAX or GNU extension, including types that tar skips on extraction, and gives each member
 * the extension headers that came before it.
 */
export async function assertSafeTarContents(
	archive: Uint8Array,
	root: string,
	budget: TarBudget = createTarBudget()
): Promise<void> {
	// With strict set, the parser throws on a bad checksum, a truncated body, or input that is not
	// tar, instead of skipping the header.
	const parser = new Parser({ strict: true });
	const maxStreamBytes = maxTarStreamBytes(budget);
	let streamBytes = 0;
	const drain = () => {
		for (let event = parser.next(); event; event = parser.next()) {
			if (event.type === 'entry') {
				accountTarMember(event.entry.path, event.entry, root, budget);
			}
		}
	};
	await pipeline(
		Readable.from([Buffer.from(archive)]),
		createGunzip(),
		async (chunks: AsyncIterable<Buffer>) => {
			for await (const chunk of chunks) {
				streamBytes += chunk.length;
				if (streamBytes > maxStreamBytes) {
					throw generic('archive uncompressed size exceeds limit');
				}
				parser.push(chunk);
				drain();
			}
			parser.end();
			drain();
		}
	);
}

function maxTarStreamBytes(budget: TarBudget): number {
	return budget.maxUncompressedBytes + (budget.maxEntries + 1) * 1024 + TAR_STREAM_SLACK_BYTES;
}

export function createTarBudget(limits: ExtractLimits = {}): TarBudget {
	return {
		entries: 0,
		uncompressedBytes: 0,
		maxEntries: limits.maxEntries ?? MAX_EXTRACT_ENTRIES,
		maxUncompressedBytes: limits.maxUncompressedBytes ?? MAX_EXTRACT_UNCOMPRESSED_BYTES
	};
}

export interface TarBudget {
	entries: number;
	uncompressedBytes: number;
	maxEntries: number;
	maxUncompressedBytes: number;
}

export function assertAllowedTarMember(entryPath: string, type: string | undefined): void {
	if (type === undefined || !isAllowedTarEntryType(type)) {
		throw generic(
			`refusing archive member ${entryPath}: type ${type ?? 'unknown'} is not a regular file or directory`
		);
	}
}

export function destinationUnderRoot(root: string, entryPath: string): string | undefined {
	const normalized = normalizeEntryPath(entryPath);
	if (normalized === undefined) {
		return undefined;
	}
	const rootResolved = resolve(root);
	const dest = resolve(rootResolved, normalized);
	const prefix = rootResolved.endsWith(sep) ? rootResolved : `${rootResolved}${sep}`;
	if (dest !== rootResolved && !dest.startsWith(prefix)) {
		return undefined;
	}
	return dest;
}

export function normalizeEntryPath(entryPath: string): string | undefined {
	const replaced = entryPath.replaceAll('\\', '/');
	if (
		replaced.includes('\0') ||
		replaced.startsWith('/') ||
		replaced.includes('..') ||
		/^[a-zA-Z]:/.test(replaced)
	) {
		return undefined;
	}
	const normalized = normalize(replaced);
	if (normalized.startsWith('..') || normalized.split(sep).includes('..') || normalized === '') {
		return undefined;
	}
	return normalized;
}

function accountTarMember(
	entryPath: string,
	entry: EntryData,
	root: string,
	budget: TarBudget
): void {
	// tar applies PAX and GNU long-name headers to the member after them instead of reporting them
	// as members, so refuse the member that carries one.
	if (entry.extended !== undefined || entry.globalExtended !== undefined) {
		throw generic(
			`refusing archive member ${entryPath}: PAX and GNU extension headers are not allowed`
		);
	}
	const type = entry.type;
	assertAllowedTarMember(entryPath, type);
	if (destinationUnderRoot(root, entryPath) === undefined) {
		throw generic(`refusing archive member with unsafe path: ${entryPath}`);
	}
	budget.entries += 1;
	if (budget.entries > budget.maxEntries) {
		throw generic('archive entry count exceeds limit');
	}
	if (isRegularTarFileType(type)) {
		const size = entry.size;
		if (!Number.isFinite(size) || size < 0) {
			throw generic(`archive regular file ${entryPath} is missing a usable size`);
		}
		budget.uncompressedBytes += size;
		if (budget.uncompressedBytes > budget.maxUncompressedBytes) {
			throw generic('archive uncompressed size exceeds limit');
		}
	}
}

async function locateBundle(
	fs: FileSystem,
	destDir: string,
	manifest: ReleaseManifest
): Promise<ExtractedBundle> {
	const main = join(destDir, manifest.worker.main);
	const assetsDirectory = join(destDir, manifest.worker.assetsDirectory);
	const migrationsDirectory = join(destDir, manifest.worker.migrationsDirectory);
	if (!(await fs.exists(main))) {
		throw generic(`extracted bundle is missing worker entry ${manifest.worker.main}`);
	}
	if (!(await fs.exists(assetsDirectory))) {
		throw generic(
			`extracted bundle is missing assets directory ${manifest.worker.assetsDirectory}`
		);
	}
	if (!(await fs.exists(migrationsDirectory))) {
		throw generic(
			`extracted bundle is missing migrations directory ${manifest.worker.migrationsDirectory}`
		);
	}
	return {
		root: destDir,
		main,
		assetsDirectory,
		migrationsDirectory,
		configPath: join(destDir, 'wrangler.jsonc')
	};
}
