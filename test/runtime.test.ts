/** `runtime:`, the image built from it, `end_of_life` and `portler check`. nodejs.org, go.dev, OSV.dev and endoflife.date
 * are a local HTTP server with archives built by the system `tar`. */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { endOfLifeWarnings, validateDockerMode } from '../src/cli/services.ts';
import { applyImageOverrides, configForRunMode, loadConfig } from '../src/config/index.ts';
import { applyProduction } from '../src/config/production.ts';
import { checkLaunch } from '../src/cli/commands/up.ts';
import { serviceManifests } from '../src/k8s/manifests.ts';
import { dockerShellCommand } from '../src/process/docker.ts';
import { imageRuntimeDir, type ImageRuntime } from '../src/runtime/dockerfile.ts';
import type { Artifact } from '../src/runtime/tools.ts';
import { dockerfileIgnorePath, generatedDockerfilePath, renderDockerBuild, renderDockerignore, writeGeneratedDockerfiles } from '../src/runtime/index.ts';
import { hostTarget, IMAGE_TARGETS, targetName } from '../src/runtime/platform.ts';
import { installRelease } from '../src/runtime/store.ts';
import { RUNTIME_TOOLS } from '../src/runtime/tools.ts';
import { checkUrl, displayUrl } from '../src/runtime/http.ts';
import { fnv1aBase36 } from '../src/util/hash.ts';
import { trustTestKey } from '../src/runtime/pgp.ts';
import { signDetached, TEST_KEY } from './fixtures/pgp.ts';
import { inline } from './inline-install.ts';

// The Dockerfile writeGeneratedDockerfiles wrote, then the copies of its install scripts.
const written = async (dir: string, service: string): Promise<string> => {
  const copies = path.join(dir, '.portler', 'build', `${service}.install`);
  const files = await fs.readdir(copies).catch(() => []);
  return [await fs.readFile(generatedDockerfilePath(dir, service), 'utf8'), ...(await Promise.all(files.sort().map((file) => fs.readFile(path.join(copies, file), 'utf8'))))].join('\n');
};

const cli = path.resolve(import.meta.dirname, '../bin/portler.ts');
// The fake nodejs.org signs with the test key; this process and each Portler it starts accept that key.
trustTestKey(TEST_KEY);
const trustFixtureKey = path.resolve(import.meta.dirname, 'fixtures/trust-test-key.ts');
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
  /** OSV.dev always says there is another page. */
  osvEndless?: boolean;
  /** The git server is down. */
  gitDown?: boolean;
  /** endoflife.date answers by `<product>/<cycle>`; others are a 404. */
  eol: Map<string, unknown>;
  /** Serve archives that do not match their checksums. */
  corrupt: boolean;
  /** List Node.js 24.3.0 too, as if just published. */
  newRelease: boolean;
  /** The new release is a security release. */
  newSecurityRelease?: boolean;
  /** Break the connection in the middle of every archive. */
  cut: boolean;
  /** Sign Node.js checksum lists with something else in them, or (`missing`) not at all. */
  badSignature?: boolean | 'missing';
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
/** The commit the fixture's git server says `tag` of `repo` (`nodejs/node`) is at. */
const tagCommitOf = (repo: string, tag: string): string => createHash('sha1').update(`${repo} ${tag}`).digest('hex');
const nodeFile = (version: string, listed: string): string => `node-v${version}-${listed.replace(/^osx-(\w+)-tar$/, 'darwin-$1')}`;

async function startFixture(): Promise<Fixture & { close(): Promise<void> }> {
  const fixture = { requests: [] as string[], osv: new Map<string, unknown[]>(), osvDown: false, eol: new Map<string, unknown>(), corrupt: false, newRelease: false, cut: false } as Fixture;
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://fixture');
    fixture.requests.push(`${request.method} ${url.pathname}${url.search}`);
    const send = (status: number, body: string | Buffer, type = 'application/json') => {
      response.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) });
      response.end(body);
    };
    try {
      let match: RegExpExecArray | null;
      if (url.pathname === '/node/index.json') {
        const releases = fixture.newRelease ? [{ version: 'v24.3.0', lts: 'Krypton', security: fixture.newSecurityRelease === true }, ...NODE_RELEASES] : NODE_RELEASES;
        return send(200, JSON.stringify(releases.map((release) => ({ ...release, files: NODE_FILES }))));
      }
      if ((match = /^\/node\/v([^/]+)\/SHASUMS256\.txt(\.sig)?$/.exec(url.pathname))) {
        const version = match[1]!;
        const lines = await Promise.all(NODE_FILES.map(async (listed) => `${sha(await archive(nodeFile(version, listed), 'node', version))}  ${nodeFile(version, listed)}.tar.gz`));
        const sums = Buffer.from(`${lines.join('\n')}\n`);
        if (match[2] && fixture.badSignature === 'missing') return send(404, 'not found');
        if (match[2]) return send(200, fixture.badSignature ? signDetached(Buffer.from('other')) : signDetached(sums), 'application/pgp-signature');
        return send(200, sums, 'text/plain');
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
      // GitHub's git protocol v2: the one tag asked for, at a commit made up from its name.
      if ((match = /^\/github\/([^/]+\/[^/]+)\.git\/git-upload-pack$/.exec(url.pathname)) && request.method === 'POST') {
        let body = '';
        for await (const chunk of request) body += chunk;
        if (fixture.gitDown) return send(503, 'down', 'text/plain');
        if (request.headers['git-protocol'] !== 'version=2' || !body.includes('command=ls-refs')) return send(400, 'not v2 ls-refs', 'text/plain');
        const tag = /ref-prefix refs\/tags\/(\S+)\n/.exec(body)![1]!;
        const line = `${tagCommitOf(match[1]!, tag)} refs/tags/${tag}\n`;
        return send(200, `${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`, 'application/x-git-upload-pack-result');
      }
      if (url.pathname === '/osv/v1/query' && request.method === 'POST') {
        if (fixture.osvDown) return send(503, '{"code":14}');
        let body = '';
        for await (const chunk of request) body += chunk;
        const query = JSON.parse(body) as { version: string; package: { ecosystem: string; name: string }; commit?: string };
        const vulns = fixture.osv.get(query.commit !== undefined ? `commit ${query.commit}` : `${query.package.ecosystem} ${query.package.name} ${query.version}`) ?? [];
        if (fixture.osvEndless) return send(200, JSON.stringify({ vulns, next_page_token: 'again' }));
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
  // GitHub's git requests (for a release's commit) go to the fixture by a mirror rule in the user config.
  const userConfig = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-fixture-')), 'config.yml');
  await fs.writeFile(userConfig, `mirrors:\n  urls:\n    "https://github.com/": "${fixture.url}/github/"\n`);
  fixture.env = {
    PORTLER_CONFIG: userConfig,
    PORTLER_NODE_MIRROR: `${fixture.url}/node`,
    PORTLER_GO_MIRROR: `${fixture.url}/go`,
    PORTLER_OSV_API: `${fixture.url}/osv`,
    PORTLER_ENDOFLIFE_API: `${fixture.url}/eol`,
  };
  return Object.assign(fixture, {
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(path.dirname(userConfig), { recursive: true, force: true });
    },
  });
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
function portler(projectDir: string, args: string[], options: { pathDirs?: string[]; env?: Record<string, string>; cwd?: string } = {}): Promise<Run> {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--import', trustFixtureKey, cli, ...args], {
    cwd: options.cwd ?? projectDir,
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
    await assert.rejects(load('node'), /services\.api\.runtime: "node" needs a version: a version such as 24/);
    await assert.rejects(load('java@corretto-../x'), /has no version Portler understands; java versions are/);
    await assert.rejects(load('python@three'), /has no version Portler understands; python versions are a version such as 3/);
    await assert.rejects(load('pnpm@10'), /services\.api\.runtime: Portler cannot install "pnpm"/);
    await assert.rejects(load('constructor@24'), /cannot install "constructor"/);
    await assert.rejects(load('go:latest'), /Portler cannot install "go:latest"/, 'no hint toward an entry that would not load either');
    for (const [entry, guess] of [['ruby:3.4', 'ruby@3.4'], ['"ruby 3.4"', 'ruby@3.4'], ['go-1.27', 'go@1.27'], ['Ruby@3.4', 'ruby@3.4'], ['node:lts', 'node@lts'], ['java:zulu-17', 'java@zulu-17']]) {
      await assert.rejects(load(entry!), new RegExp(`services\\.api\\.runtime: "${entry!.replaceAll('"', '')}" is not an entry Portler reads; did you mean "${guess}"\\? An entry is tool@version$`));
    }
    await assert.rejects(load('"node@24; rm -rf /"'), /"node@24; rm -rf \/" has no version Portler understands/);
    await assert.rejects(load('[node@24, node@22]'), /lists "node" twice/);
    for (const entry of ['java@corretto-21', 'java@8u442', 'java@semeru-11.0.15+10_openj9-0.32.0', 'elixir@1.18.4-otp-27', 'python@3.14.0b1', 'dotnet@10.0.100']) {
      assert.deepEqual((await load(entry)).services.api!.runtime, [entry]);
    }
    await assert.rejects(loadConfig(await project(['runtime: { node: 24 }', 'services:', '  api:', '    command: x'])), /^Error: runtime must be a tool with its version/);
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

  it('warns when a self-update replaced a program of the shared install', async () => {
    const dir = await project(['runtime: node@24', 'tasks:', '  v: node']);
    assert.equal((await portler(dir, ['run', 'v'])).status, 0);
    const install = path.join(dir, '.global', 'runtimes', 'node', `24.2.0-${HOST}`);
    const clean = await portler(dir, ['run', 'v']);
    assert.doesNotMatch(clean.stderr, /is not what Portler installed/, 'an untouched install');
    // What `bun upgrade` does to its own file.
    const program = path.join(install, 'bin', 'node');
    await fs.writeFile(program, '#!/bin/sh\necho node 99.0.0\n', { mode: 0o755 });
    const changed = await portler(dir, ['run', 'v']);
    assert.equal(changed.stdout, 'node 99.0.0\n');
    assert.match(changed.stderr, new RegExp(`\\[portler\\] runtime: warning: node 24\\.2\\.0 in ${install.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is not what Portler installed: bin/node changed, maybe by a self-update\\. Every project with this version runs the changed one; remove that folder to install 24\\.2\\.0 again`));
    // An install from before Portler kept the sizes is not judged.
    const marker = path.join(install, '.portler-runtime.json');
    const { bins: _bins, ...old } = JSON.parse(await fs.readFile(marker, 'utf8')) as Record<string, unknown>;
    await fs.writeFile(marker, JSON.stringify(old));
    assert.doesNotMatch((await portler(dir, ['run', 'v'])).stderr, /is not what Portler installed/);
  });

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
      ['GET /node/index.json', 'GET /node/v24.2.0/SHASUMS256.txt', 'GET /node/v24.2.0/SHASUMS256.txt.sig', 'GET /node/v24.2.0/node-v24.2.0-…'],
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

  it('resolves lts, exact versions and Go, puts the tools on PATH and sets what Go needs', async () => {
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
    const own = await portler(dir, ['run', 'show'], { env: { GOTOOLCHAIN: 'go1.30.0', GOROOT: '/old/go' } });
    assert.ok(own.stdout.endsWith(`/runtimes/go/1.27.1-${HOST}|go1.30.0\n`), `the runtime's GOROOT replaces the env's, a GOTOOLCHAIN of the user's own stays: ${own.stdout}`);
    assert.equal((await portler(dir, ['run', 'first-go'])).stdout, 'go 1.20\n', 'go1.20 is 1.20.0');
    assert.equal((await portler(dir, ['run', 'old-go'])).stdout, 'go 1.20.1\n', 'an installed 1.20 does not hide 1.20.1 from go@1.20');
    assert.equal((await portler(dir, ['run', 'pinned-version'])).stdout, 'node 24.1.0\n');
  });

  it('env shows the GOROOT and GOTOOLCHAIN the runtime gives a service, not an env: value it replaces', async () => {
    const dir = await project([
      'runtime: [go@1.27]',
      'services:',
      '  api:',
      '    command: go',
      '    healthcheck: none',
      '    env:',
      '      GOROOT: /from-yml',
    ]);
    const goroot = `${dir}/.global/runtimes/go/1.27.1-${HOST}`;
    for (const args of [['env', 'api'], ['env']]) {
      const shown = await portler(dir, args);
      assert.equal(shown.status, 0, shown.stderr);
      assert.match(shown.stdout, new RegExp(`^GOROOT=${goroot.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`, 'm'), `${args.join(' ')}: ${shown.stdout}`);
      assert.match(shown.stdout, /^GOTOOLCHAIN=local$/m);
    }
    const own = await portler(dir, ['env', 'api'], { env: { GOTOOLCHAIN: 'go1.30.0' } });
    assert.doesNotMatch(own.stdout, /^GOTOOLCHAIN=/m, 'a GOTOOLCHAIN of the shell stays the service\'s, as for run');
    await fs.writeFile(path.join(dir, '.env'), 'GOTOOLCHAIN=auto\n');
    await fs.writeFile(path.join(dir, 'portler.yml'), `use_env: .env\n${await fs.readFile(path.join(dir, 'portler.yml'), 'utf8')}`);
    assert.doesNotMatch((await portler(dir, ['env', 'api'])).stdout, /^GOTOOLCHAIN=local$/m, 'nor does one of a use_env file');
    await fs.writeFile(path.join(dir, 'portler.yml'), (await fs.readFile(path.join(dir, 'portler.yml'), 'utf8')).replace('use_env: .env\n', ''));

    await fs.writeFile(path.join(dir, 'portler.yml'), (await fs.readFile(path.join(dir, 'portler.yml'), 'utf8')).replace('go@1.27', 'go@9'));
    const unknown = await portler(dir, ['env', 'api']);
    assert.equal(unknown.status, 0, 'env still shows the rest');
    assert.match(unknown.stdout, /^GOROOT=\/from-yml$/m);
    assert.match(unknown.stderr, /warning: service "api": .*go@9.*; the variables its runtime sets are not shown/);
  });

  it('names a selector no release matches; prereleases need their exact version', async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@26', '    command: x', 'tasks:', '  t:', '    run: "true"', '    service: api']);
    const result = await portler(dir, ['run', 't']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /error: service "api": no node release matches node@26 \(the newest is 25\.1\.0\); node versions are a version such as 24, 24\.11 or 24\.11\.0, or lts/);
    const old = await project(['services:', '  api:', '    runtime: node@0.1', '    command: x', 'tasks:', '  t:', '    run: "true"', '    service: api']);
    assert.match((await portler(old, ['run', 't'])).stderr, /no node release matches node@0\.1 \(the oldest here is \d+\.\d+\.\d+, the newest 25\.1\.0\); node versions are/);
  });

  it('allows plain http only to localhost, never as a step down from https, and no login in a mirror URL', () => {
    assert.equal(checkUrl('http://localhost:8080/dist').hostname, 'localhost');
    assert.equal(checkUrl('http://127.0.0.1:8080/dist', false).port, '8080');
    assert.throws(() => checkUrl('http://127.0.0.1:8080/dist', true), /never after https/);
    assert.throws(() => checkUrl('http://example.test/dist'), /runtime downloads use https/);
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
      assert.match(result.stderr, /error: top-level runtime: could not install go 1\.27\.0 for go@1\.27\.0: http:\/\/127\.0\.0\.1:\d+\/go\/go1\.27\.0\.\S+\.tar\.gz \(mirror for https:\/\/dl\.google\.com\/go\/go1\.27\.0\.\S+\.tar\.gz\) does not match its published checksum \(expected sha256 [0-9a-f]{64}, got [0-9a-f]{64}\); nothing was installed/);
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

  it('installs no Node.js whose checksum list a Node.js releaser did not sign', async () => {
    const dir = await project(['runtime: node@22', 'tasks:', '  t: node', 'services:', '  x:', '    command: "true"']);
    upstream.badSignature = true;
    const before = upstream.requests.length;
    try {
      const result = await portler(dir, ['run', 't']);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /the signature of https:\/\/nodejs\.org\/dist\/v22\.5\.0\/SHASUMS256\.txt does not match it; nothing was installed/);
      assert.ok(!upstream.requests.slice(before).some((request) => request.endsWith('.tar.gz')), 'no archive is downloaded');
      upstream.badSignature = 'missing';
      const asked = upstream.requests.length;
      const unsigned = await portler(dir, ['run', 't']);
      assert.equal(upstream.requests.slice(asked).filter((request) => request.endsWith('.sig')).length, 1, 'a missing signature is asked for once');
      assert.equal(unsigned.status, 1);
      assert.match(unsigned.stderr, /SHASUMS256\.txt\.sig \(mirror for https:\/\/nodejs\.org\/dist\/v22\.5\.0\/SHASUMS256\.txt\.sig\) answered 404 Not Found: this Node\.js release is not signed \(as none before 6\.9 is\), and Portler does not install it/);
    } finally {
      upstream.badSignature = false;
    }
    // The kept copies that failed are read again, and the signed ones count.
    const fixed = await portler(dir, ['run', 't']);
    assert.equal(fixed.status, 0, fixed.stderr);
    assert.equal(fixed.stdout, 'node 22.5.0\n');
  });

  it('runs an older install when the connection breaks during a download, and reads a kept checksum file again when it lacks the build', async () => {
    const dir = await project(['runtime: node@24', 'tasks:', '  t: node', '  old:', '    run: node', '    service: x', 'services:', '  x:', '    runtime: node@24.1.0', '    command: "true"']);
    assert.equal((await portler(dir, ['run', 'old'])).status, 0);
    const shasums = path.join(dir, '.global', 'runtimes', 'node', `kept-${fnv1aBase36(`${upstream.env.PORTLER_NODE_MIRROR}/v24.2.0/SHASUMS256.txt`)}.txt`);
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

  it('runs an installed version offline, and needs no network at all for an installed exact version', async () => {
    const dir = await project(['runtime: node@24', 'tasks:', '  t: node', '  exact:', '    run: node', '    service: api', 'services:', '  api:', '    runtime: node@24.2.0', '    command: node']);
    assert.equal((await portler(dir, ['run', 't'])).status, 0);
    const offline = { PORTLER_NODE_MIRROR: 'http://127.0.0.1:9/node' };
    const result = await portler(dir, ['run', 't'], { env: offline });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'node 24.2.0\n');
    assert.match(result.stderr, /could not read the node release list: could not reach http:\/\/127\.0\.0\.1:9\/node\/index\.json \(mirror for https:\/\/nodejs\.org\/dist\/index\.json\): .*; using the installed node 24\.2\.0/);
    const exact = await portler(dir, ['run', 'exact'], { env: offline });
    assert.equal(exact.status, 0, exact.stderr);
    assert.doesNotMatch(exact.stderr, /runtime:/);
    const missing = await portler(await project(['runtime: node@22', 'tasks:', '  t: node', 'services:', '  x:', '    command: "true"']), ['run', 't'], { env: offline });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /could not read the node release list: .*\. No installed version matches node@22 either\./);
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

  it('installs no archive without a runnable bin/<tool>', async () => {
    const global = await project([]);
    const saved = process.env.PORTLER_GLOBAL_DIR;
    process.env.PORTLER_GLOBAL_DIR = global;
    try {
      const hollow = await archive('go', 'other', '1');
      const artifact = (url: string, body: Buffer) => [{ url, checksum: { algorithm: 'sha256' as const, hex: createHash('sha256').update(body).digest('hex') }, format: 'tar.gz' as const, root: 'go' }];
      const release = { version: '9.9.9', lts: false, security: false, has: () => true, artifacts: async () => artifact(`${upstream.url}/hollow/go.tar.gz`, hollow) };
      await assert.rejects(installRelease(RUNTIME_TOOLS.go!, release, hostTarget()), /hollow\/go\.tar\.gz has no bin\/go; nothing was installed/);
      await assert.rejects(fs.access(path.join(global, 'runtimes', 'go', `9.9.9-${HOST}`)));
      const plain = await archive('go', 'go', '1', 0o644);
      const notRunnable = { ...release, artifacts: async () => artifact(`${upstream.url}/hollow/go-plain.tar.gz`, plain) };
      await assert.rejects(installRelease(RUNTIME_TOOLS.go!, notRunnable, hostTarget()), /has no bin\/go/, 'a bin/go that cannot run is no Go');
    } finally {
      if (saved === undefined) delete process.env.PORTLER_GLOBAL_DIR;
      else process.env.PORTLER_GLOBAL_DIR = saved;
    }
  });

  it('runs a service started with "portler start" with its tools', async () => {
    const dir = await project(YAML);
    const result = await portler(dir, ['start', 'legacy', '--drain-ms', '100']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^node 22\.5\.0$/m);
  });

  it('starts a local service, its setup steps and its healthcheck command with its own tools, and top-level setup with the top-level ones', { timeout: 30_000 }, async () => {
    const dir = await project([
      'runtime: node@24',
      'setup: node > root-setup.txt',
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
    assert.equal(await fs.readFile(path.join(dir, 'root-setup.txt'), 'utf8'), 'node 24.2.0\n');
  });

  it('leaves a running service alone when restart meets an entry with no release or one portler.lock does not name', { timeout: 30_000 }, async () => {
    const yaml = (entry: string) => [`runtime: ${entry}`, 'services:', '  api:', '    command: exec sleep 30'];
    const dir = await project(yaml('node@24'));
    cleanup.unshift(async () => void (await portler(dir, ['down'])));
    assert.equal((await portler(dir, ['up', '-d'])).status, 0);
    const pid = (await portler(dir, ['ps', '--json'])).stdout;

    for (const [entry, error, lock] of [
      ['node@99', /service "api": no node release matches node@99/, false],
      ['node@24.1.0', /service "api": node@24\.1\.0 is not in portler\.lock/, true],
    ] as const) {
      if (lock) {
        await fs.writeFile(path.join(dir, 'portler.yml'), [...yaml('node@24'), ''].join('\n'));
        assert.equal((await portler(dir, ['lock'])).status, 0);
      }
      await fs.writeFile(path.join(dir, 'portler.yml'), [...yaml(entry), ''].join('\n'));
      const restart = await portler(dir, ['restart', 'api']);
      assert.equal(restart.status, 1, entry);
      assert.match(restart.stderr, error);
      assert.doesNotMatch(restart.stdout, /stopped: api/, `${entry}: nothing is stopped`);
      assert.equal((await portler(dir, ['ps', '--json'])).stdout, pid, `${entry}: api still runs as before`);
    }
  });

  it('downloads nothing while up decides whether to offer a restart of a running service', { timeout: 30_000 }, async () => {
    const yaml = (entry: string) => [`runtime: ${entry}`, 'services:', '  api:', '    command: exec sleep 30', ''].join('\n');
    const dir = await project([yaml('node@24')]);
    cleanup.unshift(async () => void (await portler(dir, ['down'])));
    assert.equal((await portler(dir, ['up', '-d'])).status, 0);
    await fs.writeFile(path.join(dir, 'portler.yml'), yaml('node@22'));
    const before = downloads().length;
    const again = await portler(dir, ['up', '-d']);
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /already running/);
    assert.deepEqual(downloads().slice(before), [], 'node 22 is not downloaded for the hint');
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
  const artifact = (arch: string) => [
    { url: `https://example.test/${tool}-${version}-${arch}.tar.gz`, checksum: { algorithm: 'sha256' as const, hex: `${arch === 'amd64' ? 'a' : 'b'}`.repeat(64) }, format: 'tar.gz' as const, root: tool },
  ];
  const definition = RUNTIME_TOOLS[tool]!;
  return {
    tool,
    version,
    downloads: { amd64: artifact('amd64'), arm64: artifact('arm64') },
    bins: definition.bins,
    links: {},
    setup: [],
    aptPackages: [...(definition.aptPackages ?? [])],
    env: definition.env(imageRuntimeDir(tool, version)),
  };
}

const IMAGE_RUNTIMES = new Map([
  ['node@24', imageRuntime('node', '24.2.0')],
  ['node@22', imageRuntime('node', '22.5.0')],
  ['go@1.27', imageRuntime('go', '1.27.1')],
]);

/** The shell script of a `RUN ["sh","-c",…]` line, after any secret mounts. */
const runScript = (line: string): string => (JSON.parse(line.replace(/^RUN (?:--mount=\S+ )*/, '')) as string[])[2]!;
const getLine = (arch: string, url: string, sum: string, root: string, login = "''"): string => `\n  ${arch}) get '${url}' sha256 '${sum}' tar.gz '${root}' ${login} ;;\n`;
const profile = (...lines: string[]): string => `RUN ${JSON.stringify(['sh', '-c', `cat > /etc/profile.d/portler-runtime.sh <<'EOF'\n${lines.join('\n')}\nEOF`])}`;

describe('portler exec', () => {
  const YAML = [
    'runtime: node@24',
    'services:',
    '  api:',
    '    runtime: node@22',
    '    command: node',
    '  worker:',
    '    cwd: worker',
    '    runtime: go@1.27',
    '    command: go',
  ];
  // portler() makes the project folder HOME, and exec never uses a portler.yml in the home folder.
  const inProject = (dir: string, args: string[], options: { cwd?: string } = {}) => portler(dir, args, { ...options, env: { HOME: '/nonexistent' } });

  it('runs any command with the project\'s or a service\'s tools, from a subfolder of the checkout', async () => {
    const dir = await project(YAML, { '.git/HEAD': 'ref: refs/heads/main\n', 'web/src/.keep': '' });
    const web = path.join(dir, 'web', 'src');
    const first = await inProject(dir, ['exec', '--', 'sh', '-c', 'node; pwd; exit 3'], { cwd: web });
    assert.equal(first.status, 3, first.stderr);
    assert.equal(first.stdout, `node 24.2.0\n${web}\n`, 'the top-level entry, in the current folder; stdout is the command\'s');
    assert.match(first.stderr, /^\[portler\] runtime: downloading node 24\.2\.0 /m);
    assert.doesNotMatch(first.stderr, /service "/, 'no hint: web is no service\'s folder');
    const direct = await inProject(dir, ['exec', '--', 'node'], { cwd: web });
    assert.equal(direct.stdout, 'node 24.2.0\n');
    assert.doesNotMatch(direct.stderr, /service "/, 'no hint for api\'s node@22: the top level has node');

    assert.equal((await inProject(dir, ['x', '--service', 'api', '--', 'node'], { cwd: web })).stdout, 'node 22.5.0\n');
    const go = await inProject(dir, ['exec', '--service=worker', '--', 'sh', '-c', 'go; echo "$GOROOT"']);
    assert.equal(go.stdout, `go 1.27.1\n${dir}/.global/runtimes/go/1.27.1-${HOST}\n`, go.stderr);
    await assert.rejects(fs.access(path.join(dir, '.portler')), 'no project state');
  });

  it('points to a service whose own entries the command likely wants', async () => {
    const dir = await project(YAML, { '.git/HEAD': 'ref: refs/heads/main\n', 'worker/cmd/.keep': '' });
    const hint = '[portler] service "worker" has go@1.27 of its own: "portler exec --service worker -- ..." runs with it\n';
    const byTool = await inProject(dir, ['exec', '--', 'true']);
    assert.equal(byTool.status, 0, byTool.stderr);
    assert.ok(!byTool.stderr.includes('worker'), byTool.stderr);
    assert.ok((await inProject(dir, ['exec', '--', 'go', 'version'])).stderr.includes(hint), 'its program is the service\'s tool');
    assert.ok(!(await inProject(dir, ['exec', '--', './go'])).stderr.includes('worker'), 'a program given by its path is not the tool');
    const inFolder = await inProject(dir, ['exec', '--', 'true'], { cwd: path.join(dir, 'worker', 'cmd') });
    assert.ok(inFolder.stderr.includes(hint), `it runs in the service's folder: ${inFolder.stderr}`);
  });

  it('notes that maven has no Java when there is no java entry, no JAVA_HOME and no java on PATH', async () => {
    const dir = await project(['runtime: maven@3.9.9']);
    const maven = path.join(dir, '.global', 'runtimes', 'maven', `3.9.9-${HOST}`);
    await fs.mkdir(maven, { recursive: true });
    await fs.writeFile(path.join(maven, '.portler-runtime.json'), JSON.stringify({ tool: 'maven', version: '3.9.9', target: HOST, lts: false, artifacts: [] }));
    const withJava = path.join(dir, 'jdk', 'bin');
    await fs.mkdir(withJava, { recursive: true });
    await fs.writeFile(path.join(withJava, 'java'), '#!/bin/sh\n', { mode: 0o755 });
    const note = /\[portler\] warning: top-level runtime: maven needs Java and finds none: add java@<version> to runtime:, or set JAVA_HOME\n/;
    const none = await portler(dir, ['exec', '--', '/bin/sh', '-c', 'echo ran'], { env: { HOME: '/nonexistent', PATH: path.join(dir, 'empty') } });
    assert.equal(none.stdout, 'ran\n', none.stderr);
    assert.match(none.stderr, note);
    assert.doesNotMatch((await portler(dir, ['exec', '--', '/bin/sh', '-c', 'true'], { env: { HOME: '/nonexistent', PATH: withJava } })).stderr, note);
    assert.doesNotMatch((await portler(dir, ['exec', '--', '/bin/sh', '-c', 'true'], { env: { HOME: '/nonexistent', PATH: path.join(dir, 'empty'), JAVA_HOME: path.join(dir, 'jdk') } })).stderr, note);
  });

  it('fails instead of running with the shell\'s tools when an entry cannot be installed or is not the locked one', async () => {
    const missing = await project(['runtime: node@26', 'services:', '  x:', '    command: "true"']);
    const result = await inProject(missing, ['exec', '--', 'echo', 'ran']);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /error: top-level runtime: no node release matches node@26/);

    const dir = await project(YAML);
    assert.equal((await inProject(dir, ['lock'])).status, 0);
    const lock = JSON.parse(await fs.readFile(path.join(dir, 'portler.lock'), 'utf8')) as { runtimes: Record<string, { downloads: Record<string, Array<{ checksum: string }>> }> };
    lock.runtimes['node@24']!.downloads[HOST]![0]!.checksum = 'f'.repeat(64);
    await fs.writeFile(path.join(dir, 'portler.lock'), JSON.stringify(lock));
    const changed = await inProject(dir, ['exec', '--', 'echo', 'ran']);
    assert.equal(changed.status, 1);
    assert.equal(changed.stdout, '');
    assert.match(
      changed.stderr,
      new RegExp(`node@24: the node 24\\.2\\.0 download for ${HOST} is not the one portler\\.lock names \\(a different URL or checksum\\)\\. If portler\\.lock was edited by hand or in a merge, restore it from git, or remove its "node@24" entry`),
    );
  });
});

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

  it('keeps the runtime image when the Docker config only adds volumes, so the image user can write them in Docker and Kubernetes', async () => {
    const dir = await project([
      'services:',
      '  web: { runtime: node@24, command: node x, volumes: ["@app-data:/data", "plain:/cache"] }',
      '  side: { runtime: node@24, command: node x, docker: { volumes: ["@side:/srv/state"] } }',
      '  pinned: { runtime: node@24, command: node x, image: example/pinned:1, volumes: ["@p:/data"] }',
    ]);
    const raw = await loadConfig(dir);
    assert.equal(raw.services.web!.docker!.build?.generated, true, 'plain up builds it too, as it runs in a container');
    for (const mode of ['docker', 'k8s'] as const) {
      const config = configForRunMode(raw, mode);
      for (const name of ['web', 'side']) {
        assert.equal(config.services[name]!.docker!.fromRuntime, true, `${mode}: ${name}`);
        assert.equal(config.services[name]!.docker!.build?.generated, true, `${mode}: ${name}`);
        assert.equal(config.services[name]!.docker!.command, 'node x');
      }
      assert.equal(config.services.pinned!.docker!.fromRuntime, undefined, 'an image of its own is not built from runtime:');
      assert.equal(config.services.pinned!.docker!.build, undefined);
    }

    const docker = configForRunMode(raw, 'docker');
    assert.ok(inline(renderDockerBuild(docker, docker.services.web!, IMAGE_RUNTIMES)).split('\n').some((line) => line.startsWith('RUN ["sh","-c","own() {') && line.endsWith(`own '/data' && own '/cache'"]`)));
    const shell = dockerShellCommand(docker, docker.services.web!, {}, new Set(), undefined, {});
    const ownerFix = /docker run --rm --init --network none --user 0 --entrypoint sh --label '?portler\.project=[^ ]+ -v portler-[\w-]+-app-data:\/data portler-[\w-]+-web -c 'set -e; uid=\$\(stat -c %u "\$1"\); .*find "\$1" -depth -xdev -uid 0 -exec chown -h "\$3" \{\} \+; }' sh \/data '[^']*' 10001:10001 \)/;
    assert.match(shell, ownerFix);
    process.env.PORTLER_CONTAINER_ENGINE = 'podman';
    try {
      const podman = dockerShellCommand(docker, docker.services.web!, {}, new Set(), undefined, {});
      assert.match(podman, /podman run --rm --init --network none --user 0 --entrypoint sh .* -v portler-[\w-]+-app-data:\/data portler-[\w-]+-web -c /, 'Podman checks the volume, with the image it built');
    } finally {
      delete process.env.PORTLER_CONTAINER_ENGINE;
    }
    assert.equal(shell.match(/-exec chown/g)?.length, 1, 'a volume Portler does not own keeps its owner');
    assert.doesNotMatch(dockerShellCommand(docker, docker.services.pinned!, {}, new Set(), undefined, {}), /chown/);
    const pinned = applyImageOverrides(docker, { web: 'example/web:1' });
    assert.doesNotMatch(dockerShellCommand(pinned, pinned.services.web!, {}, new Set(), undefined, {}), /-exec chown/, 'a pinned --image may run as another user');

    const k8s = configForRunMode(raw, 'k8s');
    const deployment = serviceManifests(k8s, k8s.services.web!, 'web', []).find((manifest) => manifest.kind === 'Deployment') as any;
    assert.deepEqual(deployment.spec.template.spec.securityContext, {
      runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, fsGroupChangePolicy: 'OnRootMismatch', seccompProfile: { type: 'RuntimeDefault' },
    });
  });

  it('gives the image user the folders it creates above a volume, and keeps the owner of those that were there', async () => {
    const dir = await project(['services:', '  web: { runtime: node@24, command: node x, volumes: ["@other:/home/app/.cache/other", "@t:/tmp", "@up:/home/x/../../tmp/../home/app/.cache/other/"] }']);
    const docker = configForRunMode(await loadConfig(dir), 'docker');
    const step = inline(renderDockerBuild(docker, docker.services.web!, IMAGE_RUNTIMES)).split('\n').find((line) => line.startsWith('RUN ["sh","-c","own() {'));
    assert.ok(step, 'a step makes the folders');
    const root = path.join(dir, 'root');
    await fs.mkdir(path.join(root, 'home', 'app'), { recursive: true });
    await fs.mkdir(path.join(root, 'tmp'));
    const bin = path.join(dir, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'chown'), `#!/bin/sh\nshift\nfor f in "$@"; do echo "\${f#${root}}" >> ${JSON.stringify(path.join(dir, 'chowned'))}; done\n`, { mode: 0o755 });
    const script = (JSON.parse(step!.slice('RUN '.length)) as string[])[2]!.replaceAll("own '/", `own '${root}/`);
    const result = spawnSync('sh', ['-c', script], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok((await fs.stat(path.join(root, 'home', 'app', '.cache', 'other'))).isDirectory());
    assert.deepEqual((await fs.readFile(path.join(dir, 'chowned'), 'utf8')).trim().split('\n').sort(), ['/home/app/.cache', '/home/app/.cache/other', '/tmp']);
  });

  it('gives the image user only Docker volumes, keeps a top-level build and a docker: command, and checks a volume in one labelled container', async () => {
    const dir = await project([
      'services:',
      '  web:',
      '    runtime: node@24',
      '    command: node x',
      '    volumes: ["./config.json:/etc/app/config.json:ro", "/scratch", "@seed:/app/seed:nocopy", "@ro:/ro:ro", "/abs/host:/mnt/host"]',
      '  cmd: { runtime: node@24, docker: { command: node y, volumes: ["@c:/data"] } }',
      '  custom: { runtime: node@24, command: node x, dockerfile: Dockerfile.custom, docker: { volumes: ["@d:/data"] } }',
      '  built: { runtime: node@24, command: node x, build: ., docker: { env: { MODE: docker } } }',
      '  nullimg: { runtime: node@24, command: node x, dockerfile: Dockerfile.custom, docker: { image: ~, volumes: ["@n:/data"] } }',
      '  nocmd: { runtime: node@24, volumes: ["@x:/data"] }',
      '  named: { image: example/named:1, build: ., docker: { env: { MODE: docker } } }',
      '  prodonly: { runtime: node@24, prod: { command: node z }, volumes: ["@p:/data"] }',
    ]);
    const raw = await loadConfig(dir);
    const docker = configForRunMode(raw, 'docker');
    assert.ok(inline(renderDockerBuild(docker, docker.services.web!, IMAGE_RUNTIMES)).split('\n').some((line) => line.endsWith(`own '/scratch' && own '/app/seed' && own '/ro'"]`)), 'no folder for a bind mount, whose target may be a file');

    const shell = dockerShellCommand(docker, docker.services.web!, {}, new Set(), undefined, {});
    assert.match(shell, / -v portler-[\w-]+-seed:\/app\/seed:nocopy /, 'the check copies no image files into a nocopy volume');
    assert.doesNotMatch(shell, /-ro:\/ro portler-/, 'a read-only volume needs no write access');

    assert.equal(docker.services.named!.docker!.build, undefined, 'a docker: block runs a named top-level image as before, unbuilt');
    assert.equal(docker.services.cmd!.docker!.fromRuntime, true, 'a docker: command is enough to build from runtime:');
    assert.equal(docker.services.cmd!.docker!.build?.generated, true);
    assert.equal(docker.services.cmd!.docker!.command, 'node y');

    for (const config of [raw, docker, configForRunMode(raw, 'k8s')]) {
      assert.equal(config.services.custom!.docker!.build?.dockerfile, 'Dockerfile.custom', 'a docker: block without its own build builds the top-level Dockerfile');
      assert.equal(config.services.custom!.docker!.fromRuntime, undefined);
      assert.equal(config.services.built!.docker!.build?.generated, undefined, 'build: . is built, not the generated image');
      assert.equal(config.services.built!.docker!.fromRuntime, undefined);
      assert.equal(config.services.nullimg!.docker!.build?.dockerfile, 'Dockerfile.custom', 'image: ~ is no image');
    }

    assert.throws(() => checkLaunch(raw, 'local', ['prodonly']), /has a runtime but no command/, 'plain up runs it in the built image too, which needs a command');
    checkLaunch(applyProduction(raw, true), 'local', ['prodonly']);
    assert.throws(() => checkLaunch(raw, 'local', ['nocmd']), /has a runtime but no command/, 'no image, no build, nothing to run');
    assert.throws(() => validateDockerMode(docker, ['nocmd']), /has a runtime but no command/);
  });

  it('refuses in Docker mode a service it cannot build an image for, and builds one whose only command is prod.command under --prod', async () => {
    const dir = await project([
      'services:',
      '  outside: { cwd: ../elsewhere, runtime: node@24, command: node x }',
      '  plain: { command: node x }',
      '  tool: { runtime: node@24 }',
      '  prod-only: { runtime: node@24, prod: { command: node server.js } }',
    ]);
    const docker = configForRunMode(await loadConfig(dir), 'docker');
    const refusals: Record<string, RegExp> = {
      outside: /service "outside": cwd "\.\.\/elsewhere" is outside the project, so Portler cannot build its image from runtime:/,
      plain: /service "plain" has no Docker config\. Add image, build, dockerfile, or docker: \{\.\.\.\}, or a runtime: so Portler builds the image/,
      tool: /service "tool" has a runtime but no command, so there is nothing to run in an image built from it/,
      'prod-only': /service "prod-only" has a runtime but no command/,
    };
    for (const [name, message] of Object.entries(refusals)) assert.throws(() => validateDockerMode(docker, [name]), message, name);
    const prod = applyProduction(docker, true);
    validateDockerMode(prod, ['prod-only']);
    assert.equal(prod.services['prod-only']!.docker!.command, 'node server.js');
  });

  it('keeps the install script out of the step, which Docker prints several times when it fails', async () => {
    const dir = await project(YAML, { 'apps/api/x': '' });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const build = renderDockerBuild(config, config.services.api!, IMAGE_RUNTIMES);
    const steps = build.dockerfile.split('\n').filter((line) => line.includes('portler-install-'));
    assert.equal(steps.length, 2, build.dockerfile);
    for (const [index, step] of steps.entries()) {
      const script = build.scripts[index]!;
      assert.equal(step, `RUN --mount=type=secret,id=${script.id},required=true ["sh","/run/secrets/${script.id}"]`);
      assert.ok(step.length < 140, step);
      // Docker's cache ignores a secret's content: the id changes with it.
      assert.equal(script.id, `portler-install-${createHash('sha256').update(script.content).digest('hex').slice(0, 12)}`);
    }
    assert.deepEqual(build.scripts.map((script) => script.file.replace(/-[0-9a-f]{12}\.sh$/, '')), ['.portler/build/api.install/node-24.2.0', '.portler/build/api.install/go-1.27.1']);
    assert.ok(build.scripts[0]!.content.startsWith("set -eu\ndir='/opt/portler/runtimes/node/24.2.0'\nget() {\n"));
    assert.doesNotMatch(build.dockerfile, /get\(\) \{|curl -/, 'no script in the Dockerfile');
    assert.match(renderDockerignore(config, config.services.api!, undefined), /\n\.portler\n/, 'and none in the build context, which COPY puts into the image');
    const { buildSecrets } = await import('../src/k8s/build.ts');
    const secrets = await buildSecrets({ caFiles: [], loginHosts: [], apt: [], aptLoginHosts: [], scripts: build.scripts });
    // Files: a remote Podman before 5.8 reads an `env=` secret from its own environment.
    const sources = secrets.args.filter((arg) => arg !== '--secret').map((arg) => /^id=([^,]+),src=(.+)$/.exec(arg)!);
    assert.deepEqual(sources.map((match) => match[1]), build.scripts.map((script) => script.id));
    for (const [index, match] of sources.entries()) assert.equal(await fs.readFile(match[2]!, 'utf8'), build.scripts[index]!.content);
    await secrets.cleanup();
    await assert.rejects(fs.access(sources[0]![2]!), 'gone after the build');
  });

  it('names host.docker.internal for a proxy on this machine with Docker Desktop', async () => {
    const { loopbackProxyHint } = await import('../src/k8s/build.ts');
    const url = new URL('http://user:secret@127.0.0.1:47811');
    assert.equal(loopbackProxyHint('HTTPS_PROXY', url, 'darwin', 'docker'), 'HTTPS_PROXY points at this machine, which a Docker build cannot reach; use an address the build container can reach, such as http://host.docker.internal:47811 with Docker Desktop');
    assert.match(loopbackProxyHint('HTTPS_PROXY', new URL('http://localhost'), 'win32', 'docker'), /such as http:\/\/host\.docker\.internal with Docker Desktop$/);
    assert.equal(loopbackProxyHint('HTTPS_PROXY', url, 'linux', 'docker'), 'HTTPS_PROXY points at this machine, which a Docker build cannot reach; use an address the build container can reach', 'Docker on Linux has no such name in a build');
    assert.doesNotMatch(loopbackProxyHint('HTTPS_PROXY', url, 'darwin', 'podman'), /host\.docker\.internal/);
  });

  it('writes a Dockerfile that downloads each tool, checks it, and runs the setup steps with the right tools', async () => {
    const dir = await project(YAML, { 'apps/api/x': '' });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const lines = inline(renderDockerBuild(config, config.services.api!, IMAGE_RUNTIMES)).split('\n');
    assert.deepEqual(lines.slice(2, 5), [
      'FROM docker.io/library/debian:13-slim',
      'RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git libatomic1 && rm -rf /var/lib/apt/lists/*',
      'RUN groupadd --gid 10001 app && useradd --uid 10001 --gid 10001 --home-dir /home/app --create-home --shell /bin/sh app && install -d -o 10001 -g 10001 /app',
    ]);
    const node = runScript(lines[5]!);
    assert.ok(node.startsWith(`set -eu\ndir='/opt/portler/runtimes/node/24.2.0'\nget() {\n`), node);
    assert.ok(node.includes(getLine('amd64', 'https://example.test/node-24.2.0-amd64.tar.gz', 'a'.repeat(64), 'node')), node);
    assert.ok(node.includes(`\ntest -x "$dir"/'bin/node' || `), 'the image checks the tool is there, as this machine does');
    assert.ok(node.includes("curl -fsSL --retry 3 --connect-timeout 30 --speed-limit 1 --speed-time 60 "), 'a stalled mirror fails the build instead of hanging it');
    assert.ok(node.endsWith('\nchown -R 10001:10001 "$dir"'), 'the image user owns the install');
    const go = runScript(lines[6]!);
    assert.ok(go.includes(`  arm64) get 'https://example.test/go-1.27.1-arm64.tar.gz' sha256 '${'b'.repeat(64)}' tar.gz 'go' '' ;;\n  *) echo "portler: go 1.27.1 has no Linux download for $(dpkg --print-architecture)" >&2; exit 1 ;;`), go);
    assert.deepEqual(lines.slice(7), [
      profile(`export PATH='/opt/portler/runtimes/node/24.2.0/bin':"$PATH"`),
      'ENV HOME=/home/app',
      'ENV LANG=C.UTF-8',
      'WORKDIR /app',
      'COPY --chown=10001:10001 . .',
      'USER 10001:10001',
      'RUN ["sh","-lc","if [ ! -e \'node_modules\' ]; then\\npnpm install\\nfi"]',
      'USER root',
      profile('export GOTOOLCHAIN="${GOTOOLCHAIN-local}"', "export GOROOT='/opt/portler/runtimes/go/1.27.1'", `export PATH='/opt/portler/runtimes/node/24.2.0/bin:/opt/portler/runtimes/go/1.27.1/bin':"$PATH"`),
      'USER 10001:10001',
      'WORKDIR /app/apps/api',
      'RUN ["sh","-lc","pnpm generate"]',
      `RUN ["sh","-lc","if [ ! -e 'dist/out put' ]; then\\necho \\"it's $HOME\\"\\nfi"]`,
      'RUN ["sh","-lc","if [ ! -e \'/tmp/marker\' ]; then\\ntouch /tmp/marker\\nfi"]',
      '',
    ]);

    const prod = applyProduction(config, true);
    assert.ok(inline(renderDockerBuild(prod, prod.services.api!, IMAGE_RUNTIMES)).includes('RUN ["sh","-lc","pnpm install --frozen-lockfile"]'), 'prod.setup replaces setup in the image too');

    // A tool's setup command is a file of the install: './Install', not a command looked up on PATH.
    const erlang = { ...imageRuntime('erlang', '28.1'), setup: RUNTIME_TOOLS.erlang!.setup!(IMAGE_TARGETS.amd64)! };
    const erlangConfig = configForRunMode(await loadConfig(await project(['services:', '  api:', '    runtime: erlang@28', '    command: x'])), 'docker');
    const withErlang = inline(renderDockerBuild(erlangConfig, erlangConfig.services.api!, new Map([['erlang@28', erlang]]))).split('\n').find((line) => line.includes('erlang/28.1'))!;
    assert.ok(runScript(withErlang).includes(`\n(cd "$dir" && './Install' '-cross' '-minimal' "$dir")\ntest -x "$dir"/'bin/erl'`), runScript(withErlang));

    // Files an archive leaves out on this machine (Rust's manifest.in) stay out of the image too.
    const rust = imageRuntime('rust', '1.83.0');
    rust.downloads.amd64 = rust.downloads.amd64!.map((artifact) => ({ ...artifact, skip: ['manifest.in'] }));
    const rustConfig = configForRunMode(await loadConfig(await project(['services:', '  api:', '    runtime: rust@1.83.0', '    command: x'])), 'docker');
    const withRust = runScript(inline(renderDockerBuild(rustConfig, rustConfig.services.api!, new Map([['rust@1.83.0', rust]]))).split('\n').find((line) => line.includes('rust/1.83.0'))!);
    assert.ok(withRust.includes(`\n  shift 6; for skip in "$@"; do rm -rf "/tmp/runtime.unpacked/$root/$skip"; done\n`), withRust);
    assert.ok(withRust.includes(`tar.gz 'rust' '' 'manifest.in' ;;`), withRust);
  });

  it('installs each version once, before the project is copied in', async () => {
    const same = configForRunMode(await loadConfig(await project(['runtime: node@24', 'setup: npm ci', 'services:', '  api:', '    command: node x'])), 'docker');
    const both = configForRunMode(await loadConfig(await project(['runtime: node@24', 'setup: npm ci', 'services:', '  api:', '    runtime: node@22', '    command: node x'])), 'docker');
    const untooled = configForRunMode(await loadConfig(await project(['setup: make prepare', 'services:', '  api:', '    runtime: node@22', '    command: node x'])), 'docker');
    const installs = (text: string) => text.split('\n').filter((line) => line.includes('get() {')).map((line) => /runtimes\/(\w+\/[\d.]+)'/.exec(line)![1]);
    assert.deepEqual(installs(inline(renderDockerBuild(same, same.services.api!, IMAGE_RUNTIMES))), ['node/24.2.0']);
    assert.deepEqual(installs(inline(renderDockerBuild(both, both.services.api!, IMAGE_RUNTIMES))), ['node/24.2.0', 'node/22.5.0']);
    const lines = inline(renderDockerBuild(untooled, untooled.services.api!, IMAGE_RUNTIMES)).split('\n');
    const copy = lines.indexOf('COPY --chown=10001:10001 . .');
    assert.ok(lines.findIndex((line) => line.includes('get() {')) < copy, 'every install comes before the project is copied');
    assert.ok(lines.indexOf('RUN ["sh","-lc","make prepare"]') < lines.findIndex((line, i) => i > copy && line.includes('node/22.5.0/bin')), 'a top-level step without top-level tools runs before the service\'s are put on PATH');
    assert.throws(() => inline(renderDockerBuild(same, same.services.api!, new Map())), /service "api": node@24 was not resolved for the image/);
    const unused = configForRunMode(await loadConfig(await project(['runtime: node@24', 'services:', '  api:', '    runtime: node@22', '    command: node x'])), 'docker');
    assert.match(inline(renderDockerBuild(unused, unused.services.api!, new Map([['node@22', IMAGE_RUNTIMES.get('node@22')!]]))), /node\/22\.5\.0/, 'top-level entries without top-level setup are not needed');
    const dollar = configForRunMode(await loadConfig(await project(['services:', '  api:', "    cwd: app $src it's", '    runtime: node@24', '    command: node x'])), 'docker');
    const broken = configForRunMode(await loadConfig(await project(['services:', '  api:', '    cwd: "a\\nb"', '    runtime: node@24', '    command: node x'])), 'docker');
    assert.throws(() => inline(renderDockerBuild(broken, broken.services.api!, IMAGE_RUNTIMES)), /cwd "a\nb" has a line break, which a Dockerfile cannot hold/);
    assert.ok(inline(renderDockerBuild(dollar, dollar.services.api!, IMAGE_RUNTIMES)).includes("\nWORKDIR /app/app \\$src it\\'s\n"), 'Docker would expand $src and read the quote');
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

  it('refuses an image whose maven or gradle has no java next to it, before reading any release list', async () => {
    const load = async (yaml: string[]) => configForRunMode(await loadConfig(await project(yaml)), 'docker');
    const own = await load(['services:', '  api:', '    runtime: maven@3', '    command: mvn x']);
    await assert.rejects(writeGeneratedDockerfiles(own, ['api']), /^Error: service "api": maven@3 runs on java, and a generated image has no java of its own/);
    // Top-level setup steps run in the image with the top-level entries only.
    const top = await load(['runtime: gradle@9', 'setup: gradle build', 'services:', '  api:', '    runtime: java@21', '    command: java x']);
    await assert.rejects(writeGeneratedDockerfiles(top, ['api']), /^Error: the top-level runtime: gradle@9 runs on java/);
    const inherited = await load(['runtime: java@21', 'services:', '  api:', '    runtime: maven@3', '    command: mvn x']);
    assert.deepEqual(inherited.services.api!.runtime, ['java@21', 'maven@3'], 'a service gets the top-level java');
  });

  it('writes both files only for services with a generated build, with the versions and Linux checksums this machine resolves', async () => {
    const dir = await project(YAML, { 'apps/api/x': '', '.dockerignore': 'tmp\n', '.containerignore': 'podman-only\n' });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const saved = { ...process.env };
    Object.assign(process.env, upstream.env, { PORTLER_GLOBAL_DIR: path.join(dir, '.global') });
    try {
      process.env.PORTLER_CONTAINER_ENGINE = 'podman';
      await writeGeneratedDockerfiles(config, ['api']);
      assert.match(await fs.readFile(dockerfileIgnorePath(dir, 'api'), 'utf8'), /\n\npodman-only\n\n# Added by Portler/, 'Podman reads .containerignore first');
      delete process.env.PORTLER_CONTAINER_ENGINE;
      await writeGeneratedDockerfiles(config, ['api', 'web', 'db']);
      // A copy from an older build goes on the next write: only this build's scripts stay.
      const stale = path.join(dir, '.portler', 'build', 'api.install', 'node-24.1.0-000000000000.sh');
      await fs.writeFile(stale, 'old\n');
      await writeGeneratedDockerfiles(config, ['api', 'web', 'db']);
      await assert.rejects(fs.access(stale), 'an old copy is removed');
    } finally {
      for (const key of [...Object.keys(upstream.env), 'PORTLER_GLOBAL_DIR', 'PORTLER_CONTAINER_ENGINE']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
    assert.deepEqual((await fs.readdir(path.join(dir, '.portler', 'build'))).sort(), ['api.Dockerfile', 'api.Dockerfile.dockerignore', 'api.install']);
    assert.match(await fs.readFile(dockerfileIgnorePath(dir, 'api'), 'utf8'), /\n\ntmp\n\n# Added by Portler/);
    const dockerfile = await fs.readFile(generatedDockerfilePath(dir, 'api'), 'utf8');
    const goSum = createHash('sha256').update(await archive('go', 'go', '1.27.1')).digest('hex');
    const nodeSum = createHash('sha256').update(await archive('node-v24.2.0-linux-arm64', 'node', '24.2.0')).digest('hex');
    const copies = path.join(dir, '.portler', 'build', 'api.install');
    const files = (await fs.readdir(copies)).sort();
    assert.deepEqual(files.map((file) => file.replace(/-[0-9a-f]{12}\.sh$/, '')), ['go-1.27.1', 'node-24.2.0'], 'a copy of each install script to read');
    const scripts = (await Promise.all(files.map((file) => fs.readFile(path.join(copies, file), 'utf8')))).join('\n');
    for (const file of files) assert.ok(dockerfile.includes(`--mount=type=secret,id=portler-install-${file.slice(-15, -3)},required=true`), dockerfile);
    assert.ok(scripts.includes(getLine('amd64', `${upstream.url}/go/go1.27.1.linux-amd64.tar.gz`, goSum, 'go')), scripts);
    assert.ok(scripts.includes(getLine('arm64', `${upstream.url}/node/v24.2.0/node-v24.2.0-linux-arm64.tar.gz`, nodeSum, 'node-v24.2.0-linux-arm64')), scripts);
    await assert.rejects(fs.access(path.join(dir, '.global', 'runtimes', 'node', `24.2.0-${HOST}`)), 'nothing is installed on this machine for the image');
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
    // A `docker` that owns the project network and runs a container as a sleep, which `inspect` then reports running.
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
        `  run) touch '${dir}/running'; exec sleep 30 ;;`,
        `  inspect) [ -e '${dir}/running' ] || { echo "Error: No such object" >&2; exit 1; }; printf '{"id":"c1","labels":{"portler.project":"%s","portler.service":"api"},"running":true}\\n' '${dir}' ;;`,
        `  stop|rm) rm -f '${dir}/running' ;;`,
        '  *) echo "Error: No such object" >&2; exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    cleanup.unshift(async () => void (await portler(dir, ['down'], { pathDirs: [bin] })));

    const up = await portler(dir, ['up', 'docker', '-d'], { pathDirs: [bin] });
    assert.equal(up.status, 0, up.stdout + up.stderr);
    // `up -d` returns once the container runs.
    const calls = (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean);
    const image = configForRunMode(await loadConfig(dir), 'docker').services.api!.docker!.image;
    assert.equal(calls[0], 'version --format {{.Server.Version}}', 'up first asks whether Docker answers');
    assert.match(calls[1]!, new RegExp(`^build -t ${image} -f ${generatedDockerfilePath(dir, 'api')} --secret id=portler-install-[0-9a-f]{12},src=\\S+ ${dir}$`), 'then the build comes before any other docker call, with the install script as a secret');
    assert.equal(calls.filter((call) => call.startsWith('build ')).length, 1, 'the service shell does not build again');
    assert.equal(await fs.readFile(path.join(dir, 'buildkit.txt'), 'utf8'), '1\n', 'only BuildKit reads the Dockerfile\'s own ignore file');
    assert.ok(calls.some((call) => call.startsWith('run ') && call.endsWith(`${image} sh -lc exec node server.js`)), calls.join('\n'));
    const dockerfile = await written(dir, 'api');
    assert.match(dockerfile, /RUN \["sh","-lc","echo on-host > service-setup\.txt"\]/);
    assert.match(dockerfile, /node-v24\.2\.0-linux-x64\.tar\.gz/, 'the image gets the version this machine runs');
    assert.equal(await fs.readFile(path.join(dir, 'root-setup.txt'), 'utf8'), 'node 24.2.0\n', 'top-level setup runs on this machine with the top-level tools');
    await assert.rejects(fs.access(path.join(dir, 'service-setup.txt')), 'the service\'s setup runs in the image, not here');
    const order = up.stdout.split('\n');
    assert.ok(order.findIndex((line) => line.includes('building image')) < order.findIndex((line) => line.includes('setup project')), up.stdout);
  });

  it('shows on the terminal of "up -d" the owner notice its docker run script wrote to the log, and nothing the app printed', { timeout: 30_000 }, async () => {
    const dir = await project(['runtime: node@24', 'services:', '  api:', '    command: node server.js', '    volumes: ["@data:/data"]']);
    const bin = path.join(dir, 'bin');
    await fs.mkdir(bin);
    // The owner check container prints the notice it gets as its next-to-last argument, as the real one does for a
    // root-owned volume; the service container prints a look-alike for another volume.
    await fs.writeFile(
      path.join(bin, 'docker'),
      [
        '#!/bin/sh',
        'case "$1" in',
        '  build) exit 0 ;;',
        `  network) echo '${dir}' ;;`,
        '  run) case "$*" in',
        '    *--entrypoint*) eval "notice=\\${$(($# - 1))}"; printf \'%s\\n\' "$notice" >&2 ;;',
        `    *) echo '[portler] volume "other" belongs to root; giving it to user 10001, which the image built from runtime: runs as'; touch '${dir}/running'; exec sleep 30 ;;`,
        '  esac ;;',
        `  inspect) [ -e '${dir}/running' ] || { echo "Error: No such object" >&2; exit 1; }; printf '{"id":"c1","labels":{"portler.project":"%s","portler.service":"api"},"running":true}\\n' '${dir}' ;;`,
        `  volume) case "$*" in *'index .Labels'*) echo '${dir}' ;; *) echo 'Error: No such volume' >&2; exit 1 ;; esac ;;`,
        '  ps) ;;',
        `  stop|rm) rm -f '${dir}/running' ;;`,
        '  *) echo "Error: No such object" >&2; exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    cleanup.unshift(async () => void (await portler(dir, ['down'], { pathDirs: [bin] })));

    const up = await portler(dir, ['up', 'docker', '-d'], { pathDirs: [bin] });
    assert.equal(up.status, 0, up.stdout + up.stderr);
    const notices = up.stdout.split('\n').filter((line) => line.includes('belongs to root'));
    assert.equal(notices.length, 1, up.stdout);
    assert.match(notices[0]!, /^\[portler\] volume "portler-[\w-]+-data" belongs to root; giving it to user 10001/);
  });

  it('hands the build the proxy by name, the company CA and only the mirror logins it needs, as secrets it removes after', { timeout: 30_000 }, async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@24', '    command: node server.js']);
    const bin = path.join(dir, 'bin');
    await fs.mkdir(bin);
    const log = path.join(dir, 'docker-calls.log');
    // Copies each secret it gets, to show what the build could read.
    await fs.writeFile(
      path.join(bin, 'docker'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> '${log}'`,
        'if [ "$1" = build ]; then',
        '  previous=',
        '  for arg in "$@"; do',
        '    if [ "$previous" = --secret ]; then',
        '      id=${arg#id=}; id=${id%%,*}',
        '      case "$arg" in *,src=*) cp "${arg#*,src=}" "' + dir + '/secret-$id" ;; *,env=*) printenv "${arg#*,env=}" > "' + dir + '/secret-$id" ;; esac',
        '    fi',
        '    previous=$arg',
        '  done',
        '  exit 0',
        'fi',
        `case "$1" in network) echo '${dir}' ;; run) touch '${dir}/running'; exec sleep 30 ;; ` +
          `inspect) [ -e '${dir}/running' ] || { echo "Error: No such object" >&2; exit 1; }; ` +
          `printf '{"id":"c1","labels":{"portler.project":"%s","portler.service":"api"},"running":true}\\n' '${dir}' ;; ` +
          `stop|rm) rm -f '${dir}/running' ;; *) echo "Error: No such object" >&2; exit 1 ;; esac`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const netrc = path.join(dir, 'netrc');
    await fs.writeFile(netrc, 'machine 127.0.0.1 login ci password s3cret\nmachine github.com login me password ghp_unrelated\n');
    const ca = path.join(import.meta.dirname, 'fixtures/tls/ca.pem');
    const env = { HTTPS_PROXY: 'http://user:proxypass@proxy.corp:3128', no_proxy: 'localhost,127.0.0.1', PORTLER_CA_CERTS: ca, NETRC: netrc };
    cleanup.unshift(async () => void (await portler(dir, ['down'], { pathDirs: [bin], env })));

    const up = await portler(dir, ['up', 'docker', '-d'], { pathDirs: [bin], env });
    assert.equal(up.status, 0, up.stdout + up.stderr);
    const build = (await fs.readFile(log, 'utf8')).split('\n').find((call) => call.startsWith('build '))!;
    // Both cases: apt reads only the lowercase name, curl never the uppercase HTTP_PROXY.
    assert.match(build, / --build-arg HTTPS_PROXY --build-arg NO_PROXY --build-arg https_proxy --build-arg no_proxy --secret id=portler-ca,src=\S+ --secret id=portler-login-0,env=PORTLER_BUILD_LOGIN_0 --secret id=portler-install-[0-9a-f]{12},src=\S+ /);
    assert.doesNotMatch(build, /proxypass|s3cret/, 'no secret in the process list');
    // printenv adds a line break of its own.
    assert.equal((await fs.readFile(path.join(dir, 'secret-portler-login-0'), 'utf8')).trimEnd(), `header = "Authorization: Basic ${Buffer.from('ci:s3cret').toString('base64')}"`, 'only the login of the mirror the image downloads from');
    assert.equal((await fs.readFile(path.join(dir, 'secret-portler-ca'), 'utf8')).trim(), (await fs.readFile(ca, 'utf8')).trim());
    await assert.rejects(fs.access(/src=(\S+)/.exec(build.slice(build.indexOf('id=portler-ca')))![1]!), 'the CA file is gone after the build');

    const dockerfile = await fs.readFile(generatedDockerfilePath(dir, 'api'), 'utf8');
    assert.match(dockerfile, /\nRUN --mount=type=secret,id=portler-ca,required=true \["sh","-c","cp \/run\/secrets\/portler-ca \/usr\/local\/share\/ca-certificates\/portler-ca.crt && update-ca-certificates # sha256 [0-9a-f]{64}"\]\nENV NODE_EXTRA_CA_CERTS=\/etc\/ssl\/certs\/ca-certificates.crt\nRUN groupadd [^\n]*\nRUN --mount=type=secret,id=(portler-install-[0-9a-f]{12}),required=true --mount=type=secret,id=portler-login-0,required=true \["sh","\/run\/secrets\/\1"\]\n/);
    const install = await fs.readFile(path.join(dir, `secret-${/id=(portler-install-[0-9a-f]{12})/.exec(dockerfile)![1]}`), 'utf8');
    assert.match(install, /\n {2}amd64\) get 'http:\/\/127\.0\.0\.1:\d+\/node\/[^']+' sha256 '[0-9a-f]{64}' tar\.gz '[^']+' \/run\/secrets\/portler-login-0 ;;/, 'the build got the install script as a secret');
    assert.match(install, /curl [^\n]*\$\{6:\+-K "\$6"\} "\$1"/, 'curl reads the login from the secret');
    assert.doesNotMatch(install, /s3cret|BEGIN CERTIFICATE/);
    assert.doesNotMatch(dockerfile, /s3cret|BEGIN CERTIFICATE/, 'neither the login nor the CA is written into the Dockerfile');
    assert.match(await fs.readFile(`${generatedDockerfilePath(dir, 'api')}.dockerignore`, 'utf8'), /\nnetrc\n/, 'a netrc in the project stays out of the image');
    const caHash = createHash('sha256').update(await fs.readFile(path.join(dir, 'secret-portler-ca'))).digest('hex');
    assert.ok(dockerfile.includes(`update-ca-certificates # sha256 ${caHash}`), 'a new CA changes the step, so Docker does not reuse the old one from its cache');
  });

  it('hands the build the proxy a locked admin policy sets, not the environment\'s or the user config\'s, and names the policy in its warning', { timeout: 30_000 }, async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@24', '    command: node server.js']);
    const bin = path.join(dir, 'bin');
    await fs.mkdir(bin);
    const log = path.join(dir, 'docker-calls.log');
    await fs.writeFile(
      path.join(bin, 'docker'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> '${log}'`,
        `if [ "$1" = build ]; then env | grep -iE '^(https?|no|all)_proxy=' | sort | sed 's/^/ENV /' >> '${log}'; exit 0; fi`,
        `case "$1" in network) echo '${dir}' ;; run) touch '${dir}/running'; exec sleep 30 ;; ` +
          `inspect) [ -e '${dir}/running' ] || { echo "Error: No such object" >&2; exit 1; }; ` +
          `printf '{"id":"c1","labels":{"portler.project":"%s","portler.service":"api"},"running":true}\\n' '${dir}' ;; ` +
          `stop|rm) rm -f '${dir}/running' ;; *) echo "Error: No such object" >&2; exit 1 ;; esac`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const policyFile = path.join(dir, 'policy.yml');
    await fs.writeFile(policyFile, 'version: 1\nnetwork:\n  proxy: { https: "http://127.0.0.1:3128", no_proxy: [corp.example] }\n  locked: [proxy]\n', { mode: 0o644 });
    const config = path.join(dir, 'config.yml');
    await fs.writeFile(config, 'proxy:\n  http: http://user-proxy.example:1\n');
    const env = { PORTLER_POLICY_FILE: policyFile, PORTLER_CONFIG: config, HTTPS_PROXY: 'http://env-proxy.example:2', ALL_PROXY: 'http://env-all.example:3', NO_PROXY: '*' };
    cleanup.unshift(async () => void (await portler(dir, ['down'], { pathDirs: [bin], env })));

    const up = await portler(dir, ['up', 'docker', '-d'], { pathDirs: [bin], env });
    assert.equal(up.status, 0, up.stdout + up.stderr);
    const calls = await fs.readFile(log, 'utf8');
    const build = calls.split('\n').find((call) => call.startsWith('build '))!;
    // What the policy does not set goes in empty, so Docker does not fill it from its own config.
    assert.match(build, / --build-arg HTTP_PROXY= --build-arg HTTPS_PROXY --build-arg NO_PROXY --build-arg ALL_PROXY= --build-arg http_proxy= --build-arg https_proxy --build-arg no_proxy --build-arg all_proxy= --build-arg FTP_PROXY= --build-arg ftp_proxy= /);
    const seen = calls.split('\n').filter((line) => line.startsWith('ENV ')).sort();
    assert.deepEqual(seen, ['ENV HTTPS_PROXY=http://127.0.0.1:3128', 'ENV NO_PROXY=corp.example', 'ENV https_proxy=http://127.0.0.1:3128', 'ENV no_proxy=corp.example']);
    assert.ok(up.stderr.includes(`warning: network.proxy.https in the admin policy ${policyFile} points at this machine`), up.stderr);
  });

  it('reads a failed download from progress lines, and keeps a proxy login out of the message', async () => {
    const { downloadFailure } = await import('../src/k8s/build.ts');
    assert.equal(
      downloadFailure('progress\r#7 0.1 curl: (7) Failed to connect to proxy http://alice:secret@proxy.example:3128\r#7 0.2 portler: could not download jq 1.7.1\r#7 ERROR', 'app', undefined),
      'the image build for app could not download jq 1.7.1: curl: (7) Failed to connect to proxy http://alice:***@proxy.example:3128',
    );
    assert.equal(downloadFailure('#7 ERROR: exit code: 1\n', 'app', undefined), undefined, 'not a download');
  });

  it('ends a failed runtime download in the image build with the tool, curl\'s error and the proxy hint', { timeout: 30_000 }, async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@24', '    command: node server.js']);
    const bin = path.join(dir, 'bin');
    await fs.mkdir(bin);
    // As BuildKit shows a RUN step whose download failed: curl's line, then the line the install step adds.
    await fs.writeFile(
      path.join(bin, 'docker'),
      [
        '#!/bin/sh',
        'if [ "$1" = build ]; then',
        '  file=$(printf "%s\\n" "$@" | grep -A1 -x -- -f | tail -n 1)',
        '  echo "#7 [4/6] RUN [sh -c set -eu ...]" >&2',
        '  echo "#7 0.300 curl: (7) Failed to connect to 127.0.0.1 port 3128 after 0 ms: Could not connect to server" >&2',
        '  script=$(printf "%s\\n" "$@" | sed -n "s/^id=portler-install-[0-9a-f]*,src=//p" | head -n 1)',
        `  echo "#7 0.301 $(grep -o "portler: could not download [^']*" "$script" | head -n 1)" >&2`,
        '  echo "#7 ERROR: process did not complete successfully: exit code: 1" >&2',
        '  echo "ERROR: failed to solve: exit code: 1" >&2',
        '  exit 1',
        'fi',
        'case "$1" in network) echo x ;; *) echo "Error: No such object" >&2; exit 1 ;; esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const up = await portler(dir, ['up', 'docker', '-d'], { pathDirs: [bin], env: { HTTPS_PROXY: 'http://127.0.0.1:3128' } });
    assert.equal(up.status, 1, up.stdout + up.stderr);
    const last = up.stderr.trimEnd().split('\n').at(-1)!;
    assert.match(last, /^\[portler\] error: the image build for api could not download node 24\.\d+\.\d+: curl: \(7\) Failed to connect to 127\.0\.0\.1 port 3128 after 0 ms: Could not connect to server\. HTTPS_PROXY points at this machine, which a Docker build cannot reach; use an address the build container can reach/);
  });

  // The image's own tools: Debian has them all; a Mac without GNU coreutils lacks sha512sum.
  const imageTools = ['tar', 'xz', 'unzip', 'sha256sum', 'sha512sum'].every((tool) => {
    try {
      execFileSync('sh', ['-c', `command -v ${tool}`], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  });

  it('runs the install step it writes: zip and tar.xz, SHA-512, several files into one folder', { skip: !imageTools && 'needs xz, unzip and sha512sum' }, async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@24', '    command: node x']);
    const fixtures = path.join(import.meta.dirname, 'fixtures', 'archives');
    const digest = async (algorithm: string, file: string) => createHash(algorithm).update(await fs.readFile(path.join(fixtures, file))).digest('hex');
    const xzSum = await digest('sha256', 'tool-blocks.tar.xz');
    const runtime = (zipSum: string): ImageRuntime => ({
      tool: 'node',
      version: '24.2.0',
      downloads: {
        amd64: [
          { url: 'https://example.test/tool.zip', checksum: { algorithm: 'sha512', hex: zipSum }, format: 'zip', root: 'top/bin' },
          { url: 'https://example.test/tool-blocks.tar.xz', checksum: { algorithm: 'sha256', hex: xzSum }, format: 'tar.xz', root: 'top/lib' },
        ],
      },
      bins: ['tool'],
      links: { 'tool-link': 'tool' },
      setup: [],
      aptPackages: ['unzip', 'xz-utils'],
      env: { paths: [], env: {}, defaults: {} },
    });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const render = (zipSum: string) => inline(renderDockerBuild(config, config.services.api!, new Map([['node@24', runtime(zipSum)]]))).split('\n');
    const lines = render(await digest('sha512', 'tool.zip'));
    assert.equal(lines[3], 'RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git unzip xz-utils && rm -rf /var/lib/apt/lists/*');

    // curl and dpkg stand in for the image's; tar, xz, unzip and the checksum tools are the real ones.
    const stubs = path.join(dir, 'stubs');
    await fs.mkdir(stubs);
    await fs.writeFile(path.join(stubs, 'dpkg'), '#!/bin/sh\necho amd64\n', { mode: 0o755 });
    await fs.writeFile(path.join(stubs, 'curl'), `#!/bin/sh\nout=\nurl=\nwhile [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; https://*) url=$1 ;; esac; shift; done\ncp "${fixtures}/\${url##*/}" "$out"\n`, { mode: 0o755 });
    const install = path.join(dir, 'install');
    const runInstall = (script: string) => {
      // Only root can hand the files to the image user; the build runs as root, this test does not.
      const local = script.replace(`dir='/opt/portler/runtimes/node/24.2.0'`, `dir='${install}'`).replaceAll('/tmp/runtime.', `${dir}/runtime.`).replace(/\nchown -R 10001:10001 "\$dir"/, '');
      return execFileSync('sh', ['-c', local], { env: { ...process.env, PATH: `${stubs}:${process.env.PATH}` }, encoding: 'utf8', stdio: 'pipe' });
    };
    runInstall(runScript(lines.find((line) => line.includes('get() {'))!));
    assert.deepEqual((await fs.readdir(install)).sort(), ['alias', 'random.bin', 'text.txt', 'tool', 'tool-link']);
    assert.equal(await fs.readlink(path.join(install, 'tool-link')), 'tool');
    assert.equal(await fs.readFile(path.join(install, 'tool'), 'utf8'), '#!/bin/sh\necho tool\n');

    await fs.rm(install, { recursive: true });
    const wrong = render('0'.repeat(128));
    assert.throws(() => runInstall(runScript(wrong.find((line) => line.includes('get() {'))!)), /Command failed/, 'a file that fails its checksum stops the build');
    await assert.rejects(fs.access(path.join(install, 'tool')));
  });

  it('runs the install step of a forge release: an archive\'s only folder is the install, a bare program is named', async () => {
    const dir = await project(['services:', '  api:', '    runtime: [github:acme/a@1, github:acme/b@1]', '    command: a']);
    const fixtures = path.join(dir, 'fixtures');
    await fs.mkdir(path.join(fixtures, 'a-1.0.0', 'bin'), { recursive: true });
    await fs.writeFile(path.join(fixtures, 'a-1.0.0', 'bin', 'a'), '#!/bin/sh\necho a\n', { mode: 0o755 });
    execFileSync('tar', ['-czf', path.join(fixtures, 'a-linux-amd64.tar.gz'), '-C', fixtures, 'a-1.0.0'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    await fs.writeFile(path.join(fixtures, 'b-linux-amd64'), '#!/bin/sh\necho b\n');
    const sum = async (file: string) => createHash('sha256').update(await fs.readFile(path.join(fixtures, file))).digest('hex');
    const runtime = (name: string, artifact: Artifact): ImageRuntime => ({
      tool: name,
      version: '1.0.0',
      downloads: { amd64: [artifact] },
      bins: [],
      links: {},
      setup: [],
      aptPackages: [],
      env: { paths: [], env: {}, defaults: {} },
    });
    const runtimes = new Map([
      ['github:acme/a@1', runtime('github:acme/a', { url: 'https://example.test/a-linux-amd64.tar.gz', checksum: { algorithm: 'sha256', hex: await sum('a-linux-amd64.tar.gz') }, format: 'tar.gz', root: '', hoist: true })],
      ['github:acme/b@1', runtime('github:acme/b', { url: 'https://example.test/b-linux-amd64', checksum: { algorithm: 'sha256', hex: await sum('b-linux-amd64') }, format: 'file', root: 'b' })],
    ]);
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const scripts = inline(renderDockerBuild(config, config.services.api!, runtimes)).split('\n').filter((line) => line.includes('get() {')).map(runScript);
    assert.ok(scripts[0]!.includes(`dir='/opt/portler/runtimes/github/acme/a/1.0.0'`), 'no ":" in the folder, which goes on PATH');
    const stubs = path.join(dir, 'stubs');
    await fs.mkdir(stubs);
    await fs.writeFile(path.join(stubs, 'dpkg'), '#!/bin/sh\necho amd64\n', { mode: 0o755 });
    await fs.writeFile(path.join(stubs, 'curl'), `#!/bin/sh\nout=\nurl=\nwhile [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; https://*) url=$1 ;; esac; shift; done\ncp "${fixtures}/\${url##*/}" "$out"\n`, { mode: 0o755 });
    for (const [name, script] of [['a', scripts[0]!], ['b', scripts[1]!]] as const) {
      const local = script.replace(/^dir='[^']*'$/m, `dir='${path.join(dir, name)}'`).replaceAll('/tmp/runtime.', `${dir}/runtime.`).replace(/\nchown -R 10001:10001 "\$dir"/, '');
      execFileSync('sh', ['-c', local], { env: { ...process.env, PATH: `${stubs}:${process.env.PATH}` }, stdio: 'pipe' });
    }
    assert.equal(execFileSync(path.join(dir, 'a', 'bin', 'a'), { encoding: 'utf8' }), 'a\n');
    assert.equal(execFileSync(path.join(dir, 'b', 'b'), { encoding: 'utf8' }), 'b\n');
  });

  it('still marks a pinned image as built from runtime, and writes no Dockerfile for it', async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@24', '    command: node x', '    setup: echo on-host']);
    const pinned = applyImageOverrides(configForRunMode(await loadConfig(dir), 'docker'), { api: 'ghcr.io/org/api@sha256:abc' });
    assert.equal(pinned.services.api!.docker!.build, undefined, 'nothing is built');
    assert.equal(pinned.services.api!.docker!.fromRuntime, true);
    await writeGeneratedDockerfiles(pinned, ['api']);
    await assert.rejects(fs.access(path.join(dir, '.portler', 'build')), 'no Dockerfile is written for a pinned image');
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
    assert.equal(config.services['docker-image']!.endOfLife, undefined, 'the preset\'s date is about the preset\'s image');
    assert.deepEqual(config.services['other-image-dated']!.endOfLife, { date: '2025-11-13' }, 'an own date is not named after the preset version');
    await assert.rejects(loadConfig(await project(['services:', '  db:', '    image: x', '    end_of_life: 2025-02-31'])), /services\.db\.end_of_life must be a date such as 2026-11-12/);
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
    assert.match(result.stdout, /node@24 +24\.2\.0\n +advisories: none known to OSV\.dev\n +end of life: 24 gets fixes until 2099-04-30$/m);
    assert.match(result.stdout, /go@1\.27 +1\.27\.1\n +advisories: none known to OSV\.dev\n +end of life: 1\.27 gets fixes with no end date announced$/m);
    assert.match(result.stdout, /db +postgres@18 +gets fixes until 2030-11-14/);
    assert.match(result.stdout, /Not checked: Docker images.*\. OSV\.dev lists most, not all, advisories for Node\.js\.$/m);
    const asked = upstream.requests.slice(before);
    assert.ok(!asked.some((request) => request.endsWith('.tar.gz')), asked.join('\n'));
    assert.equal(asked.filter((request) => request === 'POST /osv/v1/query').length, 4, 'Node by version and by commit, Go as stdlib and as toolchain');
  });

  it('says OSV.dev misses some Node.js advisories only when a node entry was checked', async () => {
    eol({ 'go/1.27': { isEol: false, eolFrom: null } });
    upstream.osv.clear();
    const result = await portler(await project(['runtime: go@1.27']), ['check']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Not checked: Docker images/);
    assert.doesNotMatch(result.stdout, /Node\.js/);
  });

  it('exits 1 and lists the advisories, fixed versions and a newer security release', async () => {
    eol({ 'nodejs/24': { isEol: false, eolFrom: '2099-04-30' }, 'go/1.20': { isEol: true, eolFrom: '2024-02-06' } });
    const vuln = (id: string, extra: Record<string, unknown> = {}) => ({ id, summary: 's', ...extra });
    upstream.osv.clear();
    upstream.osv.set('GIT https://github.com/nodejs/node 24.1.0', Array.from({ length: 11 }, (_, index) => vuln(`CVE-2026-${index}`, index === 0 ? { database_specific: { severity: 'HIGH' } } : {})));
    // OSV.dev files some advisories by commit only: the tag's commit finds them, and one found both ways counts once.
    upstream.osv.set(`commit ${tagCommitOf('nodejs/node', 'v24.1.0')}`, [vuln('CVE-2026-10'), vuln('CVE-2026-11')]);
    upstream.osv.set('Go stdlib 1.20.0', [
      vuln('GO-1', { affected: [{ package: { name: 'stdlib' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.20.1' }] }] }, { package: { name: 'golang.org/x/net' }, ranges: [{ type: 'SEMVER', events: [{ fixed: '0.36.0' }] }] }] }),
    ]);
    upstream.osv.set('Go toolchain 1.20.0', [vuln('GO-1'), vuln('GO-2')]);
    const dir = await project(['services:', '  api:', '    runtime: [node@24.1.0, go@1.20.0]', '    command: x']);
    const result = await portler(dir, ['check']);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /node@24\.1\.0 +24\.1\.0\n +advisories: 12 known to OSV\.dev\n +CVE-2026-0 +HIGH +no fixed version listed +https:\/\/osv\.dev\/vulnerability\/CVE-2026-0\n +CVE-2026-1 +no fixed version listed/);
    assert.match(result.stdout, /and 2 more on https:\/\/osv\.dev\n +security release: 24\.2\.0 has security fixes this version lacks\n/);
    assert.match(result.stdout, /go@1\.20\.0 +1\.20\n +advisories: 2 known to OSV\.dev\n +GO-1 +fixed in 1\.20\.1 +https:\/\/osv\.dev\/vulnerability\/GO-1\n +GO-2 +no fixed version listed/);
    assert.match(result.stdout, /end of life: 1\.20 gets no more fixes since 2024-02-06/);

    const json = await portler(dir, ['check', '--json']);
    assert.equal(json.status, 1);
    const report = JSON.parse(json.stdout) as { runtimes: Array<Record<string, any>>; services: unknown[]; found: number; unchecked: number };
    assert.deepEqual([report.found, report.unchecked, report.services], [2, 0, []]);
    const [node, go] = report.runtimes;
    assert.deepEqual([node!.entry, node!.version, node!.advisories.length, node!.securityRelease], ['node@24.1.0', '24.1.0', 12, '24.2.0']);
    assert.deepEqual(node!.advisories[0], { id: 'CVE-2026-0', severity: 'HIGH', summary: 's', fixed: [], url: 'https://osv.dev/vulnerability/CVE-2026-0' });
    assert.equal(node!.advisories[1].severity, null, 'a missing severity is null');
    assert.deepEqual(go!.endOfLife, { cycle: '1.20', eolFrom: '2024-02-06', ended: true, error: null });
    assert.equal(go!.advisoryError, null);

    // Without the commit, the advisories by version are still listed, and the missing part is said.
    upstream.gitDown = true;
    try {
      const partly = await portler(dir, ['check']);
      assert.equal(partly.status, 1);
      assert.match(partly.stdout, /node@24\.1\.0 +24\.1\.0\n +advisories: 11 known to OSV\.dev\n/);
      assert.match(partly.stdout, /advisories by commit: not checked: http:\/\/127\.0\.0\.1:\d+\/github\/nodejs\/node\.git\/git-upload-pack \(mirror for https:\/\/github\.com\/nodejs\/node\.git\/git-upload-pack\) answered 503/);
    } finally {
      upstream.gitDown = false;
    }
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

  it('exits 1 for a passed end-of-life date, and 3 for anything it could not check: OSV.dev, endoflife.date, the release list, a bad answer', async () => {
    const passed = await project(['services:', '  db:', '    use: mysql@8.0']);
    const old = await portler(passed, ['check']);
    assert.equal(old.status, 1);
    assert.match(old.stdout, /none: portler\.yml has no runtime entries/);
    assert.match(old.stdout, /db +mysql@8\.0 +no more fixes since 2026-04-20/);

    const today = new Date().toISOString().slice(0, 10);
    const lastDay = await portler(await project(['services:', '  db:', '    image: x', `    end_of_life: ${today}`]), ['check']);
    assert.equal(lastDay.status, 0, 'fixes still come on the date itself');
    assert.match(lastDay.stdout, new RegExp(`gets fixes until ${today}`));

    eol({});
    upstream.osv.clear();
    upstream.osvDown = true;
    try {
      const result = await portler(await project(['runtime: [node@24, go@1.99]', 'services:', '  x:', '    command: "true"']), ['check']);
      assert.equal(result.status, 3, 'a check that did not happen is not a pass');
      assert.match(result.stdout, /advisories: not checked: http:\/\/127\.0\.0\.1:\d+\/osv\/v1\/query answered 503 Service Unavailable\n/);
      assert.match(result.stdout, /end of life: not checked: http:\/\/127\.0\.0\.1:\d+\/eol\/products\/nodejs\/releases\/24 answered 404 Not Found/);
      assert.match(result.stdout, /go@1\.99 +not checked: no go release matches go@1\.99/);
      assert.doesNotMatch(result.stdout, /none known/);
      const json = await portler(await project(['runtime: node@24', 'services:', '  x:', '    command: "true"']), ['check', '--json']);
      assert.equal(json.status, 3);
      const [node] = (JSON.parse(json.stdout) as { runtimes: Array<Record<string, unknown>> }).runtimes;
      assert.equal(node!.advisories, null);
      assert.match(String(node!.advisoryError), /answered 503/);
      assert.match(String((node!.endOfLife as { error: string }).error), /answered 404/);
    } finally {
      upstream.osvDown = false;
    }

    eol({ 'nodejs/24': { isEol: false, eolFrom: '2099-04-30' } });
    upstream.osv.clear();
    const dir = await project(['runtime: node@24.2.0', 'tasks:', '  t: node', 'services:', '  x:', '    command: "true"']);
    assert.equal((await portler(dir, ['run', 't'])).status, 0);
    const offline = await portler(dir, ['check'], { env: { PORTLER_NODE_MIRROR: 'http://127.0.0.1:9/node' } });
    assert.equal(offline.status, 3);
    assert.match(offline.stdout, /node@24\.2\.0 +24\.2\.0\n +advisories: none known to OSV\.dev\n +security release: not checked: could not read the node release list: could not reach/);

    upstream.osv.set('GIT https://github.com/nodejs/node 24.2.0', [{ summary: 'no id' }]);
    const broken = await portler(dir, ['check']);
    assert.equal(broken.status, 3);
    assert.match(broken.stdout, /advisories: not checked: OSV\.dev answered with an advisory without an id/);

    upstream.osv.set('GIT https://github.com/nodejs/node 24.2.0', [{ id: 'CVE-1' }]);
    upstream.osvEndless = true;
    try {
      const endless = await portler(dir, ['check']);
      assert.equal(endless.status, 3);
      assert.match(endless.stdout, /advisories: not checked: OSV\.dev sent more than 20 pages, or one twice/);
    } finally {
      upstream.osvEndless = false;
    }

    // Terminal control characters from a server reach the terminal written out.
    upstream.osv.set('GIT https://github.com/nodejs/node 24.2.0', [{ id: '\u001b[31mFAKE' }]);
    eol({ 'nodejs/24': { isEol: false, eolFrom: '2099-04-30\u001b]0;title\u0007' } });
    const escaped = await portler(dir, ['check']);
    assert.doesNotMatch(escaped.stdout, /[\u001b\u0007]/);
    assert.match(escaped.stdout, /\\u\{1b\}\[31mFAKE/);
    assert.match(escaped.stdout, /2099-04-30\\u\{1b\}\]0;title\\u\{7\}/);
    upstream.osv.clear();
  });

  it('takes no service names', async () => {
    const result = await portler(await project(YAML), ['check', 'api']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /check does not accept positional arguments/);
  });
});

describe('portler lock', () => {
  const YAML = ['runtime: node@24', 'services:', '  api:', '    runtime: go@1.27', '    command: x', 'tasks:', '  t: node', '  g:', '    run: go', '    service: api'];
  const readLockFile = async (dir: string) => JSON.parse(await fs.readFile(path.join(dir, 'portler.lock'), 'utf8')) as {
    portlerLock: number;
    runtimes: Record<string, { version: string; downloads?: Record<string, Array<{ url: string; algorithm: string; checksum: string }>> }>;
  };
  const withNewRelease = async <T>(run: () => Promise<T>): Promise<T> => {
    upstream.newRelease = true;
    try {
      return await run();
    } finally {
      upstream.newRelease = false;
    }
  };

  it('records the upstream downloads for every machine, and up, run and check then use only those', async () => {
    const dir = await project(YAML);
    const before = upstream.requests.length;
    const locked = await portler(dir, ['lock']);
    assert.equal(locked.status, 0, locked.stderr);
    assert.match(locked.stdout, /^ {2}go@1\.27 +1\.27\.1 +linux-x64, linux-arm64, linux-x64-musl, linux-arm64-musl, darwin-x64, darwin-arm64$/m);
    assert.match(locked.stdout, /^ {2}node@24 +24\.2\.0 /m);
    assert.match(locked.stdout, /wrote portler\.lock \(2 entries\)/);
    assert.ok(!upstream.requests.slice(before).some((request) => request.endsWith('.tar.gz')), 'nothing is downloaded');

    const lock = await readLockFile(dir);
    assert.equal(lock.portlerLock, 1);
    assert.deepEqual(Object.keys(lock.runtimes), ['go@1.27', 'node@24']);
    const node = lock.runtimes['node@24']!;
    assert.deepEqual(Object.keys(node.downloads!), ['linux-x64', 'linux-arm64', 'linux-x64-musl', 'linux-arm64-musl', 'darwin-x64', 'darwin-arm64']);
    assert.deepEqual(node.downloads!['linux-arm64'], [
      {
        url: 'https://nodejs.org/dist/v24.2.0/node-v24.2.0-linux-arm64.tar.gz',
        algorithm: 'sha256',
        checksum: sha(await archive('node-v24.2.0-linux-arm64', 'node', '24.2.0')),
      },
    ]);
    assert.ok(!JSON.stringify(lock).includes('127.0.0.1'), 'mirror URLs are never recorded');

    // A newer release does not move a locked entry: run, check and the image keep 24.2.0, and nothing writes the lock.
    const text = await fs.readFile(path.join(dir, 'portler.lock'), 'utf8');
    await withNewRelease(async () => {
      const run = await portler(dir, ['run', 't']);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, 'node 24.2.0\n');
      const kept = await portler(dir, ['lock']);
      assert.equal(kept.status, 0, kept.stderr);
      assert.match(kept.stdout, /^ {2}node@24 +24\.2\.0 +kept$/m);
      assert.equal(await fs.readFile(path.join(dir, 'portler.lock'), 'utf8'), text);

      const check = await portler(dir, ['check', '--json']);
      assert.equal((JSON.parse(check.stdout) as { runtimes: Array<{ entry: string; version: string }> }).runtimes.find((entry) => entry.entry === 'node@24')!.version, '24.2.0');
    });
    // The release list the runs above kept is from before 24.3.0: an upgrade reads it again.
    await withNewRelease(async () => {
      const upgraded = await portler(dir, ['lock', '--upgrade']);
      assert.equal(upgraded.status, 0, upgraded.stderr);
      assert.match(upgraded.stdout, /^ {2}node@24 +24\.3\.0 \(was 24\.2\.0\) /m);
      assert.equal((await readLockFile(dir)).runtimes['node@24']!.version, '24.3.0');
    });
    const go = await portler(dir, ['run', 'g']);
    assert.equal(go.status, 0, go.stderr);
    assert.equal(go.stdout, 'go 1.27.1\n');

    const covered = await portler(dir, ['lock', '--check']);
    assert.equal(covered.status, 0, covered.stderr);
    assert.match(covered.stdout, /portler\.lock covers every runtime entry of portler\.yml \(2\)/);
  });

  it('lock --check fails, without telling to lock again, when an entry has no download for this machine', async () => {
    const dir = await project(YAML);
    assert.equal((await portler(dir, ['lock'])).status, 0);
    const lock = await readLockFile(dir);
    delete lock.runtimes['node@24']!.downloads![targetName(hostTarget())];
    await fs.writeFile(path.join(dir, 'portler.lock'), JSON.stringify(lock));
    const check = await portler(dir, ['lock', '--check']);
    assert.equal(check.status, 1, check.stdout);
    assert.equal(check.stderr, `[portler] node@24: node 24.2.0 has no download for this machine (${targetName(hostTarget())}) in portler.lock; pick a version that has one\n`);
  });

  it('refuses an entry the lock lacks, a download other than the locked one, and an install that differs, and writes nothing', async () => {
    const dir = await project(YAML);
    assert.equal((await portler(dir, ['lock'])).status, 0);
    const good = await fs.readFile(path.join(dir, 'portler.lock'), 'utf8');
    const edit = async (change: (lock: Awaited<ReturnType<typeof readLockFile>>) => void) => {
      const lock = JSON.parse(good) as Awaited<ReturnType<typeof readLockFile>>;
      change(lock);
      await fs.writeFile(path.join(dir, 'portler.lock'), JSON.stringify(lock));
    };

    await edit((lock) => {
      for (const list of Object.values(lock.runtimes['node@24']!.downloads!)) list[0]!.checksum = 'f'.repeat(64);
    });
    const before = upstream.requests.length;
    const changed = await portler(dir, ['run', 't']);
    assert.equal(changed.status, 1);
    assert.match(
      changed.stderr,
      new RegExp(`node@24: the node 24\\.2\\.0 download for ${HOST} is not the one portler\\.lock names \\(a different URL or checksum\\)\\. If portler\\.lock was edited by hand or in a merge, restore it from git, or remove its "node@24" entry and run "portler lock", which locks the newest node@24 release\\.`),
    );
    assert.ok(!upstream.requests.slice(before).some((request) => request.endsWith('.tar.gz')), 'nothing is downloaded');
    await assert.rejects(fs.access(path.join(dir, '.global', 'runtimes', 'node', `24.2.0-${HOST}`)));

    await fs.writeFile(path.join(dir, 'portler.lock'), good);
    assert.equal((await portler(dir, ['run', 't'])).status, 0);
    await edit((lock) => {
      lock.runtimes['node@24']!.downloads![HOST]![0]!.checksum = 'f'.repeat(64);
    });
    const installed = await portler(dir, ['run', 't']);
    assert.equal(installed.status, 1);
    assert.match(
      installed.stderr,
      new RegExp(`node@24: portler\\.lock names another download for node 24\\.2\\.0 on ${HOST} than the one installed in \\S+\\. Run "portler lock" to see which one the release has: it writes the entry again when portler\\.lock is wrong \\(a hand edit or a merge\\), and says to remove that folder when the install is\\.`),
    );
    const marker = path.join(dir, '.global', 'runtimes', 'node', `24.2.0-${HOST}`, '.portler-runtime.json');
    await fs.access(marker);
    const checked = await portler(dir, ['lock', '--check']);
    assert.equal(checked.status, 1, checked.stdout);
    assert.match(checked.stderr, new RegExp(`node@24: portler\\.lock names another download for ${HOST} than the one installed in \\S+\n.*run "portler lock" to update portler\\.lock`));
    // A newer 24 release does not move the entry: it is written again for the version it had.
    await withNewRelease(async () => {
      const relocked = await portler(dir, ['lock']);
      assert.equal(relocked.status, 0, relocked.stderr);
      assert.match(relocked.stdout, /^ {2}node@24 +24\.2\.0 +linux-x64.*\n {4}written again: portler\.lock named another download than the release has$/m);
    });
    assert.equal(await fs.readFile(path.join(dir, 'portler.lock'), 'utf8'), good, 'the entry is as the release has it again');
    assert.equal((await portler(dir, ['run', 't'])).status, 0);

    // The install is the odd one out (a release published again upstream): the lock stays, and lock names the folder.
    const markerText = await fs.readFile(marker, 'utf8');
    const changedMarker = JSON.parse(markerText) as { artifacts: Array<{ checksum: string }> };
    changedMarker.artifacts[0]!.checksum = 'e'.repeat(64);
    await fs.writeFile(marker, JSON.stringify(changedMarker));
    const stale = await portler(dir, ['lock']);
    assert.equal(stale.status, 0, stale.stderr);
    assert.match(stale.stdout, /^ {2}node@24 +24\.2\.0 +kept\n {4}the release has the download portler\.lock names; the copy installed in \S+ is another one\. Remove that folder to install the locked one/m);
    assert.equal(await fs.readFile(path.join(dir, 'portler.lock'), 'utf8'), good);
    // A damaged marker counts as one without a list, not as a crash.
    await fs.writeFile(marker, JSON.stringify({ ...changedMarker, artifacts: [{ url: 'https://nodejs.org/dist/x' }] }));
    assert.equal((await portler(dir, ['lock', '--check'])).status, 0);
    await fs.writeFile(marker, markerText);
    // Portler 0.6 wrote markers without the list of downloads.
    await fs.writeFile(path.join(dir, 'portler.lock'), good);
    await fs.writeFile(marker, JSON.stringify({ tool: 'node', version: '24.2.0', target: HOST, lts: true, url: 'https://nodejs.org/dist/x', sha256: '0'.repeat(64) }));
    assert.match((await portler(dir, ['run', 't'])).stderr, /node 24\.2\.0 installed in \S+ is not the download portler\.lock names/);

    await edit((lock) => {
      delete lock.runtimes['node@24']!.downloads![HOST];
    });
    assert.match((await portler(dir, ['run', 't'])).stderr, new RegExp(`node@24: node 24\\.2\\.0 in portler\\.lock has no download for ${HOST}`));

    await edit((lock) => {
      delete lock.runtimes['node@24'];
      lock.runtimes['node@22'] = lock.runtimes['go@1.27']!;
    });
    const missing = await portler(dir, ['run', 't']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /error: top-level runtime: node@24 is not in portler\.lock; run "portler lock" to add it/);
    const check = await portler(dir, ['lock', '--check']);
    assert.equal(check.status, 1);
    assert.match(check.stderr, /node@24: in portler\.yml, not in portler\.lock\n.*node@22: in portler\.lock, not in portler\.yml\n.*run "portler lock" to update portler\.lock/);
    const lockText = await fs.readFile(path.join(dir, 'portler.lock'), 'utf8');

    await edit((lock) => {
      lock.runtimes['node@24']!.version = '../24.2.0';
    });
    assert.match((await portler(dir, ['run', 't'])).stderr, /portler\.lock: runtimes\["node@24"\]\.version is not a version\. Fix the file, or remove it and run "portler lock"/);
    await edit((lock) => {
      lock.runtimes['node@24']!.downloads = {};
    });
    assert.match((await portler(dir, ['run', 't'])).stderr, /runtimes\["node@24"\]\.downloads names no machine/);
    await edit((lock) => {
      lock.portlerLock = 2;
    });
    assert.match((await portler(dir, ['run', 't'])).stderr, /portler\.lock was written by a newer Portler; update Portler\n/);
    for (const args of [['lock'], ['lock', '--upgrade']]) {
      const broken = await portler(dir, args);
      assert.equal(broken.status, 1, 'a file Portler cannot read as its lock is never overwritten');
      assert.match(broken.stderr, /written by a newer Portler/);
    }
    assert.notEqual(await fs.readFile(path.join(dir, 'portler.lock'), 'utf8'), lockText);

    // A lock that names a release the entry does not ask for, with that release's real downloads.
    await fs.writeFile(path.join(dir, 'portler.lock'), good);
    const older = JSON.parse(good) as Awaited<ReturnType<typeof readLockFile>>;
    const node22 = await project(['runtime: node@22', 'services:', '  x:', '    command: x']);
    assert.equal((await portler(node22, ['lock'])).status, 0);
    older.runtimes['node@24'] = (await readLockFile(node22)).runtimes['node@22']!;
    await fs.writeFile(path.join(dir, 'portler.lock'), JSON.stringify(older));
    const downgraded = await portler(dir, ['run', 't']);
    assert.equal(downgraded.status, 1);
    assert.match(downgraded.stderr, /node@24: portler\.lock does not fit it, as 22\.5\.0 is not a node 24 release; run "portler lock" to resolve it again/);
    const mismatch = await portler(dir, ['lock', '--check']);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /node@24: portler\.lock does not fit it, as 22\.5\.0 is not a node 24 release/);
    const fixed = await portler(dir, ['lock']);
    assert.equal(fixed.status, 0, fixed.stderr);
    assert.match(fixed.stdout, /^ {2}node@24 +24\.2\.0 \(was 22\.5\.0\) /m);

    // node@lts locked to a release that is no LTS one: refused before and after it is installed.
    const lts = await project(['runtime: node@lts', 'tasks:', '  t: node', '  n:', '    run: node', '    service: x', 'services:', '  x:', '    runtime: node@25', '    command: x']);
    assert.equal((await portler(lts, ['lock'])).status, 0);
    const ltsLock = await readLockFile(lts);
    ltsLock.runtimes['node@lts'] = ltsLock.runtimes['node@25']!;
    await fs.writeFile(path.join(lts, 'portler.lock'), JSON.stringify(ltsLock));
    assert.match((await portler(lts, ['run', 't'])).stderr, /node@lts: portler\.lock does not fit it, as node 25\.1\.0 is not a lts release/);
    assert.equal((await portler(lts, ['run', 'n'])).status, 0, 'node@25 installs 25.1.0');
    assert.match((await portler(lts, ['run', 't'])).stderr, /node 25\.1\.0 is not a lts release/);

    await fs.rm(path.join(dir, 'portler.lock'));
    const none = await portler(dir, ['lock', '--check']);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /portler\.lock does not exist; run "portler lock" to write it/);
    assert.equal((await portler(dir, ['lock', '--check', '--upgrade'])).status, 2);
    assert.equal((await portler(dir, ['lock', 'api'])).status, 2);
  });

  it('names the lock after the config without taking another program\'s, refuses mirror URLs, and checks the locked version without a download for this machine', async () => {
    const dir = await project([], { 'yarn.yml': ['runtime: node@24', 'services:', '  x:', '    command: x', ''].join('\n'), 'yarn.lock': 'yarn lock\n' });
    const locked = await portler(dir, ['lock', '--file', 'yarn.yml']);
    assert.equal(locked.status, 0, locked.stderr);
    assert.match(locked.stdout, /wrote yarn\.portler\.lock/);
    assert.equal(await fs.readFile(path.join(dir, 'yarn.lock'), 'utf8'), 'yarn lock\n');
    assert.equal((await portler(dir, ['lock', '--check', '--file', 'yarn.yml'])).status, 0);
    // The hints name the --file the lock is for: plain "portler lock" would update another lock, or find no portler.yml.
    await fs.writeFile(path.join(dir, 'yarn.yml'), ['runtime: node@22', 'services:', '  x:', '    command: x', ''].join('\n'));
    const stale = await portler(dir, ['lock', '--check', '--file', 'yarn.yml']);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /run "portler lock --file yarn\.yml" to update yarn\.portler\.lock/);
    const notLocked = await portler(dir, ['exec', '--file', 'yarn.yml', '--', 'node']);
    assert.match(notLocked.stderr, /node@22 is not in yarn\.portler\.lock; run "portler lock --file yarn\.yml" to add it/);
    await fs.writeFile(path.join(dir, 'yarn.yml'), ['runtime: node@24', 'services:', '  x:', '    command: x', ''].join('\n'));

    // A rule that sends some other host to nodejs.org makes nodejs.org a mirror here.
    const mirrored = await portler(await project(YAML), ['lock'], { env: { PORTLER_URL_REPLACEMENTS: JSON.stringify({ 'https://elsewhere.example/': 'https://nodejs.org/' }) } });
    assert.equal(mirrored.status, 1);
    assert.match(mirrored.stderr, /node@24: the release names a download on the mirror nodejs\.org, not upstream; a lock holds only upstream URLs/);

    const lock = JSON.parse(await fs.readFile(path.join(dir, 'yarn.portler.lock'), 'utf8')) as Awaited<ReturnType<typeof readLockFile>>;
    delete lock.runtimes['node@24']!.downloads![HOST];
    // An older version than node@24 picks without the lock, so the check shows it read the lock.
    lock.runtimes['node@24']!.version = '24.1.0';
    await fs.writeFile(path.join(dir, 'yarn.portler.lock'), JSON.stringify(lock));
    // check only needs the version, so a lock made for other machines is fine.
    const check = await portler(dir, ['check', '--file', 'yarn.yml']);
    assert.notEqual(check.status, 3, check.stdout + check.stderr);
    assert.match(check.stdout, /^ {2}node@24 {2}24\.1\.0$/m);
  });

  it('builds the image from the locked downloads, and refuses one that differs', async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@24', '    command: node x', '    port: 4000']);
    assert.equal((await portler(dir, ['lock'])).status, 0);
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const saved = { ...process.env };
    Object.assign(process.env, upstream.env, { PORTLER_GLOBAL_DIR: path.join(dir, '.global') });
    try {
      await withNewRelease(() => writeGeneratedDockerfiles(config, ['api']));
      const dockerfile = await written(dir, 'api');
      assert.match(dockerfile, /node-v24\.2\.0-linux-x64\.tar\.gz/);
      assert.doesNotMatch(dockerfile, /24\.3\.0/);

      const lock = await readLockFile(dir);
      lock.runtimes['node@24']!.downloads!['linux-arm64']![0]!.checksum = 'f'.repeat(64);
      await fs.writeFile(path.join(dir, 'portler.lock'), JSON.stringify(lock));
      await assert.rejects(writeGeneratedDockerfiles(config, ['api']), /node 24\.2\.0 download for linux-arm64 is not the one portler\.lock names/);
    } finally {
      for (const key of [...Object.keys(upstream.env), 'PORTLER_GLOBAL_DIR']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});
