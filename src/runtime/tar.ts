/** Reads tar archives (gzip or xz compressed) with Node alone, as entries for the unpacker in archive.ts. */
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createGunzip } from 'node:zlib';
import type { ArchiveEntry } from './archive.ts';
import { xzChunks } from './xz.ts';
import { writeAll } from '../util/write-all.ts';

const BLOCK = 512;
/** A long name, long link or pax record set, which Portler reads into memory; real ones are a few hundred bytes. */
const MAX_HEADER_ENTRY_BYTES = 1024 ** 2;
const MAX_HEADERS_IN_A_ROW = 16;
/** The decompressed size of a runtime archive: several times the largest (a .NET SDK unpacks to under 1 GiB). */
export const MAX_TAR_BYTES = 8 * 1024 ** 3;

/** Reads exact byte counts from a stream of chunks, up to `limit` bytes in all. */
class ByteReader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private received = 0;
  private readonly source: AsyncIterator<Buffer>;
  private readonly limit: number;

  constructor(source: AsyncIterable<Buffer>, limit: number) {
    this.source = source[Symbol.asyncIterator]();
    this.limit = limit;
  }

  private async next(): Promise<Buffer | undefined> {
    const next = await this.source.next();
    if (next.done) {
      this.ended = true;
      return undefined;
    }
    this.received += next.value.length;
    if (this.received > this.limit) throw new Error(`the archive unpacks to more than ${this.limit} bytes`);
    return next.value;
  }

  // The chunks are joined once, so a large read costs its size, not its size times the chunk count.
  private async fill(bytes: number): Promise<void> {
    if (this.buffer.length >= bytes || this.ended) return;
    const chunks = [this.buffer];
    let length = this.buffer.length;
    while (length < bytes && !this.ended) {
      const chunk = await this.next();
      if (chunk) {
        chunks.push(chunk);
        length += chunk.length;
      }
    }
    this.buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, length);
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

  /** Reads the stream to its end, so the decompressor checks its trailer (CRC, xz index) after the tar's end marker. */
  async drain(): Promise<void> {
    this.buffer = Buffer.alloc(0);
    while (!this.ended) await this.next();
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

const KINDS: Record<string, ArchiveEntry['type']> = { '0': 'file', '\0': 'file', '7': 'file', '5': 'dir', '2': 'symlink', '1': 'hardlink' };

/** The archive's entries, with long names and pax records applied. The caller reads or skips each entry's data and
 * padding before asking for the next. */
async function* entries(reader: ByteReader): AsyncGenerator<Entry> {
  let longName: string | undefined;
  let longLink: string | undefined;
  let pax = new Map<string, string>();
  // Header entries in a row, each up to MAX_HEADER_ENTRY_BYTES: no archive needs more than a few before an entry.
  let described = 0;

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
      described += 1;
      if (described > MAX_HEADERS_IN_A_ROW) throw new Error(`the archive has more than ${MAX_HEADERS_IN_A_ROW} header entries in a row`);
      if (size > MAX_HEADER_ENTRY_BYTES) throw new Error(`the archive has a header entry larger than ${MAX_HEADER_ENTRY_BYTES} bytes`);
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
    described = 0;
    yield { type, size, name, link, mode };
  }
}

export type TarCompression = 'gzip' | 'xz';

/** The decompressed bytes of `archive`, and how to close it early. */
function open(archive: string, compression: TarCompression): { source: AsyncIterable<Buffer>; close: () => void } {
  if (compression === 'xz') return { source: xzChunks(archive), close: () => {} };
  const file = createReadStream(archive);
  const gunzip = createGunzip();
  // pipe() passes on neither a read error nor the end of reading.
  file.on('error', (error) => gunzip.destroy(error));
  return {
    source: file.pipe(gunzip),
    close: () => {
      file.destroy();
      gunzip.destroy();
    },
  };
}

/** Opens `archive` for reading, and closes it whatever `use` does. */
async function withArchive<T>(archive: string, compression: TarCompression, limit: number, use: (reader: ByteReader) => Promise<T>): Promise<T> {
  const { source, close } = open(archive, compression);
  const reader = new ByteReader(source, limit);
  try {
    return await use(reader);
  } finally {
    await reader.close();
    close();
  }
}

/** The archive's entries for the unpacker; each entry's content must be read, or left, before asking for the next. */
export async function* tarEntries(archive: string, compression: TarCompression): AsyncGenerator<ArchiveEntry> {
  const { source, close } = open(archive, compression);
  const reader = new ByteReader(source, MAX_TAR_BYTES);
  try {
    for await (const entry of entries(reader)) {
      const type = KINDS[entry.type];
      if (type === undefined) throw new Error(`the archive has an entry of a kind a runtime does not need (type ${JSON.stringify(entry.type)}): ${entry.name}`);
      let left = type === 'file' ? entry.size : 0;
      const content = async function* (): AsyncGenerator<Buffer> {
        for await (const piece of reader.pieces(left)) {
          left -= piece.length;
          yield piece;
        }
      };
      yield { type, name: entry.name, link: entry.link, mode: entry.mode, size: type === 'file' ? entry.size : 0, content };
      // Whatever the unpacker did not read, and the padding.
      await reader.skip(left + (type === 'file' ? 0 : entry.size) + padding(entry.size));
    }
    await reader.drain();
  } finally {
    await reader.close();
    close();
  }
}

/** Writes the one regular file at the archive's top level called `name` to `destination`, a new file, as an
 * executable. Fails when there is no such entry, more than one, or one larger than `maxBytes`. */
export async function extractFileFromTarGz(archive: string, name: string, destination: string, maxBytes: number): Promise<void> {
  // Room for the file and the little a release archive has beside it.
  await withArchive(archive, 'gzip', maxBytes + 64 * 1024 ** 2, async (reader) => {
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
        for await (const piece of reader.pieces(entry.size)) await writeAll(handle, piece);
      } finally {
        await handle.close();
      }
      await reader.skip(padding(entry.size));
    }
    if (!found) throw new Error(`the archive has no "${name}"`);
  });
}
