import { mkdir, mkdtemp, readdir, readFile, rm, symlink, link, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { create as tarCreate, createSync as tarCreateSync, extract as tarExtract } from 'tar';
import { describe, expect, it, vi } from 'vitest';
import {
	assertAllowedTarMember,
	destinationUnderRoot,
	extractTarGz,
	normalizeEntryPath
} from '../src/release/extract.js';

// Pass-through spy, so a test can read the options that extraction gives tar.
vi.mock('tar', async (importOriginal) => {
	const actual = await importOriginal<typeof import('tar')>();
	return { ...actual, extract: vi.fn(actual.extract) };
});

// The fixtures below are written byte by byte, so a refusal does not depend on how the tar
// library under test writes archives.
function tarHeader(name: string, type: string, size: number, linkname = ''): Buffer {
	const header = Buffer.alloc(512);
	header.write(name, 0, 100, 'utf8');
	header.write('0000644\0', 100, 'ascii');
	header.write('0000000\0', 108, 'ascii');
	header.write('0000000\0', 116, 'ascii');
	header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
	header.write('00000000000\0', 136, 'ascii');
	header.write(type, 156, 'ascii');
	header.write(linkname, 157, 100, 'utf8');
	header.write('ustar\0', 257, 'ascii');
	header.write('00', 263, 'ascii');
	header.fill(' ', 148, 156);
	let sum = 0;
	for (const byte of header) sum += byte;
	header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
	return header;
}

function member(name: string, body: string | Uint8Array = '', type = '0', linkname = ''): Buffer {
	const data = Buffer.from(body);
	const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
	return Buffer.concat([tarHeader(name, type, data.length, linkname), data, padding]);
}

function paxRecords(fields: Record<string, string>): Buffer {
	return Buffer.concat(
		Object.entries(fields).map(([key, value]) => {
			const rest = Buffer.byteLength(` ${key}=${value}\n`);
			let digits = 1;
			while (String(rest + digits).length !== digits) digits += 1;
			return Buffer.from(`${rest + digits} ${key}=${value}\n`);
		})
	);
}

function tarBytes(...members: Buffer[]): Buffer {
	return Buffer.concat([...members, Buffer.alloc(1024)]);
}

function tarGz(...members: Buffer[]): Uint8Array {
	return new Uint8Array(gzipSync(tarBytes(...members)));
}

// Bytes that do not compress, so a gzip stream is long enough to break in the middle.
function noise(length: number): Buffer {
	const out = Buffer.alloc(length);
	let state = 0x12345678;
	for (let i = 0; i < length; i += 1) {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		out[i] = state >>> 24;
	}
	return out;
}

async function withDest(run: (dir: string, dest: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), 'create-signkit-tar-'));
	try {
		const dest = join(dir, 'dest');
		await mkdir(dest, { recursive: true });
		await run(dir, dest);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

// Collects errors that escape as uncaught exceptions or unhandled rejections while `run` works.
async function uncaughtDuring(run: () => Promise<void>): Promise<unknown[]> {
	const escaped: unknown[] = [];
	const collect = (error: unknown) => escaped.push(error);
	process.on('uncaughtException', collect);
	process.on('unhandledRejection', collect);
	try {
		await run();
		await new Promise((done) => setImmediate(done));
		await new Promise((done) => setTimeout(done, 20));
	} finally {
		process.off('uncaughtException', collect);
		process.off('unhandledRejection', collect);
	}
	return escaped;
}

describe('archive extraction safety', () => {
	it('rejects path traversal members', () => {
		expect(normalizeEntryPath('../etc/passwd')).toBeUndefined();
		expect(normalizeEntryPath('/etc/passwd')).toBeUndefined();
		expect(normalizeEntryPath('C:\\windows\\system32')).toBeUndefined();
		expect(normalizeEntryPath('worker/index.js')).toBe('worker/index.js');
		expect(destinationUnderRoot('/tmp/bundle', '../etc/passwd')).toBeUndefined();
		expect(destinationUnderRoot('/tmp/bundle', 'worker/index.js')).toBe(
			'/tmp/bundle/worker/index.js'
		);
	});

	it('rejects symlinks, hardlinks, devices, FIFOs, and other non-file types', () => {
		expect(() => assertAllowedTarMember('evil', 'SymbolicLink')).toThrow(/not a regular file/);
		expect(() => assertAllowedTarMember('evil', 'Link')).toThrow(/not a regular file/);
		expect(() => assertAllowedTarMember('evil', 'CharacterDevice')).toThrow(/not a regular file/);
		expect(() => assertAllowedTarMember('evil', 'BlockDevice')).toThrow(/not a regular file/);
		expect(() => assertAllowedTarMember('evil', 'FIFO')).toThrow(/not a regular file/);
		expect(() => assertAllowedTarMember('x', 'ExtendedHeader')).toThrow(/not a regular file/);
		expect(() => assertAllowedTarMember('g', 'GlobalExtendedHeader')).toThrow(/not a regular file/);
		expect(() => assertAllowedTarMember('L', 'NextFileHasLongPath')).toThrow(/not a regular file/);
		expect(() => assertAllowedTarMember('worker.js', 'File')).not.toThrow();
		expect(() => assertAllowedTarMember('assets', 'Directory')).not.toThrow();
	});

	it('extracts a bounded tar.gz into the destination directory', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'create-signkit-out-'));
		try {
			const source = await mkdtemp(join(dir, 'src-'));
			await writeFile(join(source, 'worker.js'), 'export default {}\n');
			const archivePath = join(dir, 'bundle.tar.gz');
			await tarCreate({ gzip: true, file: archivePath, cwd: source }, ['worker.js']);
			const bytes = new Uint8Array(await readFile(archivePath));
			const dest = join(dir, 'dest');
			await mkdir(dest, { recursive: true });
			await extractTarGz(bytes, dest);
			expect(await readFile(join(dest, 'worker.js'), 'utf8')).toBe('export default {}\n');
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('refuses a malicious archive containing a symlink', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'create-signkit-link-'));
		try {
			const source = await mkdtemp(join(dir, 'src-'));
			await symlink('/etc/passwd', join(source, 'link'));
			const archivePath = join(dir, 'evil.tar.gz');
			await tarCreate({ gzip: true, file: archivePath, cwd: source }, ['link']);
			const bytes = new Uint8Array(await readFile(archivePath));
			const dest = join(dir, 'dest');
			await mkdir(dest, { recursive: true });
			await expect(extractTarGz(bytes, dest)).rejects.toThrow(/not a regular file|unsafe path/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('refuses a malicious archive containing a hardlink', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'create-signkit-hard-'));
		try {
			const source = await mkdtemp(join(dir, 'src-'));
			await writeFile(join(source, 'target'), 'secret\n');
			await link(join(source, 'target'), join(source, 'hard'));
			const archivePath = join(dir, 'evil.tar.gz');
			// Build this adversarial fixture synchronously so the extraction test stays deterministic
			// (tar 7's async packer could finalize gzip twice while resolving hardlinks under load).
			tarCreateSync({ gzip: true, file: archivePath, cwd: source }, ['target', 'hard']);
			const bytes = new Uint8Array(await readFile(archivePath));
			const dest = join(dir, 'dest');
			await mkdir(dest, { recursive: true });
			await expect(extractTarGz(bytes, dest)).rejects.toThrow(/not a regular file/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('fails closed when uncompressed regular-file bytes exceed the limit', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'create-signkit-size-'));
		try {
			const source = await mkdtemp(join(dir, 'src-'));
			await writeFile(join(source, 'worker.js'), 'export default {}\n');
			const archivePath = join(dir, 'bundle.tar.gz');
			await tarCreate({ gzip: true, file: archivePath, cwd: source }, ['worker.js']);
			const bytes = new Uint8Array(await readFile(archivePath));
			const dest = join(dir, 'dest');
			await mkdir(dest, { recursive: true });
			await expect(extractTarGz(bytes, dest, { maxUncompressedBytes: 4 })).rejects.toThrow(
				/uncompressed size exceeds limit/
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('fails closed when the archive entry count exceeds the limit', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'create-signkit-count-'));
		try {
			const source = await mkdtemp(join(dir, 'src-'));
			await writeFile(join(source, 'a.js'), 'a\n');
			await writeFile(join(source, 'b.js'), 'b\n');
			await writeFile(join(source, 'c.js'), 'c\n');
			const archivePath = join(dir, 'bundle.tar.gz');
			await tarCreate({ gzip: true, file: archivePath, cwd: source }, ['a.js', 'b.js', 'c.js']);
			const bytes = new Uint8Array(await readFile(archivePath));
			const dest = join(dir, 'dest');
			await mkdir(dest, { recursive: true });
			await expect(extractTarGz(bytes, dest, { maxEntries: 2 })).rejects.toThrow(
				/entry count exceeds limit/
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('extracts hand-built files and directories with strict checks and relative paths only', async () => {
		await withDest(async (_dir, dest) => {
			vi.mocked(tarExtract).mockClear();
			const archive = tarGz(
				member('assets/', '', '5'),
				member('assets/app.js', 'app\n'),
				member('worker.js', 'worker\n')
			);
			await extractTarGz(archive, dest);
			expect(await readFile(join(dest, 'assets', 'app.js'), 'utf8')).toBe('app\n');
			expect(await readFile(join(dest, 'worker.js'), 'utf8')).toBe('worker\n');
			expect(tarExtract).toHaveBeenCalledTimes(1);
			expect(tarExtract).toHaveBeenCalledWith(
				expect.objectContaining({
					cwd: resolve(dest),
					strict: true,
					preservePaths: false,
					filter: expect.any(Function)
				})
			);
		});
	});

	it.each([
		['a parent reference', () => '../escape.js'],
		['a parent reference inside a directory', () => 'a/../../escape.js'],
		['an absolute path', (dir: string) => join(dir, 'escape.js')]
	])('refuses a member with %s and writes nothing', async (_label, pathFor) => {
		await withDest(async (dir, dest) => {
			const archive = tarGz(member('ok.js', 'ok\n'), member(pathFor(dir), 'evil\n'));
			await expect(extractTarGz(archive, dest)).rejects.toThrow(/unsafe path/);
			expect(await readdir(dest)).toEqual([]);
			expect(await readdir(dir)).toEqual(['dest']);
		});
	});

	it.each([
		[
			'a PAX header that renames the next file',
			() => [
				member('PaxHeader/safe.js', paxRecords({ path: '../escape.js' }), 'x'),
				member('safe.js', 'evil\n')
			]
		],
		[
			'a PAX header with only a comment',
			() => [member('PaxHeader/safe.js', paxRecords({ comment: 'c' }), 'x'), member('safe.js')]
		],
		[
			'an old-style extended header',
			() => [member('PaxHeader/safe.js', paxRecords({ comment: 'c' }), 'X'), member('safe.js')]
		],
		[
			'a global PAX header',
			() => [member('pax_global_header', paxRecords({ comment: 'c' }), 'g'), member('safe.js')]
		],
		[
			'a GNU long name',
			() => [
				member('././@LongLink', `${'a'.repeat(120)}.js\0`, 'L'),
				member('a'.repeat(99), 'ok\n')
			]
		],
		[
			'a GNU long link name',
			() => [member('././@LongLink', 'target\0', 'K'), member('safe.js', 'ok\n')]
		]
	])('refuses a member described by %s', async (_label, members) => {
		await withDest(async (dir, dest) => {
			await expect(extractTarGz(tarGz(...members()), dest)).rejects.toThrow(
				/PAX and GNU extension headers are not allowed/
			);
			expect(await readdir(dest)).toEqual([]);
			expect(await readdir(dir)).toEqual(['dest']);
		});
	});

	it.each([
		['6', 'FIFO'],
		['3', 'CharacterDevice'],
		['4', 'BlockDevice'],
		['D', 'GNUDumpDir'],
		['S', 'SparseFile'],
		['V', 'TapeVolumeHeader'],
		['M', 'ContinuationFile'],
		['N', 'OldGnuLongPath'],
		['I', 'Inode'],
		['A', 'SolarisACL'],
		['Z', 'Unsupported']
	])('refuses a member of type %s (%s), including types tar skips', async (code, name) => {
		await withDest(async (_dir, dest) => {
			const archive = tarGz(member('ok.js', 'ok\n'), member('odd', '', code));
			await expect(extractTarGz(archive, dest)).rejects.toThrow(
				`type ${name} is not a regular file or directory`
			);
			expect(await readdir(dest)).toEqual([]);
		});
	});

	it('checks every member before it writes any of them', async () => {
		await withDest(async (_dir, dest) => {
			const archive = tarGz(
				member('worker.js', 'ok\n'),
				member('link', '', '2', '/etc/passwd'),
				member('after.js', 'ok\n')
			);
			await expect(extractTarGz(archive, dest)).rejects.toThrow(
				/type SymbolicLink is not a regular file/
			);
			expect(await readdir(dest)).toEqual([]);
		});
	});

	const brokenGzip: [string, () => Uint8Array][] = [
		[
			'corrupted in the middle',
			() => {
				const bytes = tarGz(member('worker.js', noise(64 * 1024)));
				const middle = Math.floor(bytes.length / 2);
				bytes[middle] = (bytes[middle] ?? 0) ^ 0xff;
				return bytes;
			}
		],
		[
			'cut off in the middle',
			() => {
				const bytes = tarGz(member('worker.js', noise(64 * 1024)));
				return bytes.subarray(0, Math.floor(bytes.length / 2));
			}
		],
		['not gzip at all', () => new Uint8Array(tarBytes(member('worker.js', 'ok\n')))]
	];

	it.each(brokenGzip)(
		'returns an error without crashing for gzip %s',
		async (_label, archiveFor) => {
			await withDest(async (_dir, dest) => {
				const escaped = await uncaughtDuring(async () => {
					await expect(extractTarGz(archiveFor(), dest)).rejects.toThrow();
				});
				expect(escaped).toEqual([]);
				expect(await readdir(dest)).toEqual([]);
			});
		}
	);

	it('returns strict-mode tar errors without writing anything', async () => {
		await withDest(async (_dir, dest) => {
			const badChecksum = member('worker.js', 'ok\n');
			badChecksum.write('0000001\0', 148, 'ascii');
			const truncatedBody = Buffer.concat([tarHeader('worker.js', '0', 4096), Buffer.alloc(512)]);
			const escaped = await uncaughtDuring(async () => {
				await expect(
					extractTarGz(new Uint8Array(gzipSync(tarBytes(badChecksum))), dest)
				).rejects.toThrow(/checksum failure/);
				await expect(extractTarGz(new Uint8Array(gzipSync(truncatedBody)), dest)).rejects.toThrow(
					/Truncated input/
				);
			});
			expect(escaped).toEqual([]);
			expect(await readdir(dest)).toEqual([]);
		});
	});

	it('bounds the whole decompressed stream, including data after the end of the archive', async () => {
		await withDest(async (_dir, dest) => {
			const limits = { maxUncompressedBytes: 1024, maxEntries: 4 };
			const padded = new Uint8Array(
				gzipSync(Buffer.concat([tarBytes(member('worker.js', 'ok\n')), Buffer.alloc(2 << 20)]))
			);
			await expect(extractTarGz(padded, dest, limits)).rejects.toThrow(
				/uncompressed size exceeds limit/
			);
			expect(await readdir(dest)).toEqual([]);
			await extractTarGz(tarGz(member('worker.js', 'ok\n')), dest, limits);
			expect(await readFile(join(dest, 'worker.js'), 'utf8')).toBe('ok\n');
		});
	});
});
