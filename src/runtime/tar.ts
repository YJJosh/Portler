/**
 * Unpacks a runtime's .tar.gz with Node alone. Only what a runtime archive holds is accepted: files, folders, symlinks
 * and hardlinks under one top folder, which is left out. A path or link that would land outside the target, or a
 * write through a symlink the archive made, fails the whole unpack.
 */
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createGunzip } from 'node:zlib';

const BLOCK = 512;

/** Reads exact byte counts from a stream of chunks. */
class ByteReader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private readonly source: AsyncIterator<Buffer>;

  constructor(source: AsyncIterable<Buffer>) {
    this.source = source[Symbol.asyncIterator]();
  }

  private async fill(bytes: number): Promise<void> {
    while (this.buffer.length < bytes && !this.ended) {
      const next = await this.source.next();
      if (next.done) this.ended = true;
      else this.buffer = this.buffer.length === 0 ? next.value : Buffer.concat([this.buffer, next.value]);
    }
  }

  /** Exactly `bytes`, or null at a clean end of the stream. */
  async take(bytes: number): Promise<Buffer | null> {
    await this.fill(bytes);
    if (this.buffer.length === 0 && this.ended) return null;
    if (this.buffer.length < bytes) throw new Error('the archive ends in the middle of an entry');
    const out = this.buffer.subarray(0, bytes);
    this.buffer = this.buffer.subarray(bytes);
    return out;
  }

  /** `bytes` in pieces, for file contents that need not sit in memory at once. */
  async *pieces(bytes: number): AsyncGenerator<Buffer> {
    let left = bytes;
    while (left > 0) {
      if (this.buffer.length === 0) await this.fill(1);
      if (this.buffer.length === 0) throw new Error('the archive ends in the middle of an entry');
      const piece = this.buffer.subarray(0, Math.min(left, this.buffer.length));
      this.buffer = this.buffer.subarray(piece.length);
      left -= piece.length;
      yield piece;
    }
  }

  async skip(bytes: number): Promise<void> {
    for await (const piece of this.pieces(bytes)) void piece;
  }

  /** Closes the file behind the stream, also when unpacking stops early. */
  async close(): Promise<void> {
    await this.source.return?.();
  }
}

function text(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
}

function octal(block: Buffer, start: number, length: number): number {
  if (block[start]! & 0x80) throw new Error('the archive has an entry too large to unpack');
  const value = text(block, start, length).trim();
  if (value === '') return 0;
  if (!/^[0-7]+$/.test(value)) throw new Error('the archive has a broken header');
  return Number.parseInt(value, 8);
}

function checksumOk(block: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  return sum === octal(block, 148, 8);
}

/** pax records: `<length> <key>=<value>\n`. */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number(data.subarray(offset, space).toString('ascii'));
    if (!Number.isInteger(length) || length <= 0 || offset + length > data.length) throw new Error('the archive has a broken pax header');
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

function padding(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

/** The entry's path below the top folder, with `/` separators; '' for the top folder; throws for anything outside it. */
function innerPath(name: string, top: string): string {
  const parts = name.split('/').filter((part) => part !== '' && part !== '.');
  if (name.startsWith('/') || parts.includes('..')) throw new Error(`the archive has an entry outside its folder: ${name}`);
  if (parts[0] !== top) throw new Error(`the archive has an entry outside "${top}/": ${name}`);
  return parts.slice(1).join('/');
}

async function readAll(reader: ByteReader, size: number): Promise<Buffer> {
  const data = await reader.take(size);
  if (data === null) throw new Error('the archive ends in the middle of an entry');
  await reader.skip(padding(size));
  return Buffer.from(data);
}

interface Entry {
  type: string;
  size: number;
  name: string;
  link: string;
  mode: number;
}

/** The archive's entries, with long names and pax records applied. The caller reads or skips each entry's data and
 * padding before asking for the next. */
async function* entries(reader: ByteReader): AsyncGenerator<Entry> {
  let longName: string | undefined;
  let longLink: string | undefined;
  let pax = new Map<string, string>();

  for (;;) {
    const header = await reader.take(BLOCK);
    if (header === null || header.every((byte) => byte === 0)) return;
    if (!checksumOk(header)) throw new Error('the archive has a header with a wrong checksum');

    const type = String.fromCharCode(header[156]!);
    const describesNext = type === 'L' || type === 'K' || type === 'x' || type === 'g';
    const size = pax.has('size') && !describesNext ? Number(pax.get('size')) : octal(header, 124, 12);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('the archive has a broken header');

    // Entries that describe the next one.
    if (describesNext) {
      const data = await readAll(reader, size);
      if (type === 'L') longName = text(data, 0, data.length);
      else if (type === 'K') longLink = text(data, 0, data.length);
      else if (type === 'x') pax = paxRecords(data);
      continue;
    }

    const ustar = header.subarray(257, 262).toString('ascii') === 'ustar';
    const prefix = ustar ? text(header, 345, 155) : '';
    const written = text(header, 0, 100);
    const name = pax.get('path') ?? longName ?? (prefix ? `${prefix}/${written}` : written);
    const link = pax.get('linkpath') ?? longLink ?? text(header, 157, 100);
    const mode = octal(header, 100, 8);
    longName = undefined;
    longLink = undefined;
    pax = new Map();
    yield { type, size, name, link, mode };
  }
}

/** Unpacks `archive` (.tar.gz) into `target`, an empty folder, leaving out the top folder `top` every entry is under. */
export async function extractTarGz(archive: string, target: string, top: string): Promise<void> {
  await withArchive(archive, (reader) => unpack(reader, target, top));
}

/** Opens `archive` (.tar.gz) for reading, and closes it whatever `use` does. */
async function withArchive<T>(archive: string, use: (reader: ByteReader) => Promise<T>): Promise<T> {
  const file = createReadStream(archive);
  const gunzip = createGunzip();
  // pipe() passes on neither a read error nor the end of reading.
  file.on('error', (error) => gunzip.destroy(error));
  const reader = new ByteReader(file.pipe(gunzip));
  try {
    return await use(reader);
  } finally {
    await reader.close();
    file.destroy();
  }
}

/** Writes the one regular file at the archive's top level called `name` to `destination`, a new file, as an
 * executable. Fails when there is no such entry, more than one, or one larger than `maxBytes`. */
export async function extractFileFromTarGz(archive: string, name: string, destination: string, maxBytes: number): Promise<void> {
  await withArchive(archive, async (reader) => {
    let found = false;
    for await (const entry of entries(reader)) {
      if (entry.name !== name && entry.name !== `./${name}`) {
        await reader.skip(entry.size + padding(entry.size));
        continue;
      }
      if (found) throw new Error(`the archive has "${name}" more than once`);
      if (entry.type !== '0' && entry.type !== '\0' && entry.type !== '7') throw new Error(`"${name}" in the archive is not a regular file`);
      if (entry.size > maxBytes) throw new Error(`"${name}" in the archive is larger than ${maxBytes} bytes`);
      found = true;
      // `wx`: never writes through a file or link already at `destination`.
      const handle = await fs.open(destination, 'wx', 0o755);
      try {
        for await (const piece of reader.pieces(entry.size)) {
          for (let written = 0; written < piece.length; ) written += (await handle.write(piece, written)).bytesWritten;
        }
      } finally {
        await handle.close();
      }
      await reader.skip(padding(entry.size));
    }
    if (!found) throw new Error(`the archive has no "${name}"`);
  });
}

// macOS disks ignore case and Unicode normalization by default, so `E/x` there goes through a link named `e`. An archive
// with two spellings of one folded path is refused, so on a disk that keeps them apart folding changes no lookup.
// Upper then lower case also joins ς/σ, ſ/s and ϐ/β, as Unicode case folding does; folding too much only refuses more.
// Repeated until stable: ẞ folds to ß, which folds on to ss.
function fold(inner: string): string {
  let folded = inner;
  for (let previous = ''; previous !== folded; ) {
    previous = folded;
    folded = folded.normalize('NFC').toUpperCase().toLowerCase();
  }
  return folded;
}

/** Whether following the link at `linkPath`, and every archive link it leads through, stays below the target.
 * `links` maps folded paths to link targets. */
function staysInside(links: ReadonlyMap<string, string>, linkPath: string): boolean {
  const resolved: string[] = [];
  let pending = [...linkPath.split('/').slice(0, -1), ...links.get(fold(linkPath))!.split('/')];
  let hops = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (resolved.length === 0) return false;
      resolved.pop();
      continue;
    }
    resolved.push(part);
    const link = links.get(fold(resolved.join('/')));
    if (link === undefined) continue;
    // A loop never stays anywhere; the OS gives up after a similar count.
    if ((hops += 1) > 40) return false;
    resolved.pop();
    pending = [...link.split('/'), ...pending];
  }
  return true;
}

async function unpack(reader: ByteReader, target: string, top: string): Promise<void> {
  const realTarget = await fs.realpath(target);
  const madeDirs = new Set<string>();
  // The disk has the last word: whatever the name checks miss, a folder is only made below a real path inside the target.
  const makeDir = async (dir: string): Promise<void> => {
    if (madeDirs.has(dir)) return;
    let existing = dir;
    while (!(await fs.lstat(existing).then(() => true, () => false))) existing = path.dirname(existing);
    const real = await fs.realpath(existing).catch(() => '');
    if (real !== realTarget && !real.startsWith(`${realTarget}${path.sep}`)) throw new Error(`the archive writes through a link it made: ${path.relative(target, dir)}`);
    await fs.mkdir(dir, { recursive: true, mode: 0o755 });
    madeDirs.add(dir);
  };
  const symlinks = new Map<string, string>();
  const linkNames: string[] = [];
  const spellings = new Map<string, string>();
  const checkSpelling = (inner: string): void => {
    const parts = inner.split('/');
    for (let i = 1; i <= parts.length; i += 1) {
      const exact = parts.slice(0, i).join('/');
      const seen = spellings.get(fold(exact));
      if (seen === undefined) spellings.set(fold(exact), exact);
      else if (seen !== exact) throw new Error(`the archive has paths that differ only in case or Unicode form: ${seen} and ${exact}`);
    }
  };
  const throughSymlink = (inner: string): boolean => {
    const parts = fold(inner).split('/');
    return parts.some((_, i) => symlinks.has(parts.slice(0, i + 1).join('/')));
  };
  for await (const { type, size, name, link, mode } of entries(reader)) {
    const inner = innerPath(name, top);
    if (inner === '') {
      await reader.skip(size + padding(size));
      continue;
    }
    checkSpelling(inner);
    if (throughSymlink(inner)) throw new Error(`the archive writes through a link it made: ${name}`);
    const destination = path.join(target, ...inner.split('/'));

    if (type === '5') {
      await makeDir(destination);
      await reader.skip(size + padding(size));
    } else if (type === '0' || type === '\0' || type === '7') {
      await makeDir(path.dirname(destination));
      // `wx`: a second entry for a path fails instead of writing through what the first made.
      const handle = await fs.open(destination, 'wx', mode & 0o111 ? 0o755 : 0o644);
      try {
        for await (const piece of reader.pieces(size)) await handle.write(piece);
      } finally {
        await handle.close();
      }
      await reader.skip(padding(size));
    } else if (type === '2') {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(inner), link));
      if (link === '' || link.startsWith('/') || resolved === '..' || resolved.startsWith('../')) {
        throw new Error(`the archive has a link pointing outside its folder: ${name} -> ${link}`);
      }
      await makeDir(path.dirname(destination));
      await fs.symlink(link, destination);
      symlinks.set(fold(inner), link);
      linkNames.push(inner);
      await reader.skip(size + padding(size));
    } else if (type === '1') {
      const source = innerPath(link, top);
      if (source === '' || throughSymlink(source)) throw new Error(`the archive has a hard link it cannot unpack: ${name} -> ${link}`);
      await makeDir(path.dirname(destination));
      await makeDir(path.dirname(path.join(target, ...source.split('/'))));
      await fs.link(path.join(target, ...source.split('/')), destination);
      await reader.skip(size + padding(size));
    } else {
      throw new Error(`the archive has an entry of a kind a runtime does not need (type ${JSON.stringify(type)}): ${name}`);
    }
  }
  // Each link was checked alone; together, one can lead through another out of the target.
  for (const linkPath of linkNames) {
    if (!staysInside(symlinks, linkPath)) throw new Error(`the archive has a link leading outside its folder: ${linkPath} -> ${symlinks.get(fold(linkPath))}`);
  }
}
