/** `runtime:`, the image built from it, `end_of_life` and `portler check`. nodejs.org, go.dev, OSV.dev and endoflife.date
 * are a local HTTP server with archives built by the system `tar`. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { endOfLifeWarnings, validateDockerMode } from '../src/cli/services.ts';
import { applyImageOverrides, configForRunMode, loadConfig } from '../src/config/index.ts';
import { applyProduction } from '../src/config/production.ts';
import { dockerShellCommand } from '../src/process/docker.ts';
import { imageRuntimeDir, type ImageRuntime } from '../src/runtime/dockerfile.ts';
import { applyRuntime, dockerfileIgnorePath, generatedDockerfilePath, renderDockerfile, renderDockerignore, writeGeneratedDockerfiles } from '../src/runtime/index.ts';
import { hostTarget, targetName } from '../src/runtime/platform.ts';
import { installRelease, planVersion } from '../src/runtime/store.ts';
import { RUNTIME_TOOLS } from '../src/runtime/tools.ts';
import { checkUrl, displayUrl } from '../src/runtime/http.ts';
import { fnv1aBase36 } from '../src/util/hash.ts';

const cli = path.resolve(import.meta.dirname, '../bin/portler.ts');
const cleanup: Array<() => Promise<void>> = [];
const HOST = targetName(hostTarget());

afterEach(async () => {
  for (const task of cleanup.splice(0)) await task();
});

async function project(yaml: string[], files: Record<string, string> = {}): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-runtime-')));
  cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'portler.yml'), [...yaml, ''].join('\n'));
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  }
  return dir;
}

// ------------------------------------------------------------------------------------------------- the fake upstreams

const NODE_RELEASES = [
  { version: 'v26.0.0-rc.1', lts: false, security: false },
  { version: 'v25.1.0', lts: false, security: false },
  { version: 'v24.2.0', lts: 'Krypton', security: true },
  { version: 'v24.1.0', lts: 'Krypton', security: false },
  { version: 'v22.5.0', lts: 'Jod', security: false },
];
const NODE_FILES = ['linux-x64', 'linux-arm64', 'linux-x64-musl', 'linux-arm64-musl', 'osx-x64-tar', 'osx-arm64-tar'];
const GO_VERSIONS = ['1.27.1', '1.27.0', '1.20.1', '1.20'];
const GO_TARGETS = [['linux', 'amd64'], ['linux', 'arm64'], ['darwin', 'amd64'], ['darwin', 'arm64']] as const;

interface Fixture {
  url: string;
  /** `GET /node/index.json`, one per request. */
  requests: string[];
  /** OSV.dev answers by `<ecosystem> <name> <version>`. */
  osv: Map<string, unknown[]>;
  osvDown: boolean;
  /** Answer OSV queries with this object instead. */
  osvEnvelope?: unknown;
  /** endoflife.date answers by `<product>/<cycle>`; others are a 404. */
  eol: Map<string, unknown>;
  /** Serve archives that do not match their checksums. */
  corrupt: boolean;
  /** List Node.js 24.3.0 too, as if just published. */
  newRelease: boolean;
  /** The new release is a security release. */
  newSecurityRelease?: boolean;
  /** Answer every Node.js request with 503. */
  nodeDown: boolean;
  /** Break the connection in the middle of every archive. */
  cut: boolean;
  env: Record<string, string>;
}

const archives = new Map<string, Promise<Buffer>>();

/** A runtime archive with `bin/<tool>` printing "<tool> <version>", a link and a file under `top/`. */
function archive(top: string, tool: string, version: string, mode = 0o755): Promise<Buffer> {
  const key = `${top} ${tool} ${version} ${mode}`;
  let pending = archives.get(key);
  if (!pending) {
    pending = (async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-archive-'));
      try {
        await fs.mkdir(path.join(dir, top, 'bin'), { recursive: true });
        await fs.mkdir(path.join(dir, top, 'lib'));
        await fs.writeFile(path.join(dir, top, 'bin', tool), `#!/bin/sh\necho "${tool} ${version}"\n`, { mode });
        await fs.writeFile(path.join(dir, top, 'lib', 'readme'), 'readme\n');
        await fs.symlink('../lib/readme', path.join(dir, top, 'bin', 'readme'));
        // COPYFILE_DISABLE: macOS tar would add ._ files for extended attributes.
        execFileSync('tar', ['-czf', path.join(dir, 'out.tar.gz'), '-C', dir, top], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
        return await fs.readFile(path.join(dir, 'out.tar.gz'));
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    })();
    archives.set(key, pending);
  }
  return pending;
}

const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const nodeFile = (version: string, listed: string): string => `node-v${version}-${listed.replace(/^osx-(\w+)-tar$/, 'darwin-$1')}`;

async function startFixture(): Promise<Fixture & { close(): Promise<void> }> {
  const fixture = { requests: [] as string[], osv: new Map<string, unknown[]>(), osvDown: false, eol: new Map<string, unknown>(), corrupt: false, newRelease: false, nodeDown: false, cut: false } as Fixture;
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://fixture');
    fixture.requests.push(`${request.method} ${url.pathname}${url.search}`);
    const send = (status: number, body: string | Buffer, type = 'application/json') => {
      response.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) });
      response.end(body);
    };
    try {
      let match: RegExpExecArray | null;
      if (fixture.nodeDown && url.pathname.startsWith('/node/')) return send(503, 'down', 'text/plain');
      if (url.pathname === '/node/index.json') {
        const releases = fixture.newRelease ? [{ version: 'v24.3.0', lts: 'Krypton', security: fixture.newSecurityRelease === true }, ...NODE_RELEASES] : NODE_RELEASES;
        return send(200, JSON.stringify(releases.map((release) => ({ ...release, files: NODE_FILES }))));
      }
      if ((match = /^\/node\/v([^/]+)\/SHASUMS256\.txt$/.exec(url.pathname))) {
        const version = match[1]!;
        const lines = await Promise.all(NODE_FILES.map(async (listed) => `${sha(await archive(nodeFile(version, listed), 'node', version))}  ${nodeFile(version, listed)}.tar.gz`));
        return send(200, `${lines.join('\n')}\n`, 'text/plain');
      }
      if ((match = /^\/node\/v([^/]+)\/(node-v[^/]+)\.tar\.gz$/.exec(url.pathname))) {
        const data = await archive(match[2]!, 'node', match[1]!);
        if (fixture.cut) {
          response.writeHead(200, { 'content-length': data.length });
          response.write(data.subarray(0, 100));
          return void setTimeout(() => response.socket?.destroy(), 20);
        }
        return send(200, fixture.corrupt ? Buffer.concat([data, Buffer.from('x')]) : data, 'application/gzip');
      }
      if (url.pathname === '/go/' && url.search === '?mode=json&include=all') {
        const index = await Promise.all(
          GO_VERSIONS.map(async (version) => ({
            version: `go${version}`,
            stable: true,
            files: [
              { filename: `go${version}.src.tar.gz`, os: '', arch: '', sha256: '0'.repeat(64), kind: 'source' },
              ...(await Promise.all(
                GO_TARGETS.map(async ([goos, arch]) => ({ filename: `go${version}.${goos}-${arch}.tar.gz`, os: goos, arch, sha256: sha(await archive('go', 'go', version)), kind: 'archive' })),
              )),
            ],
          })),
        );
        return send(200, JSON.stringify(index));
      }
      if ((match = /^\/go\/go([^/]+?)\.\w+-\w+\.tar\.gz$/.exec(url.pathname))) {
        const data = await archive('go', 'go', match[1]!);
        return send(200, fixture.corrupt ? Buffer.concat([data, Buffer.from('x')]) : data, 'application/gzip');
      }
      if (url.pathname === '/hollow/go.tar.gz') return send(200, await archive('go', 'other', '1'), 'application/gzip');
      if (url.pathname === '/hollow/go-plain.tar.gz') return send(200, await archive('go', 'go', '1', 0o644), 'application/gzip');
      if (url.pathname.startsWith('/redirect/')) {
        response.writeHead(302, { location: `http://example.test${url.pathname.slice('/redirect'.length)}` });
        return response.end();
      }
      if (url.pathname === '/osv/v1/query' && request.method === 'POST') {
        if (fixture.osvDown) return send(503, '{"code":14}');
        if (fixture.osvEnvelope) return send(200, JSON.stringify(fixture.osvEnvelope));
        let body = '';
        for await (const chunk of request) body += chunk;
        const query = JSON.parse(body) as { version: string; package: { ecosystem: string; name: string } };
        const vulns = fixture.osv.get(`${query.package.ecosystem} ${query.package.name} ${query.version}`) ?? [];
        return send(200, JSON.stringify(vulns.length > 0 ? { vulns } : {}));
      }
      if ((match = /^\/eol\/products\/([^/]+)\/releases\/([^/]+)$/.exec(url.pathname))) {
        const result = fixture.eol.get(`${match[1]}/${match[2]}`);
        return result === undefined ? send(404, '{"message":"not found"}') : send(200, JSON.stringify({ result }));
      }
      send(404, 'not found', 'text/plain');
    } catch (error) {
      send(500, String(error), 'text/plain');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  fixture.url = `http://127.0.0.1:${port}`;
  fixture.env = {
    PORTLER_NODE_MIRROR: `${fixture.url}/node`,
    PORTLER_GO_MIRROR: `${fixture.url}/go`,
    PORTLER_OSV_API: `${fixture.url}/osv`,
    PORTLER_ENDOFLIFE_API: `${fixture.url}/eol`,
  };
  return Object.assign(fixture, { close: () => new Promise<void>((resolve) => server.close(() => resolve())) });
}

let upstream: Fixture & { close(): Promise<void> };
before(async () => {
  upstream = await startFixture();
});
after(async () => {
  await upstream.close();
});

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the CLI without blocking this process, which serves the fake upstreams. */
function portler(projectDir: string, args: string[], options: { pathDirs?: string[]; env?: Record<string, string> } = {}): Promise<Run> {
  const child = spawn(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd: projectDir,
    env: {
      PATH: [...(options.pathDirs ?? []), '/usr/bin', '/bin'].join(path.delimiter),
      PORTLER_GLOBAL_DIR: path.join(projectDir, '.global'),
      HOME: projectDir,
      ...upstream.env,
      ...options.env,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  return new Promise((resolve) => child.on('close', (status) => resolve({ status, stdout, stderr })));
}

const downloads = (): string[] => upstream.requests.filter((request) => request.endsWith('.tar.gz'));

describe('runtime: in portler.yml', () => {
  it('reads one entry or a list, and adds a service\'s entries to the top-level ones', async () => {
    const dir = await project([
      'runtime: [node@24, go@1.27]',
      'services:',
      '  api:',
      '    command: node server.js',
      '  worker:',
      '    runtime: [node@22]',
      '    command: node worker.js',
    ]);
    const config = await loadConfig(dir);
    assert.deepEqual(config.runtime, ['node@24', 'go@1.27']);
    assert.deepEqual(config.services.api!.runtime, ['node@24', 'go@1.27']);
    assert.deepEqual(config.services.worker!.runtime, ['go@1.27', 'node@22'], 'a service entry replaces the top-level one for that tool');

    const single = await loadConfig(await project(['services:', '  api:', '    runtime: node@lts', '    command: node x']));
    assert.deepEqual(single.services.api!.runtime, ['node@lts']);
    assert.equal(single.runtime, undefined);
  });

  it('refuses a tool it cannot install, an entry without a version or with one it does not understand, and doubles', async () => {
    const load = async (runtime: string) => loadConfig(await project(['services:', '  api:', `    runtime: ${runtime}`, '    command: x']));
    await assert.rejects(load('node'), /services\.api\.runtime: "node" needs a version, such as "node@24"\. Portler does not pick one\./);
    await assert.rejects(load('go'), /"go" needs a version, such as "go@1\.27"/);
    await assert.rejects(load('pnpm@10'), /services\.api\.runtime: Portler cannot install "pnpm"; it installs node and go\. Install other tools in a setup step\./);
    await assert.rejects(load('"npm:@antfu/ni@0.23"'), /cannot install "npm:@antfu\/ni"/);
    await assert.rejects(load('constructor@24'), /cannot install "constructor"/);
    await assert.rejects(load('"node@24; rm -rf /"'), /"node@24; rm -rf \/" has no version Portler understands; node versions are a version such as 24, 24\.11 or 24\.11\.0, or lts/);
    await assert.rejects(load('node@lts/jod'), /no version Portler understands/);
    await assert.rejects(load('node@v24'), /no version Portler understands/);
    await assert.rejects(load('go@lts'), /go versions are a version such as 1\.27 or 1\.27\.4/);
    await assert.rejects(load('"node@1..2"'), /no version Portler understands/);
    await assert.rejects(load('[node@24, node@22]'), /lists "node" twice/);
    await assert.rejects(load('24'), /must be a tool with its version, such as node@24/);
    await assert.rejects(loadConfig(await project(['runtime: { node: 24 }', 'services:', '  api:', '    command: x'])), /^Error: runtime must be a tool with its version/);
  });

  it('puts the tools first on PATH, lets their variables replace the env\'s, and sets defaults the env lacks', () => {
    const runtime = { paths: ['/m/node/bin', '/m/go/bin'], env: { GOROOT: '/m/go' }, defaults: { GOTOOLCHAIN: 'local' } };
    assert.deepEqual(applyRuntime({ PATH: '/usr/bin', GOROOT: '/old', KEEP: '1' }, runtime), {
      PATH: `/m/node/bin${path.delimiter}/m/go/bin${path.delimiter}/usr/bin`,
      GOROOT: '/m/go',
      GOTOOLCHAIN: 'local',
      KEEP: '1',
    });
    assert.equal(applyRuntime({ GOTOOLCHAIN: 'auto' }, runtime).GOTOOLCHAIN, 'auto');
    assert.deepEqual(applyRuntime({}, { paths: ['/m/bin'], env: {} }), { PATH: '/m/bin' });
    const env = { PATH: '/usr/bin' };
    assert.equal(applyRuntime(env, undefined), env);
  });
});

describe('runtime: commands on this machine', () => {
  const YAML = [
    'runtime: node@24',
    'services:',
    '  api:',
    '    command: node',
    '  legacy:',
    '    runtime: node@22',
    '    command: node',
    'tasks:',
    '  root: node && readlink "$(dirname "$(command -v node)")/readme"',
    '  legacy-version:',
    '    run: node',
    '    service: legacy',
  ];

  it('downloads, checks and unpacks a missing version once, and runs tasks with each owner\'s tools', async () => {
    const dir = await project(YAML);
    const before = upstream.requests.length;
    const first = await portler(dir, ['run', 'root']);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, 'node 24.2.0\n../lib/readme\n', 'the newest 24 release, links kept, and stdout carries only the task\'s output');
    assert.match(first.stderr, /\[portler\] runtime: downloading node 24\.2\.0 \(\S+, 1 MB\) from http:\/\/127\.0\.0\.1:\d+\/node\/v24\.2\.0\/node-v24\.2\.0-\S+\.tar\.gz/);
    assert.match(first.stderr, new RegExp(`installed node 24\\.2\\.0 in ${dir}/\\.global/runtimes/node/24\\.2\\.0-${HOST}`));
    assert.deepEqual(
      upstream.requests.slice(before).map((request) => request.replace(/node-v24\.2\.0-.*/, 'node-v24.2.0-…')),
      ['GET /node/index.json', 'GET /node/v24.2.0/SHASUMS256.txt', 'GET /node/v24.2.0/node-v24.2.0-…'],
    );

    const settled = upstream.requests.length;
    const second = await portler(dir, ['run', 'root']);
    assert.equal(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /runtime:/, 'nothing is downloaded or printed again');
    assert.equal(upstream.requests.length, settled, 'the release list from earlier today is used');

    const legacy = await portler(dir, ['run', 'legacy-version']);
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.equal(legacy.stdout, 'node 22.5.0\n', 'the service entry replaced the top-level one');
    assert.deepEqual((await fs.readdir(path.join(dir, '.global', 'runtimes', 'node'))).filter((name) => /^\d/.test(name)).sort(), [`22.5.0-${HOST}`, `24.2.0-${HOST}`]);
  });

  it('resolves lts, exact versions and Go, and sets what Go needs', async () => {
    const dir = await project([
      'runtime: [node@lts, go@1.27]',
      'tasks:',
      '  show: node && go && echo "$GOROOT|$GOTOOLCHAIN"',
      '  old-go:',
      '    run: go',
      '    service: old',
      '  first-go:',
      '    run: go',
      '    service: first',
      '  pinned-version:',
      '    run: node',
      '    service: pinned',
      'services:',
      '  old:',
      '    runtime: go@1.20',
      '    command: go',
      '  first:',
      '    runtime: go@1.20.0',
      '    command: go',
      '  pinned:',
      '    runtime: node@24.1.0',
      '    command: node',
    ]);
    const show = await portler(dir, ['run', 'show']);
    assert.equal(show.status, 0, show.stderr);
    assert.equal(show.stdout, `node 24.2.0\ngo 1.27.1\n${dir}/.global/runtimes/go/1.27.1-${HOST}|local\n`, 'lts is the newest LTS line, not 25');
    const own = await portler(dir, ['run', 'show'], { env: { GOTOOLCHAIN: 'go1.30.0' } });
    assert.match(own.stdout, /\|go1\.30\.0$/m, 'a GOTOOLCHAIN of the user\'s own stays');
    assert.equal((await portler(dir, ['run', 'first-go'])).stdout, 'go 1.20\n', 'go1.20 is 1.20.0');
    assert.equal((await portler(dir, ['run', 'old-go'])).stdout, 'go 1.20.1\n', 'an installed 1.20 does not hide 1.20.1 from go@1.20');
    assert.equal((await portler(dir, ['run', 'pinned-version'])).stdout, 'node 24.1.0\n');
  });

  it('names a selector no release matches; prereleases need their exact version', async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@26', '    command: x', 'tasks:', '  t:', '    run: "true"', '    service: api']);
    const result = await portler(dir, ['run', 't']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /error: service "api": no node release matches node@26; node versions are a version such as 24, 24\.11 or 24\.11\.0, or lts/);
  });

  it('allows plain http only to localhost, and never as a step down from https', () => {
    assert.equal(checkUrl('http://localhost:8080/dist').hostname, 'localhost');
    assert.equal(checkUrl('http://127.0.0.1:8080/dist', false).port, '8080');
    assert.throws(() => checkUrl('http://127.0.0.1:8080/dist', true), /never after https/);
    assert.throws(() => checkUrl('http://example.test/dist'), /runtime downloads use https/);
  });

  it('refuses a mirror URL with a login, without printing the password', () => {
    assert.throws(
      () => checkUrl('https://user:hunter2@mirror.example/dist'),
      (error: Error) => /cannot carry a login/.test(error.message) && !error.message.includes('hunter2'),
    );
    assert.equal(displayUrl('https://user:hunter2@mirror.example/dist'), 'https://mirror.example/dist');
  });

  it('refuses a redirect to plain http', async () => {
    const dir = await project(['runtime: node@24', 'tasks:', '  t: node', 'services:', '  x:', '    command: "true"']);
    const result = await portler(dir, ['run', 't'], { env: { PORTLER_NODE_MIRROR: `${upstream.url}/redirect/node` } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /could not read the node release list: http:\/\/example\.test\/node\/index\.json: runtime downloads use https \(plain http only to localhost, and never after https\)/);
  });

  it('installs nothing when a download does not match its checksum', async () => {
    const dir = await project(['runtime: go@1.27.0', 'tasks:', '  t: go', 'services:', '  x:', '    command: "true"']);
    upstream.corrupt = true;
    try {
      const result = await portler(dir, ['run', 't']);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /error: the project: could not install go 1\.27\.0 for go@1\.27\.0: http:\/\/127\.0\.0\.1:\d+\/go\/go1\.27\.0\.\S+\.tar\.gz does not match its published checksum \(expected sha256 [0-9a-f]{64}, got [0-9a-f]{64}\); nothing was installed/);
    } finally {
      upstream.corrupt = false;
    }
    assert.deepEqual((await fs.readdir(path.join(dir, '.global', 'runtimes', 'go'))).filter((name) => !name.startsWith('index-')), []);
    assert.deepEqual(await fs.readdir(path.join(dir, '.global', 'runtimes', '.staging')), [], 'the download is cleaned up');

    const older = await project(['runtime: node@24', 'tasks:', '  t: node', '  old:', '    run: node', '    service: x', 'services:', '  x:', '    runtime: node@24.1.0', '    command: "true"']);
    assert.equal((await portler(older, ['run', 'old'])).status, 0);
    upstream.corrupt = true;
    try {
      const result = await portler(older, ['run', 't']);
      assert.equal(result.status, 1, 'a failed check does not fall back to the installed 24.1.0');
      assert.match(result.stderr, /could not install node 24\.2\.0 for node@24: .* does not match its published checksum/);
    } finally {
      upstream.corrupt = false;
    }
  });

  it('runs an older install when the connection breaks during a download, and reads a kept checksum file again when it lacks the build', async () => {
    const dir = await project(['runtime: node@24', 'tasks:', '  t: node', '  old:', '    run: node', '    service: x', 'services:', '  x:', '    runtime: node@24.1.0', '    command: "true"']);
    assert.equal((await portler(dir, ['run', 'old'])).status, 0);
    const shasums = path.join(dir, '.global', 'runtimes', 'node', `shasums-${fnv1aBase36(`${upstream.env.PORTLER_NODE_MIRROR}/v24.2.0/SHASUMS256.txt`)}.txt`);
    await fs.writeFile(shasums, 'not the checksums\n');
    upstream.cut = true;
    try {
      const result = await portler(dir, ['run', 't']);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, 'node 24.1.0\n');
      assert.match(result.stderr, /could not install node 24\.2\.0 for node@24: .*the connection broke .*; using the installed node 24\.1\.0/);
    } finally {
      upstream.cut = false;
    }
    assert.match(await fs.readFile(shasums, 'utf8'), /node-v24\.2\.0-/, 'the kept file was read again');
  });

  it('reads the release list again when the kept copy is broken', async () => {
    const dir = await project(['runtime: node@24', 'tasks:', '  t: node', 'services:', '  x:', '    command: "true"']);
    const index = path.join(dir, '.global', 'runtimes', 'node', `index-${fnv1aBase36(`${upstream.env.PORTLER_NODE_MIRROR}/index.json`)}.json`);
    await fs.mkdir(path.dirname(index), { recursive: true });
    await fs.writeFile(index, '{truncated');
    const result = await portler(dir, ['run', 't']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'node 24.2.0\n');
  });

  it('runs an installed version offline, and needs no network at all for an installed exact version', async () => {
    const dir = await project(['runtime: node@24', 'tasks:', '  t: node', '  exact:', '    run: node', '    service: api', 'services:', '  api:', '    runtime: node@24.2.0', '    command: node']);
    assert.equal((await portler(dir, ['run', 't'])).status, 0);
    const offline = { PORTLER_NODE_MIRROR: 'http://127.0.0.1:9/node' };
    const result = await portler(dir, ['run', 't'], { env: offline });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'node 24.2.0\n');
    assert.match(result.stderr, /could not read the node release list: could not reach http:\/\/127\.0\.0\.1:9\/node\/index\.json: .*; using the installed node 24\.2\.0/);
    const exact = await portler(dir, ['run', 'exact'], { env: offline });
    assert.equal(exact.status, 0, exact.stderr);
    assert.doesNotMatch(exact.stderr, /runtime:/);
    const missing = await portler(await project(['runtime: node@22', 'tasks:', '  t: node', 'services:', '  x:', '    command: "true"']), ['run', 't'], { env: offline });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /could not read the node release list: .*\. No installed version matches node@22 either\./);
  });

  it('asks for the release list again when the copy from earlier today lacks the version', async () => {
    const dir = await project(['runtime: node@24', 'tasks:', '  t: node', '  new:', '    run: node', '    service: api', 'services:', '  api:', '    runtime: node@24.3.0', '    command: node']);
    assert.equal((await portler(dir, ['run', 't'])).stdout, 'node 24.2.0\n');
    upstream.newRelease = true;
    try {
      const result = await portler(dir, ['run', 'new']);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, 'node 24.3.0\n');
    } finally {
      upstream.newRelease = false;
    }
  });

  it('takes over the lock of an install that crashed, and says it waits', async () => {
    const dir = await project(['runtime: node@22.5.0', 'tasks:', '  t: node', 'services:', '  x:', '    command: "true"']);
    const lock = path.join(dir, '.global', 'runtimes', 'node', `22.5.0-${HOST}.lock`);
    await fs.mkdir(lock, { recursive: true });
    await fs.writeFile(path.join(lock, 'owner'), JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), at: new Date().toISOString(), token: 'gone' }));
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lock, old, old);
    const started = Date.now();
    const result = await portler(dir, ['run', 't']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /waiting for another Portler to finish installing node 22\.5\.0/);
    assert.ok(Date.now() - started < 20_000, 'no long wait for a dead owner');
  });

  it('downloads a version once when two commands need it at the same time', async () => {
    const dir = await project(['runtime: node@22.5.0', 'tasks:', '  t: node', 'services:', '  x:', '    command: "true"']);
    const before = downloads().length;
    const [a, b] = await Promise.all([portler(dir, ['run', 't']), portler(dir, ['run', 't'])]);
    assert.equal(a.status, 0, a.stderr);
    assert.equal(b.status, 0, b.stderr);
    assert.equal(a.stdout + b.stdout, 'node 22.5.0\nnode 22.5.0\n');
    assert.equal(downloads().length - before, 1);
  });

  it('installs no archive without the tool, and prefers a newer install over an old release list', async () => {
    const global = await project([]);
    const saved = process.env.PORTLER_GLOBAL_DIR;
    process.env.PORTLER_GLOBAL_DIR = global;
    try {
      const hollow = await archive('go', 'other', '1');
      const release = { version: '9.9.9', lts: false, security: false, has: () => true, artifact: async () => ({ url: `${upstream.url}/hollow/go.tar.gz`, sha256: createHash('sha256').update(hollow).digest('hex'), top: 'go' }) };
      await assert.rejects(installRelease(RUNTIME_TOOLS.go!, release, hostTarget()), /hollow\/go\.tar\.gz has no bin\/go; nothing was installed/);
      await assert.rejects(fs.access(path.join(global, 'runtimes', 'go', `9.9.9-${HOST}`)));
      const plain = await archive('go', 'go', '1', 0o644);
      const notRunnable = { ...release, artifact: async () => ({ url: `${upstream.url}/hollow/go-plain.tar.gz`, sha256: createHash('sha256').update(plain).digest('hex'), top: 'go' }) };
      await assert.rejects(installRelease(RUNTIME_TOOLS.go!, notRunnable, hostTarget()), /has no bin\/go/, 'a bin/go that cannot run is no Go');

      const mirror = 'http://127.0.0.1:9/stale-node';
      process.env.PORTLER_NODE_MIRROR = mirror;
      const index = path.join(global, 'runtimes', 'node', `index-${fnv1aBase36(`${mirror}/index.json`)}.json`);
      await fs.mkdir(path.dirname(index), { recursive: true });
      await fs.writeFile(index, JSON.stringify([{ version: 'v24.1.0', lts: 'Krypton', files: NODE_FILES }]));
      const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      await fs.utimes(index, old, old);
      const installed = path.join(global, 'runtimes', 'node', `24.9.0-${HOST}`);
      await fs.mkdir(installed);
      await fs.writeFile(path.join(installed, '.portler-runtime.json'), JSON.stringify({ tool: 'node', version: '24.9.0', target: HOST, lts: true, url: 'x', sha256: 'x' }));
      assert.equal((await planVersion('node', '24', hostTarget())).version, '24.9.0');
    } finally {
      if (saved === undefined) delete process.env.PORTLER_GLOBAL_DIR;
      else process.env.PORTLER_GLOBAL_DIR = saved;
      delete process.env.PORTLER_NODE_MIRROR;
    }
  });

  it('runs a service started with "portler start" with its tools', async () => {
    const dir = await project(YAML);
    const result = await portler(dir, ['start', 'legacy', '--drain-ms', '100']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^node 22\.5\.0$/m);
  });

  it('runs setup steps with the top-level tools and each service\'s own', async () => {
    const dir = await project(['runtime: node@24', 'setup: node', 'services:', '  api:', '    runtime: node@22', '    command: "true"', '    setup: node']);
    const result = await portler(dir, ['setup']);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split('\n');
    assert.ok(lines.indexOf('node 24.2.0') > lines.indexOf('[portler] setup project: node'), result.stdout);
    assert.ok(lines.indexOf('node 22.5.0') > lines.indexOf('[portler] setup service:api: node'), result.stdout);
  });

  it('starts a local service, its setup steps and its healthcheck command with the tools', { timeout: 30_000 }, async () => {
    const dir = await project([
      'services:',
      '  api:',
      '    runtime: node@22',
      '    command: node > started.txt && exec sleep 30',
      '    setup: node > setup.txt',
      '    healthcheck:',
      '      command: node > check.txt',
    ]);
    cleanup.unshift(async () => void (await portler(dir, ['down'])));
    const up = await portler(dir, ['up', '-d']);
    assert.equal(up.status, 0, up.stdout + up.stderr);
    for (const file of ['setup.txt', 'started.txt', 'check.txt']) {
      assert.equal(await fs.readFile(path.join(dir, file), 'utf8'), 'node 22.5.0\n', file);
    }
  });

  it('asks no server anything for a project without runtime', async () => {
    const dir = await project(['services:', '  api:', '    command: x', 'tasks:', '  t: echo plain']);
    const before = upstream.requests.length;
    const result = await portler(dir, ['run', 't']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(upstream.requests.length, before);
  });
});

function imageRuntime(tool: string, version: string): ImageRuntime {
  const artifact = (arch: string) => ({ url: `https://example.test/${tool}-${version}-${arch}.tar.gz`, sha256: `${arch === 'amd64' ? 'a' : 'b'}`.repeat(64), top: tool });
  return { tool, version, downloads: { amd64: artifact('amd64'), arm64: artifact('arm64') }, env: RUNTIME_TOOLS[tool]!.env(imageRuntimeDir(tool, version)) };
}

const IMAGE_RUNTIMES = new Map([
  ['node@24', imageRuntime('node', '24.2.0')],
  ['node@22', imageRuntime('node', '22.5.0')],
  ['go@1.27', imageRuntime('go', '1.27.1')],
]);

const installLine = (tool: string, version: string): RegExp =>
  new RegExp(`^RUN \\["sh","-c","set -eu\\\\narch=.*amd64\\) url='https://example\\.test/${tool}-${version}-amd64\\.tar\\.gz'; sum=a{64} ;;.*sha256sum -c -.*tar -xzf /tmp/runtime\\.tar\\.gz -C '/opt/portler/runtimes/${tool}/${version}' --strip-components=1 --no-same-owner`);
const profile = (...lines: string[]): string => `RUN ${JSON.stringify(['sh', '-c', `cat > /etc/profile.d/portler-runtime.sh <<'EOF'\n${lines.join('\n')}\nEOF`])}`;

describe('runtime: the image Docker and Kubernetes mode build', () => {
  const YAML = [
    'runtime: node@24',
    'use_env: [.env, config/local.env, "env/[dev].env", ..secrets/.env, "#notes.env", ../outside.env]',
    'setup:',
    '  - run: pnpm install',
    '    if_missing: node_modules',
    'prod:',
    '  setup: pnpm install --frozen-lockfile',
    'services:',
    '  api:',
    '    cwd: apps/api',
    '    runtime: go@1.27',
    '    command: pnpm dev',
    '    port: 4000',
    '    setup:',
    '      - pnpm generate',
    '      - run: echo "it\'s $HOME"',
    '        if_missing: dist/out put',
    '      - run: touch /tmp/marker',
    '        if_missing: /tmp/marker',
    '    prod:',
    '      command: pnpm start',
    '  web:',
    '    command: pnpm dev',
    '    docker:',
    '      image: example/web',
    '  db:',
    '    image: postgres:18-alpine',
    '  tool:',
    '    runtime: node@24',
  ];

  it('gives a service with runtime and no Docker config a generated build, in Docker and Kubernetes mode only', async () => {
    const dir = await project(YAML, { 'apps/api/x': '' });
    const raw = await loadConfig(dir);
    assert.equal(raw.services.api!.docker, undefined, 'plain up runs it as a process');

    for (const mode of ['docker', 'k8s'] as const) {
      const config = configForRunMode(raw, mode);
      const docker = config.services.api!.docker!;
      assert.deepEqual(docker.build, { context: '.', dockerfile: generatedDockerfilePath(dir, 'api'), args: {}, generated: true });
      assert.equal(docker.command, 'pnpm dev');
      assert.equal(docker.fromRuntime, true);
      assert.equal(config.services.web!.docker!.image, 'example/web', 'a docker: block wins');
      assert.equal(config.services.web!.docker!.build, undefined);
      assert.equal(config.services.db!.docker!.build, undefined);
      assert.equal(config.services.tool!.docker, undefined, 'nothing to run without a command');
    }

    const prod = applyProduction(configForRunMode(raw, 'docker'), true);
    assert.equal(prod.services.api!.docker!.command, 'pnpm start', 'prod.command reaches the generated container');
  });

  it('builds an image for a service whose only command is prod.command, and refuses it outside --prod', async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@24', '    prod:', '      command: node server.js']);
    const docker = configForRunMode(await loadConfig(dir), 'docker');
    assert.throws(() => validateDockerMode(docker, ['api']), /service "api" has a runtime but no command/);
    const prod = applyProduction(docker, true);
    validateDockerMode(prod, ['api']);
    assert.equal(prod.services.api!.docker!.command, 'node server.js');
  });

  it('writes a Dockerfile that downloads each tool, checks it, and runs the setup steps with the right tools', async () => {
    const dir = await project(YAML, { 'apps/api/x': '' });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const lines = renderDockerfile(config, config.services.api!, IMAGE_RUNTIMES).split('\n');
    assert.deepEqual(lines.slice(2, 4), ['FROM debian:13-slim', 'RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git libatomic1 && rm -rf /var/lib/apt/lists/*']);
    assert.match(lines[4]!, installLine('node', '24.2.0'));
    assert.match(lines[5]!, installLine('go', '1.27.1'));
    assert.match(lines[5]!, /arm64\) url='https:\/\/example\.test\/go-1\.27\.1-arm64\.tar\.gz'; sum=b{64} ;;\\n  \*\) echo \\"portler: go 1\.27\.1 has no Linux download for \$arch\\" >&2; exit 1 ;;/);
    assert.deepEqual(lines.slice(6), [
      profile(`export PATH='/opt/portler/runtimes/node/24.2.0/bin':"$PATH"`),
      'WORKDIR /app',
      'COPY . .',
      'RUN ["sh","-lc","if [ ! -e \'node_modules\' ]; then\\npnpm install\\nfi"]',
      profile('export GOTOOLCHAIN="${GOTOOLCHAIN-local}"', "export GOROOT='/opt/portler/runtimes/go/1.27.1'", `export PATH='/opt/portler/runtimes/node/24.2.0/bin:/opt/portler/runtimes/go/1.27.1/bin':"$PATH"`),
      'WORKDIR /app/apps/api',
      'RUN ["sh","-lc","pnpm generate"]',
      `RUN ["sh","-lc","if [ ! -e 'dist/out put' ]; then\\necho \\"it's $HOME\\"\\nfi"]`,
      'RUN ["sh","-lc","if [ ! -e \'/tmp/marker\' ]; then\\ntouch /tmp/marker\\nfi"]',
      '',
    ]);

    const prod = applyProduction(config, true);
    assert.ok(renderDockerfile(prod, prod.services.api!, IMAGE_RUNTIMES).includes('RUN ["sh","-lc","pnpm install --frozen-lockfile"]'), 'prod.setup replaces setup in the image too');
  });

  it('installs each version once, before the project is copied in', async () => {
    const same = configForRunMode(await loadConfig(await project(['runtime: node@24', 'setup: npm ci', 'services:', '  api:', '    command: node x'])), 'docker');
    const both = configForRunMode(await loadConfig(await project(['runtime: node@24', 'setup: npm ci', 'services:', '  api:', '    runtime: node@22', '    command: node x'])), 'docker');
    const untooled = configForRunMode(await loadConfig(await project(['setup: make prepare', 'services:', '  api:', '    runtime: node@22', '    command: node x'])), 'docker');
    const installs = (text: string) => text.split('\n').filter((line) => line.includes('sha256sum')).map((line) => /runtimes\/(\w+\/[\d.]+)'/.exec(line)![1]);
    assert.deepEqual(installs(renderDockerfile(same, same.services.api!, IMAGE_RUNTIMES)), ['node/24.2.0']);
    assert.deepEqual(installs(renderDockerfile(both, both.services.api!, IMAGE_RUNTIMES)), ['node/24.2.0', 'node/22.5.0']);
    const lines = renderDockerfile(untooled, untooled.services.api!, IMAGE_RUNTIMES).split('\n');
    const copy = lines.indexOf('COPY . .');
    assert.ok(lines.findIndex((line) => line.includes('sha256sum')) < copy, 'every install comes before the project is copied');
    assert.ok(lines.indexOf('RUN ["sh","-lc","make prepare"]') < lines.findIndex((line, i) => i > copy && line.includes('node/22.5.0/bin')), 'a top-level step without top-level tools runs before the service\'s are put on PATH');
    assert.throws(() => renderDockerfile(same, same.services.api!, new Map()), /service "api": node@24 was not resolved for the image/);
    const unused = configForRunMode(await loadConfig(await project(['runtime: node@24', 'services:', '  api:', '    runtime: node@22', '    command: node x'])), 'docker');
    assert.match(renderDockerfile(unused, unused.services.api!, new Map([['node@22', IMAGE_RUNTIMES.get('node@22')!]])), /node\/22\.5\.0/, 'top-level entries without top-level setup are not needed');
    const dollar = configForRunMode(await loadConfig(await project(['services:', '  api:', "    cwd: app $src it's", '    runtime: node@24', '    command: node x'])), 'docker');
    const broken = configForRunMode(await loadConfig(await project(['services:', '  api:', '    cwd: "a\\nb"', '    runtime: node@24', '    command: node x'])), 'docker');
    assert.throws(() => renderDockerfile(broken, broken.services.api!, IMAGE_RUNTIMES), /cwd "a\nb" has a line break, which a Dockerfile cannot hold/);
    assert.ok(renderDockerfile(dollar, dollar.services.api!, IMAGE_RUNTIMES).includes("\nWORKDIR /app/app \\$src it\\'s\n"), 'Docker would expand $src and read the quote');
  });

  it('keeps what setup creates, the env files and Portler\'s state out of the image', async () => {
    const dir = await project(YAML, { 'apps/api/x': '' });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const own = ['.git', '.portler', '**/node_modules', 'node_modules', 'apps/api/dist/out put', '.env', 'config/local.env', 'env/\\[dev\\].env', '..secrets/.env', '\\#notes.env'];
    const env = ['**/.env', '**/.env.*', '!**/.env.example'];
    const plain = renderDockerignore(config, config.services.api!, undefined).split('\n');
    assert.deepEqual(plain.filter((line) => !line.startsWith('#')), [...env, ...own, '']);
    const merged = renderDockerignore(config, config.services.api!, 'vendor\n!.env.production\n\n').split('\n');
    assert.deepEqual(merged.filter((line) => !line.startsWith('#')), [...env, '', 'vendor', '!.env.production', '', ...own, '']);
    assert.ok(merged.indexOf('!**/.env.example') < merged.indexOf('vendor'), 'the project\'s own lines win over the env defaults');
    assert.ok(merged.indexOf('!.env.production') < merged.indexOf('.env'), 'a use_env file stays out whatever the project re-includes');
  });

  it('writes both files only for services with a generated build, with the versions and Linux checksums this machine resolves', async () => {
    const dir = await project(YAML, { 'apps/api/x': '', '.dockerignore': 'tmp\n' });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const saved = { ...process.env };
    Object.assign(process.env, upstream.env, { PORTLER_GLOBAL_DIR: path.join(dir, '.global') });
    try {
      await writeGeneratedDockerfiles(config, ['api', 'web', 'db']);
    } finally {
      for (const key of [...Object.keys(upstream.env), 'PORTLER_GLOBAL_DIR']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
    assert.deepEqual((await fs.readdir(path.join(dir, '.portler', 'build'))).sort(), ['api.Dockerfile', 'api.Dockerfile.dockerignore']);
    assert.match(await fs.readFile(dockerfileIgnorePath(dir, 'api'), 'utf8'), /\n\ntmp\n\n# Added by Portler/);
    const dockerfile = await fs.readFile(generatedDockerfilePath(dir, 'api'), 'utf8');
    const goSum = createHash('sha256').update(await archive('go', 'go', '1.27.1')).digest('hex');
    const nodeSum = createHash('sha256').update(await archive('node-v24.2.0-linux-arm64', 'node', '24.2.0')).digest('hex');
    assert.match(dockerfile, new RegExp(`amd64\\) url='${upstream.url}/go/go1\\.27\\.1\\.linux-amd64\\.tar\\.gz'; sum=${goSum} ;;`));
    assert.match(dockerfile, new RegExp(`arm64\\) url='${upstream.url}/node/v24\\.2\\.0/node-v24\\.2\\.0-linux-arm64\\.tar\\.gz'; sum=${nodeSum} ;;`));
    await assert.rejects(fs.access(path.join(dir, '.global', 'runtimes', 'node', `24.2.0-${HOST}`)), 'nothing is installed on this machine for the image');
  });

  it('writes the Dockerfile of a resolved version offline', async () => {
    const dir = await project(['runtime: node@24', 'services:', '  api:', '    command: node x']);
    const src = path.resolve(import.meta.dirname, '../src');
    const write = () => {
      const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', [
        `import { configForRunMode, loadConfig } from '${src}/config/index.ts';`,
        `import { writeGeneratedDockerfiles } from '${src}/runtime/index.ts';`,
        `await writeGeneratedDockerfiles(configForRunMode(await loadConfig(process.cwd()), 'docker'), ['api']);`,
      ].join('\n')], { cwd: dir, env: { ...process.env, ...upstream.env, PORTLER_GLOBAL_DIR: path.join(dir, '.global') }, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      return new Promise<{ status: number | null; stderr: string }>((resolve) => child.on('close', (status) => resolve({ status, stderr })));
    };
    assert.equal((await write()).status, 0);
    await fs.rm(path.join(dir, '.portler', 'build'), { recursive: true });
    upstream.nodeDown = true;
    try {
      const offline = await write();
      assert.equal(offline.status, 0, offline.stderr);
    } finally {
      upstream.nodeDown = false;
    }
    assert.match(await fs.readFile(generatedDockerfilePath(dir, 'api'), 'utf8'), /node-v24\.2\.0-linux-x64\.tar\.gz'; sum=[0-9a-f]{64}/);
  });

  it('starts the container without building in the service\'s own shell', async () => {
    const dir = await project(YAML, { 'apps/api/x': '' });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const command = dockerShellCommand(config, config.services.api!, {}, new Set(), undefined, {});
    assert.doesNotMatch(command, /docker build/, 'up builds a generated image before the service starts');
    assert.match(command, /sh -lc 'pnpm dev'$/);
  });

  it('builds the image before "up docker" starts the service, and runs only top-level setup here', { timeout: 30_000 }, async () => {
    const dir = await project([
      'runtime: node@24',
      'setup: node > root-setup.txt',
      'services:',
      '  api:',
      '    command: node server.js',
      '    setup: echo on-host > service-setup.txt',
    ]);
    // A `docker` that owns the project network, has no containers, and runs one as a sleep.
    const bin = path.join(dir, 'bin');
    await fs.mkdir(bin);
    const log = path.join(dir, 'docker-calls.log');
    await fs.writeFile(
      path.join(bin, 'docker'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> '${log}'`,
        'case "$1" in',
        `  build) echo "$DOCKER_BUILDKIT" > '${dir}/buildkit.txt'; exit 0 ;;`,
        `  network) echo '${dir}' ;;`,
        '  run) exec sleep 30 ;;',
        '  *) echo "Error: No such object" >&2; exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    cleanup.unshift(async () => void (await portler(dir, ['down'], { pathDirs: [bin] })));

    const up = await portler(dir, ['up', 'docker', '-d'], { pathDirs: [bin] });
    assert.equal(up.status, 0, up.stdout + up.stderr);
    // The detached service shell reaches `docker run` after `up -d` has returned.
    let calls: string[] = [];
    for (let attempt = 0; attempt < 100 && !calls.some((call) => call.startsWith('run ')); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      calls = (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean);
    }
    const image = configForRunMode(await loadConfig(dir), 'docker').services.api!.docker!.image;
    assert.equal(calls[0], `build -t ${image} -f ${generatedDockerfilePath(dir, 'api')} ${dir}`, 'the build is the first docker call');
    assert.equal(calls.filter((call) => call.startsWith('build ')).length, 1, 'the service shell does not build again');
    assert.equal(await fs.readFile(path.join(dir, 'buildkit.txt'), 'utf8'), '1\n', 'only BuildKit reads the Dockerfile\'s own ignore file');
    assert.ok(calls.some((call) => call.startsWith('run ') && call.endsWith(`${image} sh -lc node server.js`)), calls.join('\n'));
    const dockerfile = await fs.readFile(generatedDockerfilePath(dir, 'api'), 'utf8');
    assert.match(dockerfile, /RUN \["sh","-lc","echo on-host > service-setup\.txt"\]/);
    assert.match(dockerfile, /node-v24\.2\.0-linux-x64\.tar\.gz/, 'the image gets the version this machine runs');
    assert.equal(await fs.readFile(path.join(dir, 'root-setup.txt'), 'utf8'), 'node 24.2.0\n', 'top-level setup runs on this machine with the top-level tools');
    await assert.rejects(fs.access(path.join(dir, 'service-setup.txt')), 'the service\'s setup runs in the image, not here');
    const order = up.stdout.split('\n');
    assert.ok(order.findIndex((line) => line.includes('building image')) < order.findIndex((line) => line.includes('setup project')), up.stdout);
  });

  it('still marks a pinned image as built from runtime, and writes no Dockerfile for it', async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@24', '    command: node x', '    setup: echo on-host']);
    const pinned = applyImageOverrides(configForRunMode(await loadConfig(dir), 'docker'), { api: 'ghcr.io/org/api@sha256:abc' });
    assert.equal(pinned.services.api!.docker!.build, undefined, 'nothing is built');
    assert.equal(pinned.services.api!.docker!.fromRuntime, true);
    await writeGeneratedDockerfiles(pinned, ['api']);
    await assert.rejects(fs.access(path.join(dir, '.portler', 'build')), 'no Dockerfile is written for a pinned image');
  });

  it('refuses a cwd outside the project, which the image cannot hold', async () => {
    const dir = await project(['services:', '  api:', '    cwd: ../elsewhere', '    runtime: node@24', '    command: node x']);
    const config = configForRunMode(await loadConfig(dir), 'docker');
    assert.throws(() => validateDockerMode(config, ['api']), /service "api": cwd "\.\.\/elsewhere" is outside the project, so Portler cannot build its image from runtime:/);
  });

  it('points a service with neither Docker config nor runtime at both options', async () => {
    const dir = await project(['services:', '  api:', '    command: node x', '  tool:', '    runtime: node@24']);
    const config = configForRunMode(await loadConfig(dir), 'docker');
    assert.throws(() => validateDockerMode(config, ['api']), /has no Docker config\. Add image, build, dockerfile, or docker: \{\.\.\.\}, or a runtime: so Portler builds the image/);
    assert.throws(() => validateDockerMode(config, ['tool']), /service "tool" has a runtime but no command, so there is nothing to run in an image built from it/);
  });

  it('leaves a generated service\'s setup steps to the image build in "setup docker"', async () => {
    const dir = await project(['runtime: node@24', 'setup: node', 'services:', '  api:', '    command: node x', '    setup: echo on-host']);
    const result = await portler(dir, ['setup', 'docker']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[portler\] setup service:api: runs in the image build of "portler up docker"/);
    assert.doesNotMatch(result.stdout, /^on-host$/m);
    assert.match(result.stdout, /^node 24\.2\.0$/m, 'top-level setup still runs here, with the top-level tools');
  });
});

describe('end_of_life', () => {
  it('comes with a preset version and warns after the date, the last day with fixes', async () => {
    const dir = await project(['services:', '  old:', '    use: postgres@14', '  new:', '    use: postgres@18', '  cache:', '    use: redis@8']);
    const config = await loadConfig(dir);
    assert.deepEqual(config.services.old!.endOfLife, { use: 'postgres@14', date: '2026-11-12' });
    assert.equal(config.services.cache!.endOfLife, undefined);
    assert.deepEqual(endOfLifeWarnings(config, ['old', 'new', 'cache'], '2026-11-12'), []);
    assert.deepEqual(endOfLifeWarnings(config, ['old', 'new', 'cache'], '2026-11-13'), [
      'service "old": postgres@14 gets no more fixes since 2026-11-12 (end of life). Move to a newer version when you can.',
    ]);
    assert.deepEqual(endOfLifeWarnings(config, ['new'], '2026-11-13'), [], 'only the selected services are named');
  });

  it('can be set, moved or turned off by the service', async () => {
    const dir = await project([
      'services:',
      '  own:',
      '    image: example/db:1',
      '    end_of_life: 2020-01-31',
      '  moved:',
      '    use: postgres@14',
      '    end_of_life: 2031-01-01',
      '  off:',
      '    use: postgres@14',
      '    end_of_life: ~',
      '  other-image:',
      '    use: postgres@14',
      '    image: pgvector/pgvector:pg18',
      '  built:',
      '    use: postgres@14',
      '    dockerfile: db/Dockerfile',
      '  docker-image:',
      '    use: postgres@14',
      '    docker:',
      '      image: postgres:18',
      '  other-image-dated:',
      '    use: postgres@18',
      '    image: postgres:13-alpine',
      '    end_of_life: 2025-11-13',
    ]);
    const config = await loadConfig(dir);
    assert.deepEqual(endOfLifeWarnings(config, ['own', 'moved', 'off'], '2026-12-01'), ['service "own": its end_of_life date 2020-01-31 has passed.']);
    assert.equal(config.services.off!.endOfLife, undefined);
    assert.equal(config.services['other-image']!.endOfLife, undefined, 'the preset\'s date is about the preset\'s image');
    assert.equal(config.services.built!.endOfLife, undefined);
    assert.equal(config.services['docker-image']!.endOfLife, undefined, 'a docker: image replaces the preset\'s too');
    assert.deepEqual(config.services['other-image-dated']!.endOfLife, { date: '2025-11-13' }, 'and is not named after the preset version');
    await assert.rejects(loadConfig(await project(['services:', '  db:', '    image: x', '    end_of_life: next year'])), /services\.db\.end_of_life must be a date such as 2026-11-12/);
    await assert.rejects(loadConfig(await project(['services:', '  db:', '    image: x', '    end_of_life: 2026-13-45'])), /must be a date/);
    await assert.rejects(loadConfig(await project(['services:', '  db:', '    image: x', '    end_of_life: 2025-02-31'])), /must be a date/);
  });
});

describe('portler check', () => {
  const YAML = ['runtime: node@24', 'services:', '  api:', '    runtime: go@1.27', '    command: x', '  db:', '    use: postgres@18'];
  const eol = (entries: Record<string, unknown>) => {
    upstream.eol.clear();
    for (const [key, value] of Object.entries(entries)) upstream.eol.set(key, value);
  };

  it('exits 0 when no entry has an advisory or a passed date, and downloads nothing', async () => {
    eol({ 'nodejs/24': { isEol: false, eolFrom: '2099-04-30' }, 'go/1.27': { isEol: false, eolFrom: null } });
    upstream.osv.clear();
    const dir = await project(YAML);
    const before = upstream.requests.length;
    const result = await portler(dir, ['check']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^ {2}node@24 {2}24\.2\.0\n {4}advisories: none known to OSV\.dev\n {4}end of life: 24 gets fixes until 2099-04-30$/m);
    assert.match(result.stdout, /^ {2}go@1\.27 {2}1\.27\.1\n {4}advisories: none known to OSV\.dev\n {4}end of life: 1\.27 gets fixes with no end date announced$/m);
    assert.match(result.stdout, /db {2}postgres@18 {2}gets fixes until 2030-11-14/);
    assert.match(result.stdout, /Not checked: Docker images/);
    const asked = upstream.requests.slice(before);
    assert.ok(!asked.some((request) => request.endsWith('.tar.gz')), asked.join('\n'));
    assert.equal(asked.filter((request) => request === 'POST /osv/v1/query').length, 3, 'Node once, Go as stdlib and as toolchain');
  });

  it('exits 1 and lists the advisories, fixed versions and a newer security release', async () => {
    eol({ 'nodejs/24': { isEol: false, eolFrom: '2099-04-30' }, 'go/1.20': { isEol: true, eolFrom: '2024-02-06' } });
    const vuln = (id: string, extra: Record<string, unknown> = {}) => ({ id, summary: 's', ...extra });
    upstream.osv.clear();
    upstream.osv.set('GIT https://github.com/nodejs/node 24.1.0', Array.from({ length: 12 }, (_, index) => vuln(`CVE-2026-${index}`, index === 0 ? { database_specific: { severity: 'HIGH' } } : {})));
    upstream.osv.set('Go stdlib 1.20.0', [
      vuln('GO-1', { affected: [{ package: { name: 'stdlib' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.20.1' }] }] }, { package: { name: 'golang.org/x/net' }, ranges: [{ type: 'SEMVER', events: [{ fixed: '0.36.0' }] }] }] }),
    ]);
    upstream.osv.set('Go toolchain 1.20.0', [vuln('GO-1'), vuln('GO-2')]);
    const dir = await project(['services:', '  api:', '    runtime: [node@24.1.0, go@1.20.0]', '    command: x']);
    const result = await portler(dir, ['check']);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /node@24\.1\.0 {2}24\.1\.0\n {4}advisories: 12 known to OSV\.dev\n {6}CVE-2026-0 {2}HIGH {2}no fixed version listed {2}https:\/\/osv\.dev\/vulnerability\/CVE-2026-0\n {6}CVE-2026-1 {2}no fixed version listed/);
    assert.match(result.stdout, / {6}and 2 more on https:\/\/osv\.dev\n {4}security release: 24\.2\.0 has security fixes this version lacks\n/);
    assert.match(result.stdout, /go@1\.20\.0 {2}1\.20\n {4}advisories: 2 known to OSV\.dev\n {6}GO-1 {2}fixed in 1\.20\.1 {2}https:\/\/osv\.dev\/vulnerability\/GO-1\n {6}GO-2 {2}no fixed version listed/);
    assert.match(result.stdout, /end of life: 1\.20 gets no more fixes since 2024-02-06/);
  });

  it('reports a security release published after up cached the release list', async () => {
    eol({ 'nodejs/24': { isEol: false, eolFrom: '2099-04-30' } });
    upstream.osv.clear();
    const dir = await project(['services:', '  api:', '    runtime: node@24.2.0', '    command: x']);
    assert.equal((await portler(dir, ['check'])).status, 0, 'the cached list knows no newer security release');
    upstream.newRelease = true;
    upstream.newSecurityRelease = true;
    try {
      const result = await portler(dir, ['check']);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, /security release: 24\.3\.0 has security fixes this version lacks/);
    } finally {
      upstream.newRelease = false;
      upstream.newSecurityRelease = false;
    }
  });

  it('exits 1 for a passed end-of-life date and for anything it could not check', async () => {
    const passed = await project(['services:', '  db:', '    use: mysql@8.0']);
    const old = await portler(passed, ['check']);
    assert.equal(old.status, 1);
    assert.match(old.stdout, /none: portler\.yml has no runtime entries/);
    assert.match(old.stdout, /db {2}mysql@8\.0 {2}no more fixes since 2026-04-20/);

    const today = new Date().toISOString().slice(0, 10);
    const lastDay = await portler(await project(['services:', '  db:', '    image: x', `    end_of_life: ${today}`]), ['check']);
    assert.equal(lastDay.status, 0, 'fixes still come on the date itself');
    assert.match(lastDay.stdout, new RegExp(`gets fixes until ${today}`));

    eol({});
    upstream.osv.clear();
    upstream.osvDown = true;
    try {
      const result = await portler(await project(['runtime: [node@24, go@1.99]', 'services:', '  x:', '    command: "true"']), ['check']);
      assert.equal(result.status, 1, 'a check that did not happen is not a pass');
      assert.match(result.stdout, / {4}advisories: not checked: http:\/\/127\.0\.0\.1:\d+\/osv\/v1\/query answered 503 Service Unavailable\n/);
      assert.match(result.stdout, / {4}end of life: not checked: http:\/\/127\.0\.0\.1:\d+\/eol\/products\/nodejs\/releases\/24 answered 404 Not Found/);
      assert.match(result.stdout, /^ {2}go@1\.99 {2}not checked: no go release matches go@1\.99/m);
      assert.doesNotMatch(result.stdout, /none known/);
    } finally {
      upstream.osvDown = false;
    }
  });

  it('exits 1 when the release list or OSV.dev cannot be read, or OSV.dev answers nonsense', async () => {
    eol({ 'nodejs/24': { isEol: false, eolFrom: '2099-04-30' } });
    upstream.osv.clear();
    const dir = await project(['runtime: node@24.2.0', 'tasks:', '  t: node', 'services:', '  x:', '    command: "true"']);
    assert.equal((await portler(dir, ['run', 't'])).status, 0);
    const offline = await portler(dir, ['check'], { env: { PORTLER_NODE_MIRROR: 'http://127.0.0.1:9/node' } });
    assert.equal(offline.status, 1);
    assert.match(offline.stdout, /node@24\.2\.0 {2}24\.2\.0\n {4}advisories: none known to OSV\.dev\n {4}security release: not checked: could not read the node release list: could not reach/);

    upstream.osv.set('GIT https://github.com/nodejs/node 24.2.0', [{ summary: 'no id' }]);
    const broken = await portler(dir, ['check']);
    assert.equal(broken.status, 1);
    assert.match(broken.stdout, /advisories: not checked: OSV\.dev answered with an advisory without an id/);
    upstream.osvEnvelope = { error: 'unavailable' };
    try {
      const envelope = await portler(dir, ['check']);
      assert.equal(envelope.status, 1);
      assert.match(envelope.stdout, /advisories: not checked: OSV\.dev answered without a list of advisories: \{"error":"unavailable"\}/);
    } finally {
      delete upstream.osvEnvelope;
    }
    upstream.osv.clear();
  });

  it('takes no service names', async () => {
    const dir = await project(YAML);
    const result = await portler(dir, ['check', 'api']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /check does not accept positional arguments/);
  });
});
