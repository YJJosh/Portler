/** The .tar.gz reader runtimes are unpacked with, and version selectors. Archives are built byte by byte here. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, it } from 'node:test';
import { extractTarGz } from '../src/runtime/tar.ts';
import { compareVersions, matchesSelector, semverOf } from '../src/runtime/versions.ts';

const cleanup: string[] = [];
afterEach(async () => {
  for (const dir of cleanup.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

interface Entry {
  name: string;
  type?: string;
  body?: string | Buffer;
  link?: string;
  mode?: number;
}

function header(entry: Entry, size: number): Buffer {
  const block = Buffer.alloc(512);
  block.write(entry.name, 0, 100, 'utf8');
  block.write(`${(entry.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100, 'ascii');
  block.write('0000000\0', 108, 'ascii');
  block.write('0000000\0', 116, 'ascii');
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  block.write('00000000000\0', 136, 'ascii');
  block.write(entry.type ?? '0', 156, 'ascii');
  if (entry.link) block.write(entry.link, 157, 100, 'utf8');
  block.write('ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return block;
}

function tar(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? '');
    parts.push(header(entry, body.length), body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

function pax(records: Record<string, string>): string {
  return Object.entries(records)
    .map(([key, value]) => {
      const text = ` ${key}=${value}\n`;
      let length = text.length + 1;
      while (`${length}${text}`.length !== length) length += 1;
      return `${length}${text}`;
    })
    .join('');
}

async function unpack(archive: Buffer): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-tar-'));
  cleanup.push(dir);
  await fs.writeFile(path.join(dir, 'a.tar.gz'), gzipSync(archive));
  await fs.mkdir(path.join(dir, 'out'));
  await extractTarGz(path.join(dir, 'a.tar.gz'), path.join(dir, 'out'), 'top');
  return path.join(dir, 'out');
}

describe('runtime archives', () => {
  it('unpacks files, folders, links and long names below the top folder, with executable bits', async () => {
    const longName = `top/${'deep/'.repeat(30)}file.txt`;
    const out = await unpack(
      tar([
        { name: 'top/', type: '5' },
        { name: 'top/bin/', type: '5' },
        { name: 'top/bin/tool', body: '#!/bin/sh\n', mode: 0o4755 },
        { name: 'top/lib/data.txt', body: 'data' },
        { name: 'top/bin/alias', type: '2', link: '../lib/data.txt' },
        { name: 'top/lib/copy.txt', type: '1', link: 'top/lib/data.txt' },
        { name: 'PaxHeader', type: 'x', body: pax({ path: longName }) },
        { name: 'ignored', body: 'long' },
        { name: '././@LongLink', type: 'L', body: `top/${'gnu/'.repeat(30)}x\0` },
        { name: 'ignored', body: 'gnu' },
      ]),
    );
    assert.equal((await fs.stat(path.join(out, 'bin/tool'))).mode & 0o7777, 0o755, 'setuid and the like are dropped');
    assert.equal((await fs.stat(path.join(out, 'lib/data.txt'))).mode & 0o777, 0o644);
    assert.equal(await fs.readlink(path.join(out, 'bin/alias')), '../lib/data.txt');
    assert.equal(await fs.readFile(path.join(out, 'lib/copy.txt'), 'utf8'), 'data');
    assert.equal(await fs.readFile(path.join(out, longName.slice(4)), 'utf8'), 'long');
    assert.equal(await fs.readFile(path.join(out, `${'gnu/'.repeat(30)}x`), 'utf8'), 'gnu');
  });

  it('refuses entries and links that leave the folder, or write through a link', async () => {
    const cases: Array<[Entry[], RegExp]> = [
      [[{ name: 'top/../evil', body: 'x' }], /outside its folder/],
      [[{ name: '/etc/evil', body: 'x' }], /outside its folder/],
      [[{ name: 'other/file', body: 'x' }], /outside "top\/"/],
      [[{ name: 'top/link', type: '2', link: '../../etc' }], /link pointing outside/],
      [[{ name: 'top/link', type: '2', link: '/etc' }], /link pointing outside/],
      [[{ name: 'top/sub/', type: '5' }, { name: 'top/link', type: '2', link: 'sub' }, { name: 'top/link/file', body: 'x' }], /writes through a link/],
      [[{ name: 'top/a', type: '2', link: 'b' }, { name: 'top/a', body: 'x' }], /writes through a link/],
      [[{ name: 'top/hard', type: '1', link: '../outside' }], /outside its folder/],
      [[{ name: 'top/x/', type: '5' }, { name: 'top/x/l1', type: '2', link: '..' }, { name: 'top/x/l2', type: '2', link: 'l1/..' }], /link leading outside its folder: x\/l2 -> l1\/\.\./],
      [[{ name: 'top/sub/', type: '5' }, { name: 'top/l2', type: '2', link: 'a/..' }, { name: 'top/a', type: '2', link: 'sub/..' }], /link leading outside its folder: l2 -> a\/\.\./],
      [[{ name: 'top/a', type: '2', link: 'b' }, { name: 'top/b', type: '2', link: 'a' }], /link leading outside/],
      [[{ name: 'top/sub/', type: '5' }, { name: 'top/e', type: '2', link: 'sub' }, { name: 'top/E/x', body: 'x' }], /differ only in case or Unicode form: e and E/],
      [
        [
          { name: 'top/a/b/c/', type: '5' },
          { name: 'top/E/', type: '5' },
          { name: 'top/E/m', type: '2', link: '..' },
          { name: 'top/e', type: '2', link: 'a/b/c' },
          { name: 'top/l', type: '2', link: 'E/m/..' },
        ],
        /differ only in case or Unicode form: E and e/,
      ],
      [[{ name: 'top/caf\u00e9', body: 'x' }, { name: 'top/cafe\u0301', body: 'y' }], /differ only in case or Unicode form/],
      [[{ name: 'top/x\u03c3/', type: '5' }, { name: 'top/X\u03a3/f', body: 'y' }], /differ only in case or Unicode form/],
      [[{ name: 'top/\u017f/', type: '5' }, { name: 'top/s/f', body: 'y' }], /differ only in case or Unicode form/],
      [[{ name: 'top/d/\u00df', type: '2', link: '..' }, { name: 'top/d/l', type: '2', link: '\u1e9e/..' }], /link leading outside its folder: d\/l/],
      [[{ name: 'top/\u00df/', type: '5' }, { name: 'top/\u1e9e/', type: '5' }], /differ only in case or Unicode form/],
      [[{ name: 'top/dev', type: '3' }], /kind a runtime does not need/],
      [[{ name: 'top/f', body: 'one' }, { name: 'top/f', body: 'two' }], /EEXIST/],
    ];
    for (const [entries, error] of cases) await assert.rejects(unpack(tar(entries)), error, JSON.stringify(entries));
  });

  it('checks the disk too: no folder is made through a link the name checks cannot know about', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-tar-'));
    cleanup.push(dir);
    await fs.mkdir(path.join(dir, 'out'));
    await fs.mkdir(path.join(dir, 'outside'));
    // As a disk that joins two spellings would: `xx` in the archive lands on this link.
    await fs.symlink('../outside', path.join(dir, 'out', 'xx'));
    await fs.writeFile(path.join(dir, 'a.tar.gz'), gzipSync(tar([{ name: 'top/xx/new/f', body: 'x' }])));
    await assert.rejects(extractTarGz(path.join(dir, 'a.tar.gz'), path.join(dir, 'out'), 'top'), /writes through a link it made: xx\/new/);
    assert.deepEqual(await fs.readdir(path.join(dir, 'outside')), []);
  });

  it('refuses a broken header or a cut-off archive', async () => {
    const good = tar([{ name: 'top/file', body: 'x'.repeat(2000) }]);
    const corrupt = Buffer.from(good);
    corrupt[0] = 'X'.charCodeAt(0);
    await assert.rejects(unpack(corrupt), /wrong checksum/);
    await assert.rejects(unpack(good.subarray(0, 1024)), /ends in the middle of an entry/);
  });
});

describe('runtime versions', () => {
  it('matches a prefix by whole numbers and leaves prereleases to an exact selector', () => {
    assert.ok(matchesSelector('24.11.0', '24'));
    assert.ok(matchesSelector('24.11.0', '24.11'));
    assert.ok(!matchesSelector('1.20.3', '1.2'));
    assert.ok(matchesSelector('1.20', '1.20.0'), 'go1.20 is 1.20.0');
    assert.ok(!matchesSelector('27.0.0-rc.1', '27'));
    assert.ok(matchesSelector('1.21rc2', '1.21rc2'));
    assert.ok(!matchesSelector('1.21rc2', '1.21'));
  });

  it('orders by number, a release after its prereleases', () => {
    assert.deepEqual(['1.9', '1.21rc2', '1.10.1', '1.21.0', '1.20'].sort(compareVersions), ['1.9', '1.10.1', '1.20', '1.21rc2', '1.21.0']);
    assert.equal(semverOf('1.20'), '1.20.0');
    assert.equal(semverOf('24.1.0'), '24.1.0');
    assert.equal(semverOf('1.21rc2'), '1.21.0-rc.2');
  });
});
