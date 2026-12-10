/** Reads zip archives with Node alone, as entries for the unpacker in archive.ts: stored and deflated files, with
 * Zip64 sizes, every file's size and CRC-32 checked. Layout: PKWARE's APPNOTE.TXT. */
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createInflateRaw, crc32 } from 'node:zlib';
import type { ArchiveEntry } from './archive.ts';

const END_OF_DIRECTORY = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_END = 0x06064b50;
const CENTRAL_HEADER = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
/** The end record and the longest comment it may have. */
const TAIL_BYTES = 22 + 0xffff;
const MAX_DIRECTORY_BYTES = 64 * 1024 ** 2;
const MAX_LINK_BYTES = 4096;
const UNIX = 3;

interface CentralEntry {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number;
  mode: number;
  type: ArchiveEntry['type'];
}

async function readAt(handle: fs.FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, position + read);
    if (bytesRead === 0) throw new Error('the zip archive ends early');
    read += bytesRead;
  }
  return buffer;
}

function number64(buffer: Buffer, offset: number): number {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('the zip archive is too large to unpack');
  return Number(value);
}

async function directory(handle: fs.FileHandle, fileSize: number): Promise<{ count: number; offset: number; size: number }> {
  const tailLength = Math.min(fileSize, TAIL_BYTES);
  const tail = await readAt(handle, fileSize - tailLength, tailLength);
  let end = -1;
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    // The record ends the file: its comment runs to the end, so the signature inside a comment is not taken for it.
    if (tail.readUInt32LE(i) === END_OF_DIRECTORY && tail.readUInt16LE(i + 20) === tail.length - i - 22) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('the zip archive has no central directory');
  let count = tail.readUInt16LE(end + 10);
  let size = tail.readUInt32LE(end + 12);
  let offset = tail.readUInt32LE(end + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const locatorAt = fileSize - tailLength + end - 20;
    if (locatorAt < 0) throw new Error('the zip archive has a broken Zip64 end record');
    const locator = await readAt(handle, locatorAt, 20);
    if (locator.readUInt32LE(0) !== ZIP64_LOCATOR) throw new Error('the zip archive has a broken Zip64 end record');
    const record = await readAt(handle, number64(locator, 8), 56);
    if (record.readUInt32LE(0) !== ZIP64_END) throw new Error('the zip archive has a broken Zip64 end record');
    count = number64(record, 32);
    size = number64(record, 40);
    offset = number64(record, 48);
  }
  if (size > MAX_DIRECTORY_BYTES || offset + size > fileSize) throw new Error('the zip archive has a broken central directory');
  return { count, offset, size };
}

// One entry at a time, so the unpacker's entry cap stops a directory of millions before they are all in memory.
function* centralEntries(data: Buffer, count: number): Generator<CentralEntry> {
  let at = 0;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== CENTRAL_HEADER) throw new Error('the zip archive has a broken central directory');
    const madeBy = data.readUInt16LE(at + 4) >> 8;
    const flags = data.readUInt16LE(at + 8);
    const method = data.readUInt16LE(at + 10);
    const crc = data.readUInt32LE(at + 16);
    let compressedSize = data.readUInt32LE(at + 20);
    let size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const extraLength = data.readUInt16LE(at + 30);
    const commentLength = data.readUInt16LE(at + 32);
    const external = data.readUInt32LE(at + 38);
    let offset = data.readUInt32LE(at + 42);
    if (at + 46 + nameLength + extraLength + commentLength > data.length) throw new Error('the zip archive has a broken central directory');
    const name = data.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    // Zip64 sizes and offset, each present only where the 32-bit field is all ones.
    const extra = data.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength);
    for (let e = 0; e + 4 <= extra.length; ) {
      const id = extra.readUInt16LE(e);
      const length = extra.readUInt16LE(e + 2);
      if (e + 4 + length > extra.length) throw new Error('the zip archive has a broken central directory');
      if (id === 0x0001) {
        let field = e + 4;
        const read64 = (): number => {
          if (field + 8 > e + 4 + length) throw new Error('the zip archive has a broken Zip64 field');
          const value = number64(extra, field);
          field += 8;
          return value;
        };
        if (size === 0xffffffff) size = read64();
        if (compressedSize === 0xffffffff) compressedSize = read64();
        if (offset === 0xffffffff) offset = read64();
      }
      e += 4 + length;
    }
    const unixMode = madeBy === UNIX ? external >>> 16 : 0;
    const kind = unixMode & 0o170000;
    // As in a tar: no devices, pipes or sockets.
    if (kind !== 0 && kind !== 0o100000 && kind !== 0o040000 && kind !== 0o120000) throw new Error(`${name} in the zip archive is a special file, which Portler does not unpack`);
    const type: ArchiveEntry['type'] = kind === 0o120000 ? 'symlink' : kind === 0o040000 || name.endsWith('/') ? 'dir' : 'file';
    const mode = unixMode & 0o777 || (type === 'dir' ? 0o755 : 0o644);
    yield { name, method, flags, crc, compressedSize, size, offset, mode, type };
    at += 46 + nameLength + extraLength + commentLength;
  }
}

async function* fileContent(archive: string, handle: fs.FileHandle, entry: CentralEntry): AsyncGenerator<Buffer> {
  if (entry.flags & 0x1) throw new Error(`${entry.name} in the zip archive is encrypted`);
  if (entry.method !== 0 && entry.method !== 8) throw new Error(`${entry.name} in the zip archive uses compression method ${entry.method}, which Portler cannot read`);
  const local = await readAt(handle, entry.offset, 30);
  if (local.readUInt32LE(0) !== LOCAL_HEADER) throw new Error(`the zip archive has a broken entry: ${entry.name}`);
  const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  if (entry.compressedSize === 0) {
    if (entry.size !== 0 || entry.crc !== 0) throw new Error(`${entry.name} in the zip archive does not match its size`);
    return;
  }
  const raw = createReadStream(archive, { start, end: start + entry.compressedSize - 1 });
  const stream = entry.method === 8 ? raw.pipe(createInflateRaw()) : raw;
  if (stream !== raw) raw.on('error', (error) => stream.destroy(error));
  let size = 0;
  let crc = 0;
  try {
    for await (const chunk of stream) {
      const piece = chunk as Buffer;
      size += piece.length;
      if (size > entry.size) throw new Error(`${entry.name} in the zip archive is larger than it says`);
      crc = crc32(piece, crc);
      yield piece;
    }
  } finally {
    raw.destroy();
    stream.destroy();
  }
  if (size !== entry.size || crc >>> 0 !== entry.crc) throw new Error(`${entry.name} in the zip archive does not match its size or CRC-32`);
}

/** The archive's entries, in the order of its central directory. */
export async function* zipEntries(archive: string): AsyncGenerator<ArchiveEntry> {
  const handle = await fs.open(archive, 'r');
  try {
    const { size: fileSize } = await handle.stat();
    const { count, offset, size } = await directory(handle, fileSize);
    for (const entry of centralEntries(await readAt(handle, offset, size), count)) {
      if (entry.type === 'symlink') {
        if (entry.size > MAX_LINK_BYTES) throw new Error(`${entry.name} in the zip archive is a link with a too long target`);
        const pieces: Buffer[] = [];
        for await (const piece of fileContent(archive, handle, entry)) pieces.push(piece);
        yield { type: 'symlink', name: entry.name, link: Buffer.concat(pieces).toString('utf8'), mode: entry.mode, size: 0, content: async function* () {} };
        continue;
      }
      yield {
        type: entry.type,
        name: entry.name,
        link: '',
        mode: entry.mode,
        size: entry.type === 'file' ? entry.size : 0,
        content: () => (entry.type === 'file' ? fileContent(archive, handle, entry) : (async function* () {})()),
      };
    }
  } finally {
    await handle.close();
  }
}
