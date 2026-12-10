/** The .tar.gz reader runtimes are unpacked with, and version selectors. Archives are built byte by byte here. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, it } from 'node:test';
import { extractArchive, unpackState } from '../src/runtime/archive.ts';
import { extractFileFromTarGz } from '../src/runtime/tar.ts';
import { compareVersions, matchesSelector, semverOf } from '../src/runtime/versions.ts';

async function extractTarGz(archive: string, target: string, root: string, foldsNames?: boolean): Promise<void> {
  await fs.mkdir(target, { recursive: true });
  await extractArchive(archive, 'tar.gz', target, { root, ...(foldsNames === undefined ? {} : { foldsNames }) });
}

const cleanup: string[] = [];

/** Whether the temp folder's disk keeps `e` and `E` apart, as Linux does and macOS by default does not. */
async function tempKeepsCase(): Promise<boolean> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-case-'));
  try {
    await fs.writeFile(path.join(dir, 'e'), '');
    return await fs.access(path.join(dir, 'E')).then(() => false, () => true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
const keepsCase = await tempKeepsCase();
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

async function unpack(archive: Buffer, foldsNames?: boolean): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-tar-'));
  cleanup.push(dir);
  await fs.writeFile(path.join(dir, 'a.tar.gz'), gzipSync(archive));
  await fs.mkdir(path.join(dir, 'out'));
  await extractTarGz(path.join(dir, 'a.tar.gz'), path.join(dir, 'out'), 'top', foldsNames);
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
        { name: 'other/beside', body: 'left out' },
      ]),
    );
    assert.deepEqual((await fs.readdir(out)).sort(), ['bin', 'deep', 'gnu', 'lib'], 'what is beside the top folder is left out');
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
      [[{ name: 'other/file', body: 'x' }], /nothing under "top\/"/],
      [[{ name: 'top/link', type: '2', link: '../../etc' }], /link pointing outside/],
      [[{ name: 'top/link', type: '2', link: '/etc' }], /link pointing outside/],
      [[{ name: 'top/sub/', type: '5' }, { name: 'top/link', type: '2', link: 'sub' }, { name: 'top/link/file', body: 'x' }], /writes through a link/],
      [[{ name: 'top/a', type: '2', link: 'b' }, { name: 'top/a', body: 'x' }], /writes through a link/],
      [[{ name: 'top/hard', type: '1', link: '../outside' }], /outside its folder/],
      [[{ name: 'top/x/', type: '5' }, { name: 'top/x/l1', type: '2', link: '..' }, { name: 'top/x/l2', type: '2', link: 'l1/..' }], /link leading outside its folder: x\/l2 -> l1\/\.\./],
      [[{ name: 'top/sub/', type: '5' }, { name: 'top/l2', type: '2', link: 'a/..' }, { name: 'top/a', type: '2', link: 'sub/..' }], /link leading outside its folder: l2 -> a\/\.\./],
      [[{ name: 'top/a', type: '2', link: 'b' }, { name: 'top/b', type: '2', link: 'a' }], /link leading outside/],
      [[{ name: 'top/dev', type: '3' }], /kind a runtime does not need/],
      [[{ name: 'top/f', body: 'one' }, { name: 'top/f', body: 'two' }], /EEXIST/],
    ];
    for (const [entries, error] of cases) await assert.rejects(unpack(tar(entries)), error, JSON.stringify(entries));
  });

  it('on a disk that joins two spellings of a name (macOS), refuses an archive with both', async () => {
    const cases: Array<[Entry[], RegExp]> = [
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
    ];
    for (const [entries, error] of cases) await assert.rejects(unpack(tar(entries), true), error, JSON.stringify(entries));
  });

  it('on a disk that keeps two spellings apart (Linux), unpacks both, and still follows each link on its own', { skip: !keepsCase && 'the temp disk joins e and E' }, async () => {
    const out = await unpack(
      tar([
        { name: 'top/E/', type: '5' },
        { name: 'top/E/Eterm', body: 'upper' },
        { name: 'top/e/', type: '5' },
        { name: 'top/e/eterm', body: 'lower' },
        { name: 'top/P/', type: '5' },
        { name: 'top/P/P12', type: '2', link: '../e/eterm' },
        { name: 'top/p/', type: '5' },
        { name: 'top/p/p12', type: '2', link: '../E/Eterm' },
      ]),
      false,
    );
    assert.equal(await fs.readFile(path.join(out, 'P/P12'), 'utf8'), 'lower');
    assert.equal(await fs.readFile(path.join(out, 'p/p12'), 'utf8'), 'upper');
    // A harmless twin must not stand in for the link that leads out.
    await assert.rejects(
      unpack(tar([{ name: 'top/x/', type: '5' }, { name: 'top/x/l1', type: '2', link: '..' }, { name: 'top/x/L1', type: '2', link: '.' }, { name: 'top/x/l2', type: '2', link: 'l1/..' }]), false),
      /link leading outside its folder: x\/l2/,
    );
  });

  it('checks links across the archives of one install, and refuses long names and header runs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-tar-'));
    cleanup.push(dir);
    await fs.mkdir(path.join(dir, 'out'));
    await fs.writeFile(path.join(dir, '1.tar.gz'), gzipSync(tar([{ name: 'top/deep/', type: '5' }, { name: 'top/deep/up', type: '2', link: '..' }])));
    await fs.writeFile(path.join(dir, '2.tar.gz'), gzipSync(tar([{ name: 'top/x', type: '2', link: 'deep/up/..' }])));
    const shared = unpackState();
    await extractArchive(path.join(dir, '1.tar.gz'), 'tar.gz', path.join(dir, 'out'), { root: 'top', shared });
    // Alone, x stays inside; after the first archive's link it leads out.
    await assert.rejects(extractArchive(path.join(dir, '2.tar.gz'), 'tar.gz', path.join(dir, 'out'), { root: 'top', shared }), /link leading outside its folder: x/);

    await assert.rejects(unpack(tar([{ name: 'pax', type: 'x', body: pax({ path: `top/${'a/'.repeat(2100)}f` }) }, { name: 'top/f', body: 'x' }])), /longer than 4096 characters/);
    const headers = Array.from({ length: 17 }, (): Entry => ({ name: 'pax', type: 'x', body: pax({ comment: 'c' }) }));
    await assert.rejects(unpack(tar([...headers, { name: 'top/f', body: 'x' }])), /more than 16 header entries in a row/);
  });

  it('refuses a header entry over 1 MiB, and an archive that unpacks to far more than the one file asked for', async () => {
    // A pax global header of spaces compresses to almost nothing; reading it whole used to take seconds and then memory.
    await assert.rejects(unpack(tar([{ name: 'pax', type: 'g', body: ' '.repeat(2 * 1024 ** 2) }, { name: 'top/f', body: 'x' }])), /header entry larger than 1048576 bytes/);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-tar-'));
    cleanup.push(dir);
    const size = 65 * 1024 ** 2;
    const archive = Buffer.concat([header({ name: 'other' }, size), Buffer.alloc(size), header({ name: 'portler' }, 0), Buffer.alloc(1024)]);
    await fs.writeFile(path.join(dir, 'a.tar.gz'), gzipSync(archive));
    await assert.rejects(extractFileFromTarGz(path.join(dir, 'a.tar.gz'), 'portler', path.join(dir, 'portler'), 1024), /unpacks to more than/);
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
  it('matches a prefix by whole numbers, leaves prereleases to an exact selector, and orders a release after its prereleases', () => {
    assert.ok(matchesSelector('24.11.0', '24'));
    assert.ok(matchesSelector('24.11.0', '24.11'));
    assert.ok(!matchesSelector('1.20.3', '1.2'));
    assert.ok(matchesSelector('1.20', '1.20.0'), 'go1.20 is 1.20.0');
    assert.ok(!matchesSelector('27.0.0-rc.1', '27'));
    assert.ok(matchesSelector('1.21rc2', '1.21rc2'));
    assert.ok(!matchesSelector('27.3.4.21', '27.3.4'), 'Erlang: three numbers name one release');
    assert.ok(matchesSelector('27.3.4.21', '27.3') && matchesSelector('27.3.4.21', '27.3.4.21') && matchesSelector('27.3.4', '27.3.4'));
    assert.ok(!matchesSelector('1.21rc2', '1.21'));
    assert.deepEqual(['1.9', '1.21rc2', '1.10.1', '1.21.0', '1.20'].sort(compareVersions), ['1.9', '1.10.1', '1.20', '1.21rc2', '1.21.0']);
    assert.equal(semverOf('1.20'), '1.20.0');
    assert.equal(semverOf('24.1.0'), '24.1.0');
    assert.equal(semverOf('1.21rc2'), '1.21.0-rc.2');
  });
});
