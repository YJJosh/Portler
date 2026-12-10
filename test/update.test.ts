/** `portler update` and the background release check, against a local releases page with archives built by `tar`. */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it, type TestContext } from 'node:test';
import { VERSION } from '../src/constants.ts';
import { installKind, isNewer, latestVersion, noticeAllowed, noticeFromCache, replaceBinary, runUpdateCheck, sourceUrl, updateCommandFor } from '../src/update/index.ts';
import type { NoticeContext } from '../src/update/index.ts';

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

const entry = path.resolve(import.meta.dirname, '..', 'bin', 'portler.ts');

/** `portler <args>` from this checkout, so a source install, against the fake releases page. */
function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env = { ...process.env, PORTLER_NO_UPDATE_CHECK: '1' };
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', entry, ...args], { env, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
}

/** Captures what `run` writes to stderr. */
async function stderrOf(run: () => Promise<void>): Promise<string> {
  const write = process.stderr.write;
  let text = '';
  process.stderr.write = ((chunk: string) => {
    text += chunk;
    return true;
  }) as typeof process.stderr.write;
  try {
    await run();
  } finally {
    process.stderr.write = write;
  }
  return text;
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

// The cache is never written as root; a test run as root (a default Node container) checks it as a user.
function asUser(t: TestContext): void {
  if (process.getuid?.() === 0) t.mock.method(process as { getuid: () => number }, 'getuid', () => 1000);
}

describe('portler update', () => {
  it('compares versions by number, reads the latest tag only from the releases page and npm from PORTLER_NPM_REGISTRY', async () => {
    assert.equal(isNewer('0.10.0', '0.9.9'), true);
    assert.equal(isNewer('0.6.0', '0.6.0'), false);
    assert.equal(isNewer('0.5.9', '0.6.0'), false);
    assert.equal(isNewer('1.0.0-rc.1', '0.6.0'), false);

    routes.set('/latest', { status: 302, location: '/releases/tag/v0.7.0' });
    assert.equal(await latestVersion('github', AbortSignal.timeout(5000)), '0.7.0');
    try {
      process.env.PORTLER_NPM_REGISTRY = `${releases}/npm/`;
      routes.set('/npm/portler/latest', { body: JSON.stringify({ version: '0.8.0' }) });
      assert.equal(await latestVersion('npm', AbortSignal.timeout(5000)), '0.8.0');
      process.env.PORTLER_NPM_REGISTRY = 'https://user:token@mirror.test/npm';
      assert.equal(sourceUrl('npm'), 'https://mirror.test/npm/portler/latest', 'the cache key keeps no login');
      process.env.PORTLER_NPM_REGISTRY = 'https://user:p@ss@mirror.test/npm';
      assert.equal(sourceUrl('npm'), 'https://mirror.test/npm/portler/latest', 'a password with @ leaves nothing behind');
      process.env.PORTLER_NPM_REGISTRY = '  ';
      assert.equal(sourceUrl('npm'), 'https://registry.npmjs.org/portler/latest');
    } finally {
      delete process.env.PORTLER_NPM_REGISTRY;
    }
    for (const location of ['/other/releases/tag/v0.7.0', '/releases/tag/v0.7.0%1b[31m', '/releases/tag/v0.7']) {
      routes.set('/latest', { status: 302, location });
      await assert.rejects(latestVersion('github', AbortSignal.timeout(5000)), /not to a release tag/);
    }

    // A mirror rule for the releases page: the mirror answers with a tag of its own.
    const mirror = releases.replace(/\/releases$/, '/mirror');
    process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ [`${releases}/`]: `${mirror}/` });
    try {
      routes.set('/mirror/latest', { status: 302, location: 'tag/v0.8.0' });
      assert.equal(await latestVersion('github', AbortSignal.timeout(5000)), '0.8.0');
      // A mirror below the releases page itself.
      process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ [`${releases}/`]: `${releases}/nested/` });
      routes.set('/nested/latest', { status: 302, location: 'tag/v0.9.0' });
      assert.equal(await latestVersion('github', AbortSignal.timeout(5000)), '0.9.0');
    } finally {
      delete process.env.PORTLER_URL_REPLACEMENTS;
    }
  });

  it('replaces the binary with the verified release, says the checksum, and leaves nothing behind', async () => {
    const target = await installed();
    const data = await archive('0.7.0');
    publish('0.7.0', data);
    const lines: string[] = [];
    await replaceBinary(target, '0.7.0', (line) => lines.push(line));
    assert.deepEqual(lines, [`Verified sha256 ${createHash('sha256').update(data).digest('hex')}`]);
    assert.equal(execFileSync(target, { encoding: 'utf8' }).trim(), '0.7.0');
    assert.equal((await fs.stat(target)).mode & 0o777, 0o755);
    assert.deepEqual(await fs.readdir(path.dirname(target)), ['portler']);
  });

  it('updates from an HTTP/1.0 mirror that closes the connection after each answer', async () => {
    const target = await installed();
    // Big enough that the client pauses reading while the server closes.
    const work = await fs.mkdtemp(path.join(dir, 'archive-'));
    await fs.writeFile(path.join(work, 'portler'), '#!/bin/sh\necho 0.7.1\n', { mode: 0o755 });
    await fs.writeFile(path.join(work, 'padding'), randomBytes(16 * 1024 ** 2));
    execFileSync('tar', ['-czf', path.join(work, 'out.tar.gz'), '-C', work, 'portler', 'padding']);
    const data = await fs.readFile(path.join(work, 'out.tar.gz'));
    const files = new Map<string, Buffer | string>([
      [`/releases/download/v0.7.1/${ARCHIVE}`, data],
      ['/releases/download/v0.7.1/SHA256SUMS', `${createHash('sha256').update(data).digest('hex')}  ${ARCHIVE}\n`],
    ]);
    const old = net.createServer((socket) => {
      socket.on('error', () => undefined);
      let head = '';
      socket.on('data', (chunk) => {
        if (head.includes('\r\n')) return;
        head += chunk.toString('latin1');
        if (!head.includes('\r\n')) return;
        const url = /^GET (\S+) /.exec(head)?.[1] ?? '';
        const body = files.get(url);
        if (url === '/releases/latest') socket.end('HTTP/1.0 302 Found\r\nLocation: /releases/tag/v0.7.1\r\n\r\n');
        else if (body === undefined) socket.end('HTTP/1.0 404 Not Found\r\n\r\n');
        else socket.end(Buffer.concat([Buffer.from(`HTTP/1.0 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`), Buffer.from(body)]));
      });
    });
    await new Promise<void>((resolve) => old.listen(0, '127.0.0.1', resolve));
    const previous = process.env.PORTLER_RELEASES_URL;
    process.env.PORTLER_RELEASES_URL = `http://127.0.0.1:${(old.address() as { port: number }).port}/releases`;
    try {
      assert.equal(await latestVersion('github', AbortSignal.timeout(30_000)), '0.7.1');
      await replaceBinary(target, '0.7.1');
      assert.equal(execFileSync(target, { encoding: 'utf8' }).trim(), '0.7.1');
      assert.deepEqual(await fs.readdir(path.dirname(target)), ['portler']);
    } finally {
      process.env.PORTLER_RELEASES_URL = previous;
      old.close();
    }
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

  it('ends the staged binary\'s --version run when the update is interrupted', async () => {
    const target = await installed();
    const pidFile = path.join(dir, `version-pid-${Math.random().toString(36).slice(2)}`);
    publish('0.7.0', await archive(`$$ > '${pidFile}'; exec sleep 30`));
    const script = path.join(dir, 'interrupted-update.ts');
    await fs.writeFile(script, `import { replaceBinary } from ${JSON.stringify(path.resolve(import.meta.dirname, '..', 'src', 'update', 'index.ts'))};\nawait replaceBinary(process.argv[2]!, '0.7.0');\n`);
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script, target], { env: { ...process.env, PORTLER_RELEASES_URL: releases }, stdio: 'ignore' });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    let pid: number | undefined;
    try {
      const deadline = Date.now() + 20_000;
      while (pid === undefined) {
        assert.ok(Date.now() < deadline, 'the --version run never started');
        pid = Number((await fs.readFile(pidFile, 'utf8').catch(() => '')).trim()) || undefined;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      child.kill('SIGINT');
      assert.equal(await exited, 130);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.throws(() => process.kill(pid!, 0), /ESRCH/, 'the --version run is gone');
      assert.deepEqual(await fs.readdir(path.dirname(target)), ['portler']);
    } finally {
      if (pid !== undefined) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      child.kill('SIGKILL');
    }
  });

  it('removes only staging folders older than an hour next to the binary before it stages', async () => {
    const target = await installed();
    const dir = path.dirname(target);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const linked = await fs.mkdtemp(path.join(dir, '..', 'linked-'));
    const oldNames = ['.portler-update-old123', '.portler-update-old.bak', 'portler-update-old123', '.portler-updateX', '.portler-update-file01'];
    for (const name of ['.portler-update-old123', '.portler-update-new123', '.portler-update-old.bak', 'portler-update-old123', '.portler-updateX']) await fs.mkdir(path.join(dir, name));
    await fs.writeFile(path.join(dir, '.portler-update-file01'), '');
    await fs.symlink(linked, path.join(dir, '.portler-update-link01'));
    for (const name of oldNames) await fs.utimes(path.join(dir, name), old, old);
    await fs.lutimes(path.join(dir, '.portler-update-link01'), old, old);
    publish('0.7.0', await archive('0.7.0'));
    await replaceBinary(target, '0.7.0');
    assert.deepEqual((await fs.readdir(dir)).sort(), [
      '.portler-update-file01',
      '.portler-update-link01',
      '.portler-update-new123',
      '.portler-update-old.bak',
      '.portler-updateX',
      'portler',
      'portler-update-old123',
    ]);
    assert.ok((await fs.stat(linked)).isDirectory());
  });

  it('tells npm global, project, npx and source installs apart by where the code lies', async () => {
    const project = path.join(dir, 'kind-project');
    await fs.mkdir(path.join(project, 'node_modules'), { recursive: true });
    await fs.writeFile(path.join(project, 'package.json'), '{}');
    const file = (...parts: string[]) => path.join(...parts, 'portler', 'dist', 'src', 'update', 'index.js');
    assert.equal(installKind(file(dir, 'prefix', 'lib', 'node_modules')), 'npm');
    assert.equal(installKind(file(project, 'node_modules')), 'project');
    assert.equal(installKind(file(project, 'node_modules', '.pnpm', 'portler@0.6.0', 'node_modules')), 'project');
    assert.equal(installKind(file(dir, '.npm', '_npx', 'abc', 'node_modules')), 'npx');
    assert.equal(installKind(path.join(dir, 'checkout', 'src', 'update', 'index.ts')), 'source');
    assert.equal(installKind(), 'source');
    assert.equal(updateCommandFor('binary'), 'portler update');
    assert.equal(updateCommandFor('npm'), 'npm install -g portler@latest');
    assert.match(updateCommandFor('project'), /^npm install portler@latest .*in the project/);
    assert.equal(updateCommandFor('npx'), 'npx portler@latest');
    assert.equal(updateCommandFor('source'), 'git pull');
  });

  it('from a source checkout: prints the git command and exits 1 when newer, 0 when up to date, and never installs an older version', async () => {
    routes.set('/latest', { status: 302, location: '/releases/tag/v99.0.0' });
    const newer = await cli('update');
    assert.equal(newer.code, 1);
    assert.equal(newer.stderr, '[portler] 99.0.0 is available, but this copy runs from a source checkout; update with: git pull\n');
    const check = await cli('update', '--check');
    assert.equal(check.code, 0);
    assert.equal(check.stdout, `portler 99.0.0 is available (you have ${VERSION}). Run: git pull\n`);

    routes.set('/latest', { status: 302, location: `/releases/tag/v${VERSION}` });
    for (const args of [['update'], ['update', '--check']]) {
      const result = await cli(...args);
      assert.equal(result.code, 0, args.join(' '));
      assert.equal(result.stdout, `portler ${VERSION} is up to date\n`, args.join(' '));
    }
    const force = await cli('update', '--force');
    assert.equal(force.code, 1);
    assert.equal(force.stderr, '[portler] this copy runs from a source checkout; update with: git pull\n');

    routes.set('/latest', { status: 302, location: '/releases/tag/v0.0.1' });
    const older = await cli('update', '--force');
    assert.equal(older.code, 0);
    assert.equal(older.stdout, `portler ${VERSION} is up to date\n`);
  });

  it('fails with a usage error for --check --force, and with exit 1 when the lookup fails', async () => {
    const both = await cli('update', '--check', '--force');
    assert.equal(both.code, 2);
    assert.match(both.stderr, /usage: portler update \[--check \| --force\]/);
    const failed = await cli('update', '--check');
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /^\[portler\] error: could not look up the latest version: /);
  });

  it('shows the notice only after a successful command, for a person, from a binary or global npm install', () => {
    const allowed: NoticeContext = { command: 'ps', json: false, exitCode: 0, env: {}, terminal: true, root: false, kind: 'binary' };
    assert.equal(noticeAllowed(allowed), true);
    assert.equal(noticeAllowed({ ...allowed, kind: 'npm' }), true);
    assert.equal(noticeAllowed({ ...allowed, env: { CI: 'FALSE', PORTLER_NO_UPDATE_CHECK: '0' } }), true);
    const denied: Array<Partial<NoticeContext>> = [
      { exitCode: 1 },
      { root: true },
      { terminal: false },
      { json: true },
      { command: 'env' },
      { kind: 'project' },
      { kind: 'npx' },
      { kind: 'source' },
      { env: { NO_UPDATE_NOTIFIER: '' } },
      { env: { NO_UPDATE_NOTIFIER: '0' } },
      { env: { CI: 'true' } },
      { env: { PORTLER_NO_UPDATE_CHECK: '1' } },
    ];
    for (const change of denied) assert.equal(noticeAllowed({ ...allowed, ...change }), false, JSON.stringify(change));
  });

  it('claims the cache before it prints the notice or starts a lookup, and does neither when it cannot write', async (t) => {
    asUser(t);
    const global = process.env.PORTLER_GLOBAL_DIR;
    const cache = path.join(dir, 'notice', 'update-check.json');
    process.env.PORTLER_GLOBAL_DIR = path.dirname(cache);
    try {
      const write = (entry: object) => fs.writeFile(cache, JSON.stringify({ [releases]: entry }));
      const read = async () => (JSON.parse(await fs.readFile(cache, 'utf8')) as Record<string, { checkedAt: number; notifiedAt?: number }>)[releases]!;
      await fs.mkdir(path.dirname(cache));
      const started: number[] = [];
      const start = () => void read().then((entry) => started.push(entry.checkedAt));

      const now = Date.now();
      await write({ checkedAt: now, latest: '99.0.0', notifiedAt: now - 2 * 24 * 60 * 60 * 1000 });
      assert.equal(await stderrOf(() => noticeFromCache('binary', start)), `[portler] portler 99.0.0 is available (you have ${VERSION}). Run: portler update\n`);
      assert.ok((await read()).notifiedAt! >= now);
      assert.equal(await stderrOf(() => noticeFromCache('binary', start)), '');

      await write({ checkedAt: Date.now() + 60_000 });
      await noticeFromCache('binary', start);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(started.length, 1);
      assert.ok(started[0]! <= Date.now());

      await write({ checkedAt: 0, latest: '99.0.0' });
      process.env.PORTLER_GLOBAL_DIR = path.join(cache, 'not-a-folder');
      assert.equal(await stderrOf(() => noticeFromCache('binary', start)), '');
      assert.equal(started.length, 1);
    } finally {
      process.env.PORTLER_GLOBAL_DIR = global;
    }
  });

  it('reads the cache only from a small regular file, so a FIFO or a huge file cannot hold up a command', async (t) => {
    asUser(t);
    const global = process.env.PORTLER_GLOBAL_DIR;
    const folder = path.join(dir, 'odd-cache');
    const cache = path.join(folder, 'update-check.json');
    await fs.mkdir(folder);
    process.env.PORTLER_GLOBAL_DIR = folder;
    try {
      const entry = { [releases]: { checkedAt: Date.now(), latest: '99.0.0', notifiedAt: 0 } };
      const notice = () => stderrOf(() => noticeFromCache('binary', () => undefined));
      await fs.writeFile(cache, JSON.stringify({ ...entry, padding: 'x'.repeat(70 * 1024) }));
      assert.equal(await notice(), '');
      const elsewhere = path.join(dir, 'cache-elsewhere.json');
      await fs.writeFile(elsewhere, JSON.stringify(entry));
      await fs.rm(cache);
      await fs.symlink(elsewhere, cache);
      assert.equal(await notice(), '');
      await fs.rm(cache);
      await fs.writeFile(cache, JSON.stringify(entry));
      assert.match(await notice(), /99\.0\.0 is available/);
    } finally {
      process.env.PORTLER_GLOBAL_DIR = global;
    }
  });

  it('caches the newest release per releases URL from the background check, and nothing when offline', async (t) => {
    asUser(t);
    const cache = path.join(dir, 'global', 'update-check.json');
    const read = async () => JSON.parse(await fs.readFile(cache, 'utf8')) as Record<string, { checkedAt: number; latest?: string }>;
    await fs.mkdir(path.dirname(cache), { recursive: true });
    await fs.writeFile(cache, JSON.stringify({ 'https://mirror.test/releases': { checkedAt: 1, latest: '9.0.0' } }));
    routes.set('/latest', { status: 302, location: '/releases/tag/v0.7.0' });
    await runUpdateCheck('github');
    assert.equal((await read())[releases]!.latest, '0.7.0');
    assert.equal((await read())['https://mirror.test/releases']!.latest, '9.0.0');

    routes.clear();
    const cached = await fs.readFile(cache, 'utf8');
    await runUpdateCheck('github');
    assert.equal(await fs.readFile(cache, 'utf8'), cached);
  });
});
