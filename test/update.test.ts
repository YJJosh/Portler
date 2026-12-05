/** `portler update` and the background release check, against a local releases page with archives built by `tar`. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { isNewer, latestVersion, replaceBinary, runUpdateCheck } from '../src/update/index.ts';

const ARCHIVE = `portler-${process.platform}-${process.arch}.tar.gz`;
let dir: string;
let server: http.Server;
let releases: string;
/** What the fake releases page serves: path below /releases to status, headers and body. */
let routes: Map<string, { status?: number; location?: string; body?: Buffer | string }>;

/** A release archive like scripts/build-binary.ts makes, whose `portler` prints `printed`. `link`: `portler` is a symlink. */
async function archive(printed: string, link = false): Promise<Buffer> {
  const work = await fs.mkdtemp(path.join(dir, 'archive-'));
  await fs.writeFile(path.join(work, 'LICENSE'), 'MIT\n');
  if (link) await fs.symlink('/bin/sh', path.join(work, 'portler'));
  else await fs.writeFile(path.join(work, 'portler'), `#!/bin/sh\necho ${printed}\n`, { mode: 0o755 });
  execFileSync('tar', ['-czf', path.join(work, 'out.tar.gz'), '-C', work, 'LICENSE', 'portler']);
  return fs.readFile(path.join(work, 'out.tar.gz'));
}

function publish(version: string, data: Buffer, sums = `${createHash('sha256').update(data).digest('hex')}  ${ARCHIVE}\n`): void {
  routes.set('/latest', { status: 302, location: `/releases/tag/v${version}` });
  routes.set(`/download/v${version}/${ARCHIVE}`, { body: data });
  routes.set(`/download/v${version}/SHA256SUMS`, { body: sums });
}

async function installed(): Promise<string> {
  const target = path.join(dir, `bin-${Math.random().toString(36).slice(2)}`, 'portler');
  await fs.mkdir(path.dirname(target));
  await fs.writeFile(target, '#!/bin/sh\necho 0.6.0\n', { mode: 0o755 });
  return target;
}

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-update-')));
  server = http.createServer((request, response) => {
    const route = routes.get(request.url!.replace(/^\/releases/, ''));
    if (!route) return response.writeHead(404).end();
    response.writeHead(route.status ?? 200, route.location ? { location: route.location } : {}).end(route.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  releases = `http://127.0.0.1:${(server.address() as { port: number }).port}/releases`;
  process.env.PORTLER_RELEASES_URL = releases;
  process.env.PORTLER_GLOBAL_DIR = path.join(dir, 'global');
});

beforeEach(() => {
  routes = new Map();
});

after(async () => {
  server.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('portler update', () => {
  it('compares versions by number and reads the latest tag only from the releases page', async () => {
    assert.equal(isNewer('0.10.0', '0.9.9'), true);
    assert.equal(isNewer('0.6.0', '0.6.0'), false);
    assert.equal(isNewer('0.5.9', '0.6.0'), false);
    assert.equal(isNewer('1.0.0-rc.1', '0.6.0'), false);

    routes.set('/latest', { status: 302, location: '/releases/tag/v0.7.0' });
    assert.equal(await latestVersion('github', AbortSignal.timeout(5000)), '0.7.0');
    for (const location of ['/other/releases/tag/v0.7.0', '/releases/tag/v0.7.0%1b[31m', '/releases/tag/v0.7']) {
      routes.set('/latest', { status: 302, location });
      await assert.rejects(latestVersion('github', AbortSignal.timeout(5000)), /not to a release tag/);
    }
  });

  it('replaces the binary with the verified release and leaves nothing behind', async () => {
    const target = await installed();
    publish('0.7.0', await archive('0.7.0'));
    await replaceBinary(target, '0.7.0');
    assert.equal(execFileSync(target, { encoding: 'utf8' }).trim(), '0.7.0');
    assert.equal((await fs.stat(target)).mode & 0o777, 0o755);
    assert.deepEqual(await fs.readdir(path.dirname(target)), ['portler']);
  });

  it('keeps the old binary when the archive fails a check', async () => {
    const target = await installed();
    const cases: Array<[Buffer, string | undefined, RegExp]> = [
      [await archive('0.7.0'), `${'0'.repeat(64)}  ${ARCHIVE}\n`, /does not match its published checksum/],
      [await archive('0.7.0'), '', /no single entry/],
      [await archive('0.7.0', true), undefined, /not a regular file/],
      [await archive('0.6.9'), undefined, /contains portler "0.6.9"/],
    ];
    for (const [data, sums, error] of cases) {
      publish('0.7.0', data, sums);
      await assert.rejects(replaceBinary(target, '0.7.0'), error);
      assert.equal(execFileSync(target, { encoding: 'utf8' }).trim(), '0.6.0');
      assert.deepEqual(await fs.readdir(path.dirname(target)), ['portler']);
    }
  });

  it('caches the newest release per releases URL from the background check, and the attempt when offline', async () => {
    const cache = path.join(dir, 'global', 'update-check.json');
    const read = async () => JSON.parse(await fs.readFile(cache, 'utf8')) as Record<string, { checkedAt: number; latest?: string }>;
    await fs.mkdir(path.dirname(cache), { recursive: true });
    await fs.writeFile(cache, JSON.stringify({ 'https://mirror.test/releases': { checkedAt: 1, latest: '9.0.0' } }));
    routes.set('/latest', { status: 302, location: '/releases/tag/v0.7.0' });
    await runUpdateCheck('github');
    assert.equal((await read())[releases]!.latest, '0.7.0');
    assert.equal((await read())['https://mirror.test/releases']!.latest, '9.0.0');

    routes.clear();
    const before = Date.now();
    await runUpdateCheck('github');
    assert.equal((await read())[releases]!.latest, '0.7.0');
    assert.ok((await read())[releases]!.checkedAt >= before);
  });
});
