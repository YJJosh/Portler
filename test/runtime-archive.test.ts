/** Unpacking zip and tar.xz runtime archives with Node alone. The fixtures are in test/fixtures/archives. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import { extractArchive, type ArchiveFormat } from '../src/runtime/archive.ts';
import { xzChunks } from '../src/runtime/xz.ts';

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'archives');
const TEXT_SHA256 = '1d7b63da5244b931f72144645217990a83b2627c874135ace2a94cbb00e6fa11';
const RANDOM_SHA256 = 'b26df339d8edee0cd910bc6c00bb400179a657f0a872be02393ad2cd68843748';

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true });
});

async function unpack(archive: string | Buffer, format: ArchiveFormat, root = 'top'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-archive-'));
  dirs.push(dir);
  const file = typeof archive === 'string' ? path.join(FIXTURES, archive) : path.join(dir, `archive.${format}`);
  if (typeof archive !== 'string') await fs.writeFile(file, archive);
  const out = path.join(dir, 'out');
  await fs.mkdir(out);
  await extractArchive(file, format, out, { root });
  return out;
}

async function sha256(file: string): Promise<string> {
  return createHash('sha256').update(await fs.readFile(file)).digest('hex');
}

async function assertTool(out: string): Promise<void> {
  assert.equal(await fs.readFile(path.join(out, 'bin/tool'), 'utf8'), '#!/bin/sh\necho tool\n');
  assert.equal((await fs.stat(path.join(out, 'bin/tool'))).mode & 0o777, 0o755);
  assert.equal((await fs.stat(path.join(out, 'lib/text.txt'))).mode & 0o777, 0o644);
  assert.equal(await fs.readlink(path.join(out, 'bin/alias')), '../lib/text.txt');
  assert.equal(await sha256(path.join(out, 'lib/text.txt')), TEXT_SHA256);
  assert.equal(await sha256(path.join(out, 'lib/random.bin')), RANDOM_SHA256);
}

describe('runtime archives: tar.xz and zip', () => {
  for (const file of ['tool.tar.xz', 'tool-blocks.tar.xz', 'tool-crc32.tar.xz']) {
    it(`unpacks ${file}`, async () => assertTool(await unpack(file, 'tar.xz')));
  }

  it('unpacks a zip with Unix modes, deflated and stored files and a symlink', async () => assertTool(await unpack('tool.zip', 'zip')));

  it('unpacks only the folder asked for', async () => {
    const out = await unpack('tool.zip', 'zip', 'top/lib');
    assert.deepEqual((await fs.readdir(out)).sort(), ['random.bin', 'text.txt']);
  });

  it('takes `*` as the top folder, whatever its name', async () => {
    assert.deepEqual((await fs.readdir(await unpack('tool.zip', 'zip', '*/lib'))).sort(), ['random.bin', 'text.txt']);
    await assertTool(await unpack('tool.tar.xz', 'tar.xz', '*'));
  });

  it('sets aside memory for an .xz dictionary only as data arrives', async () => {
    // tool.tar.xz with its block header saying 1 GiB: a few KB of data must not cost a GiB.
    const file = Buffer.from(await fs.readFile(path.join(FIXTURES, 'tool.tar.xz')));
    const start = 12;
    const headerSize = (file[start]! + 1) * 4;
    const flags = file[start + 1]!;
    let at = start + 2;
    const skipNumber = () => {
      while (file[at++]! & 0x80);
    };
    if (flags & 0x40) skipNumber(); // compressed size
    if (flags & 0x80) skipNumber(); // uncompressed size
    assert.equal(file[at], 0x21, 'the first filter is LZMA2');
    assert.equal(file[at + 1], 1, 'with one property byte');
    file[at + 2] = 36; // 2^(36/2 + 12) bytes = 1 GiB
    file.writeUInt32LE(crc32(file.subarray(start, start + headerSize - 4)), start + headerSize - 4);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-archive-'));
    dirs.push(dir);
    await fs.writeFile(path.join(dir, 'big-dictionary.tar.xz'), file);
    const before = process.memoryUsage().arrayBuffers;
    let peak = 0;
    for await (const chunk of xzChunks(path.join(dir, 'big-dictionary.tar.xz'))) {
      void chunk;
      peak = Math.max(peak, process.memoryUsage().arrayBuffers - before);
    }
    assert.ok(peak < 64 * 1024 ** 2, `${peak} bytes`);
    await assertTool(await unpack(file, 'tar.xz'));
  });

  it('refuses a changed or cut-off .xz file', async () => {
    const good = await fs.readFile(path.join(FIXTURES, 'tool.tar.xz'));
    const changed = Buffer.from(good);
    changed[Math.floor(changed.length / 2)]! ^= 0x40;
    await assert.rejects(unpack(changed, 'tar.xz'), /the \.xz archive/);
    await assert.rejects(unpack(good.subarray(0, good.length - 30), 'tar.xz'), /the \.xz archive/);
    await assert.rejects(unpack(Buffer.from('not xz at all, not xz at all'), 'tar.xz'), /does not start with an xz header/);
    // A block header too short for its dictionary byte: the byte must not be read from the CRC.
    const header = Buffer.from([0x01, 0x00, 0x21, 0x01]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32LE(crc32(header));
    await assert.rejects(unpack(Buffer.concat([good.subarray(0, 12), header, crc, good.subarray(24)]), 'tar.xz'), /has a broken block header/);
  });

  it('refuses a zip whose file does not match its CRC-32, or that is cut off', async () => {
    const good = await fs.readFile(path.join(FIXTURES, 'tool.zip'));
    // random.bin is stored as it is, right after its local header and name: change a byte of it.
    const changed = Buffer.from(good);
    changed[good.indexOf('top/lib/random.bin') + 100]! ^= 0x01;
    await assert.rejects(unpack(changed, 'zip'), /random\.bin in the zip archive does not match its size or CRC-32/);
    await assert.rejects(unpack(good.subarray(0, good.length - 10), 'zip'), /the zip archive has no central directory/);
  });

  it('finds the real end record past a comment that looks like one, and refuses broken entries and special files', async () => {
    const good = await fs.readFile(path.join(FIXTURES, 'tool.zip'));
    assert.equal(good.readUInt16LE(good.length - 2), 0, 'the fixture has no comment');
    const comment = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(22)]);
    const commented = Buffer.concat([good, comment]);
    commented.writeUInt16LE(comment.length, good.length - 2);
    await assertTool(await unpack(commented, 'zip'));

    const central = good.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const longExtra = Buffer.from(good);
    longExtra.writeUInt16LE(0xffff, central + 30);
    await assert.rejects(unpack(longExtra, 'zip'), /broken central directory/);

    // text.txt's central entry (the name's last mention) as a named pipe.
    const fifo = Buffer.from(good);
    fifo.writeUInt32LE(0o010644 * 0x10000, good.lastIndexOf('top/lib/text.txt') - 46 + 38);
    await assert.rejects(unpack(fifo, 'zip'), /top\/lib\/text\.txt in the zip archive is a special file/);
  });
});
