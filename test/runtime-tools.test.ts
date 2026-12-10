/**
 * Each runtime tool's release list and downloads, served from fixtures here: one mirror rule sends every https URL to a
 * local server, so nothing reaches the internet.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { verifyMinisign } from '../src/runtime/minisign.ts';
import type { RuntimeTarget } from '../src/runtime/platform.ts';
import { installRelease, planVersion } from '../src/runtime/store.ts';
import { keptText, keptUsable, parseSums } from '../src/runtime/tool.ts';
import { printable } from '../src/util/terminal.ts';
import { fnv1aBase36 } from '../src/util/hash.ts';
import { NoDownloadError, RUNTIME_TOOLS, type Release, type RuntimeTool } from '../src/runtime/tools.ts';
import { JAVA_VERSIONS } from '../src/runtime/tools/java.ts';
import { parseRustManifest } from '../src/runtime/tools/rust.ts';
import { checkSignedName } from '../src/runtime/tools/zig.ts';
import { provenanceDigests } from '../src/runtime/tools/ruby.ts';
import { resetNetworkSettings } from '../src/net/settings.ts';
import { rewriteUrl } from '../src/net/mirrors.ts';
import { resolveImageRuntimes } from '../src/runtime/dockerfile.ts';

const LINUX_X64: RuntimeTarget = { os: 'linux', arch: 'x64', libc: 'glibc' };
const LINUX_ARM64: RuntimeTarget = { os: 'linux', arch: 'arm64', libc: 'glibc' };
const MUSL_X64: RuntimeTarget = { os: 'linux', arch: 'x64', libc: 'musl' };
const MAC_ARM64: RuntimeTarget = { os: 'darwin', arch: 'arm64' };
const MAC_X64: RuntimeTarget = { os: 'darwin', arch: 'x64' };

const files = new Map<string, string | Buffer>();
const requests: string[] = [];
let server: http.Server;
let globalDir: string;
let previousGlobalDir: string | undefined;
let previousRules: string | undefined;

before(async () => {
  server = http.createServer((request, response) => {
    requests.push(request.url!);
    const body = files.get(request.url!);
    response.writeHead(body === undefined ? 404 : 200).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Every download goes to this server, by a mirror rule.
  previousRules = process.env.PORTLER_URL_REPLACEMENTS;
  process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ 'regex:^https://(.*)$': `${base}/$1` });
  globalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-tools-'));
  previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
  process.env.PORTLER_GLOBAL_DIR = globalDir;
});

after(async () => {
  resetNetworkSettings();
  if (previousRules === undefined) delete process.env.PORTLER_URL_REPLACEMENTS;
  else process.env.PORTLER_URL_REPLACEMENTS = previousRules;
  if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(globalDir, { recursive: true, force: true });
});

/** Serves `body` where `url` (an https URL) leads through the mirror rule. */
function serve(url: string, body: string | Buffer): void {
  files.set(`/${url.replace(/^https:\/\//, '')}`, body);
}

const tool = (name: string): RuntimeTool => RUNTIME_TOOLS[name]!;
const sum = (char: string, length = 64) => char.repeat(length);

function release(name: string, text: string, version: string): Release {
  const found = tool(name).parseIndex(text).find((candidate) => candidate.version === version);
  assert.ok(found, `${name} ${version} is in the list`);
  return found;
}

describe('runtime tools: Bun, Deno, Zig, .NET', () => {
  it('Bun: the baseline build on x64, musl builds, the sums of the release, bunx', async () => {
    const list = '0.0.0-9\n1.1.30\n1.2.20\n';
    assert.deepEqual(tool('bun').parseIndex(list).map((entry) => entry.version), ['1.1.30', '1.2.20']);
    serve(
      'https://github.com/oven-sh/bun/releases/download/bun-v1.2.20/SHASUMS256.txt',
      [`${sum('a')}  bun-linux-x64-baseline.zip`, `${sum('b')}  bun-linux-aarch64-musl.zip`, `${sum('c')}  bun-darwin-aarch64.zip`].join('\n'),
    );
    const bun = release('bun', list, '1.2.20');
    assert.deepEqual(await bun.artifacts(LINUX_X64), [
      {
        url: 'https://github.com/oven-sh/bun/releases/download/bun-v1.2.20/bun-linux-x64-baseline.zip',
        checksum: { algorithm: 'sha256', hex: sum('a') },
        format: 'zip',
        root: 'bun-linux-x64-baseline',
      },
    ]);
    assert.equal((await bun.artifacts({ os: 'linux', arch: 'arm64', libc: 'musl' }))[0]!.root, 'bun-linux-aarch64-musl');
    assert.equal((await bun.artifacts(MAC_ARM64))[0]!.checksum.hex, sum('c'));
    // No sum for this machine: no download, after reading the list once more.
    await assert.rejects(bun.artifacts(MUSL_X64), NoDownloadError);
    assert.deepEqual(tool('bun').links, { bunx: 'bun' });
  });

  it('Deno: its .sha256sum, no musl, nothing before 2.0.1', async () => {
    const list = '1.46.3\n2.1.0\n';
    serve(
      'https://github.com/denoland/deno/releases/download/v2.1.0/deno-aarch64-apple-darwin.zip.sha256sum',
      `${sum('d')}  deno-aarch64-apple-darwin.zip\n`,
    );
    const deno = release('deno', list, '2.1.0');
    const [artifact] = await deno.artifacts(MAC_ARM64);
    assert.equal(artifact!.url, 'https://github.com/denoland/deno/releases/download/v2.1.0/deno-aarch64-apple-darwin.zip');
    assert.equal(artifact!.checksum.hex, sum('d'));
    assert.equal(deno.has(MUSL_X64), false);
    // Left out of the list, so `check` cannot pick a version `up` would refuse.
    assert.deepEqual(tool('deno').parseIndex(list).map((entry) => entry.version), ['2.1.0']);
  });

  it('Zig: the files of index.json, without master, each checked by its minisign signature too', async () => {
    const index = JSON.stringify({
      master: { version: '0.16.0-dev.1+abc', 'x86_64-linux': { tarball: 'https://ziglang.org/builds/zig-x86_64-linux-0.16.0-dev.1.tar.xz', shasum: sum('0') } },
      '0.14.1': {
        'x86_64-linux': { tarball: 'https://ziglang.org/download/0.14.1/zig-x86_64-linux-0.14.1.tar.xz', shasum: sum('e') },
        'aarch64-macos': { tarball: 'https://ziglang.org/download/0.14.1/zig-aarch64-macos-0.14.1.tar.xz', shasum: 'not-hex' },
      },
    });
    assert.deepEqual(tool('zig').parseIndex(index).map((entry) => entry.version), ['0.14.1']);
    const zig = release('zig', index, '0.14.1');
    assert.equal(zig.has(MUSL_X64), true, 'the Linux builds are static');
    assert.equal(zig.has(MAC_ARM64), false, 'a bad checksum is no download');
    const [artifact] = await zig.artifacts(MUSL_X64);
    assert.deepEqual({ ...artifact, verify: typeof artifact!.verify }, {
      url: 'https://ziglang.org/download/0.14.1/zig-x86_64-linux-0.14.1.tar.xz',
      checksum: { algorithm: 'sha256', hex: sum('e') },
      format: 'tar.xz',
      root: '*',
      verify: 'function',
    });
    // The signed comment names the file: a signature of another release or machine is refused.
    checkSignedName('timestamp:1748009016\tfile:zig-x86_64-linux-0.14.1.tar.xz\thashed', '0.14.1', MUSL_X64);
    checkSignedName('timestamp:1691117906\tfile:zig-linux-x86_64-0.11.0.tar.xz\thashed', '0.11.0', LINUX_X64);
    assert.throws(() => checkSignedName('timestamp:1691117906\tfile:zig-linux-x86_64-0.11.0.tar.xz\thashed', '0.14.1', LINUX_X64), /is for zig-linux-x86_64-0\.11\.0\.tar\.xz, not Zig 0\.14\.1/);
    assert.throws(() => checkSignedName('timestamp:1\tfile:zig-aarch64-linux-0.14.1.tar.xz', '0.14.1', LINUX_X64), /not Zig 0\.14\.1 for x86_64-linux/);
    assert.throws(() => checkSignedName('timestamp:1', '0.14.1', LINUX_X64), /an unnamed file/);
  });

  it('.NET: the SDK file of the channel notes, by SHA-512, read once more for an SDK newer than the kept notes', async () => {
    const notes = (sdks: string[]) =>
      JSON.stringify({
        releases: sdks.map((version) => ({
          sdk: {
            version,
            files: [
              { rid: 'linux-x64', url: `https://builds.dotnet.microsoft.com/dotnet/Sdk/${version}/dotnet-sdk-${version}-linux-x64.tar.gz`, hash: sum('A', 128) },
              { rid: 'linux-musl-arm64', url: `https://builds.dotnet.microsoft.com/dotnet/Sdk/${version}/dotnet-sdk-${version}-linux-musl-arm64.tar.gz`, hash: sum('b', 128) },
              { rid: 'linux-x64', url: `https://builds.dotnet.microsoft.com/dotnet/Sdk/${version}/dotnet-sdk-${version}-linux-x64.zip`, hash: sum('c', 128) },
            ],
          },
        })),
      });
    const url = 'https://builds.dotnet.microsoft.com/dotnet/release-metadata/10.0/releases.json';
    serve(url, notes(['10.0.100']));
    const list = '10.0.100\n10.0.101\n10.0.100-rc.2.25502.107\n';
    assert.equal(tool('dotnet').parseIndex(list).length, 3);
    const [artifact] = await release('dotnet', list, '10.0.100').artifacts(LINUX_X64);
    assert.deepEqual(artifact, {
      url: 'https://builds.dotnet.microsoft.com/dotnet/Sdk/10.0.100/dotnet-sdk-10.0.100-linux-x64.tar.gz',
      checksum: { algorithm: 'sha512', hex: sum('a', 128) },
      format: 'tar.gz',
      root: '',
    });
    await assert.rejects(release('dotnet', list, '10.0.100').artifacts(MAC_ARM64), NoDownloadError);
    serve(url, notes(['10.0.101', '10.0.100']));
    assert.equal((await release('dotnet', list, '10.0.101').artifacts({ os: 'linux', arch: 'arm64', libc: 'musl' }))[0]!.checksum.hex, sum('b', 128));
    assert.deepEqual(tool('dotnet').endOfLife!('10.0.101'), { product: 'dotnet', cycle: '10' });
    assert.deepEqual(tool('dotnet').endOfLife!('3.1.426'), { product: 'dotnet', cycle: '3.1' });
  });
});

describe('runtime tools: Python, Java, Rust', () => {
  it('Python: a list per machine, the newest build of a version, its stripped file, the build\'s SHA256SUMS', async () => {
    const list = [
      'cpython-3.13.5+20250610-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz',
      'cpython-3.13.5+20250612-x86_64-unknown-linux-gnu-install_only.tar.gz',
      'cpython-3.13.5+20250612-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz',
      'cpython-3.13.5+20250612-x86_64-unknown-linux-gnu-freethreaded-install_only.tar.gz',
      'cpython-3.13.5+20250612-x86_64_v3-unknown-linux-gnu-install_only.tar.gz',
      'cpython-3.14.0b1+20250612-x86_64-unknown-linux-gnu-install_only.tar.gz',
      'cpython-3.7.7-x86_64-unknown-linux-gnu-debug-20200418T2259.tar.zst',
    ].join('\n');
    assert.equal(tool('python').indexUrl(MUSL_X64), 'https://mise-versions.jdx.dev/tools/python-precompiled-x86_64-unknown-linux-musl.gz');
    assert.deepEqual(tool('python').parseIndex(list).map((entry) => entry.version), ['3.13.5', '3.14.0b1']);
    const file = 'cpython-3.13.5+20250612-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz';
    serve('https://github.com/astral-sh/python-build-standalone/releases/download/20250612/SHA256SUMS', `${sum('f')}  ${file}\n`);
    const python = release('python', list, '3.13.5');
    assert.deepEqual(await python.artifacts(LINUX_X64), [
      { url: `https://github.com/astral-sh/python-build-standalone/releases/download/20250612/${file}`, checksum: { algorithm: 'sha256', hex: sum('f') }, format: 'tar.gz', root: 'python' },
    ]);
    assert.equal(python.has(LINUX_ARM64), false);
  });

  it('Java: a vendor and version, Temurin without one, Java 8\'s 8u names, and builds compared by number', () => {
    const { matches, compare, isExact } = JAVA_VERSIONS;
    assert.equal(matches('temurin-21.0.9+10.0.LTS', '21'), true);
    assert.equal(matches('temurin-21.0.9+10.0.LTS', '21.0.9'), true);
    assert.equal(matches('temurin-21.0.9+10.0.LTS', 'temurin-21.0.9+10.0.LTS'), true);
    assert.equal(matches('temurin-21.0.9+10.0.LTS', '2'), false);
    assert.equal(matches('corretto-21.0.9.10.1', '21'), false, 'no vendor means Temurin');
    assert.equal(matches('corretto-21.0.9.10.1', 'corretto-21'), true);
    // Three numbers are a prefix for Java, unlike Erlang: vendors add their own.
    assert.equal(matches('corretto-21.0.9.10.1', 'corretto-21.0.9'), true);
    assert.equal(matches('dragonwell-21.0.9.0.10+10', 'dragonwell-21.0.9'), true);
    assert.equal(matches('temurin-11.0.9.1+1', '11.0.9'), true);
    assert.equal(matches('temurin-11.0.19+7', '11.0.1'), false);
    assert.equal(matches('graalvm-community-21.0.2', 'graalvm-community-21'), true);
    assert.equal(matches('temurin-8.0.442+6', '8u442'), true);
    assert.equal(matches('semeru-11.0.15+10_openj9-0.32.0', 'semeru-11.0'), true);
    // Liberica and Red Hat write Java 8 as 8u: matched and ordered as 8.0.<update>.
    assert.equal(matches('liberica-8u514+5', 'liberica-8u514+5'), true);
    assert.equal(matches('liberica-8u514+5', 'liberica-8u514'), true);
    assert.equal(matches('liberica-8u514+5', 'liberica-8.0.514'), true);
    assert.ok(compare('liberica-8u514+5', 'liberica-8u512+11') > 0, 'the update first, then the build');
    assert.ok(compare('redhat-8u452-b09_1', 'redhat-8u442-b06') > 0);
    assert.ok(compare('jetbrains-11.0.11-b1504.12', 'jetbrains-11.0.11-b1504.8') > 0, 'build numbers, not text');
    assert.ok(compare('temurin-21.0.10+7', 'temurin-21.0.9+10') > 0);
    assert.ok(compare('temurin-21.0.9+10.1', 'temurin-21.0.9+10') > 0, 'a rebuild is newer');
    assert.equal(isExact('21.0.9'), false, 'a vendor may rebuild one version');
    assert.equal(isExact('temurin-21.0.9+10'), true);
    assert.equal(tool('java').validSelector('corretto-17'), true);
    assert.equal(tool('java').validSelector('temurin-../../x'), false);
  });

  it('Java: plain JDKs from the list for this machine, musl ones for musl, tar.gz and the strongest checksum first', async () => {
    const entry = (extra: Record<string, unknown>) => ({
      vendor: 'temurin',
      version: '21.0.9+10.0.LTS',
      image_type: 'jdk',
      features: [],
      file_type: 'tar.gz',
      url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.9%2B10/jdk.tar.gz',
      checksum: `sha256:${sum('1')}`,
      ...extra,
    });
    const list = JSON.stringify([
      entry({ file_type: 'zip', checksum: `sha256:${sum('2')}` }),
      entry({}),
      entry({ checksum: `sha512:${sum('3', 128)}` }),
      entry({ features: ['musl'], checksum: `sha1:${sum('4', 40)}`, url: 'https://example.test/musl.tar.gz' }),
      entry({ features: ['javafx'], url: 'https://example.test/fx.tar.gz' }),
      entry({ image_type: 'jre', url: 'https://example.test/jre.tar.gz' }),
      entry({ vendor: 'zulu', version: '21.54.201.0', checksum: `md5:${sum('5', 32)}` }),
      entry({ vendor: 'oracle', version: '21.0.0', checksum: null }),
      entry({ vendor: 'bad', version: '21; rm -rf /' }),
    ]);
    assert.equal(tool('java').indexUrl(MAC_ARM64), 'https://mise-java.jdx.dev/jvm/ga/macosx/aarch64.json');
    const releases = tool('java').parseIndex(list);
    assert.deepEqual(releases.map((candidate) => candidate.version), ['temurin-21.0.9+10.0.LTS'], 'md5, no checksum and odd names are left out');
    assert.deepEqual(await releases[0]!.artifacts(LINUX_X64), [
      { url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.9%2B10/jdk.tar.gz', checksum: { algorithm: 'sha256', hex: sum('1') }, format: 'tar.gz', root: '*' },
    ]);
    assert.deepEqual((await releases[0]!.artifacts(MUSL_X64))[0]!.checksum, { algorithm: 'sha1', hex: sum('4', 40) });
    assert.deepEqual(tool('java').endOfLife!('corretto-17.0.13.11.1'), { product: 'amazon-corretto', cycle: '17' });
    assert.equal(tool('java').endOfLife!('kona-17.0.13'), undefined, 'a vendor endoflife.date does not list');
    assert.deepEqual(tool('java').endOfLife!('liberica-8u514+5'), { product: 'bellsoft-liberica', cycle: '8' });

    // tar.xz (Red Hat's only kind); of two files under one version, the one the list got last (Microsoft's `-1`).
    const later = JSON.stringify([
      entry({ vendor: 'redhat', version: '21.0.9.0.10', file_type: 'tar.xz', url: 'https://example.test/redhat.tar.xz' }),
      entry({ vendor: 'microsoft', version: '21.0.13.1', url: 'https://example.test/ms-1.tar.gz', created_at: '2026-11-28T00:21:55' }),
      entry({ vendor: 'microsoft', version: '21.0.13.1', url: 'https://example.test/ms.tar.gz', created_at: '2026-11-19T02:58:39' }),
    ]);
    const [redhat, microsoft] = tool('java').parseIndex(later);
    assert.deepEqual((await redhat!.artifacts(LINUX_X64))[0]!.format, 'tar.xz');
    assert.equal((await microsoft!.artifacts(LINUX_X64))[0]!.url, 'https://example.test/ms-1.tar.gz');
    const variants = JSON.stringify([
      entry({ vendor: 'jetbrains', version: '11.0.16-b2043.64', url: 'https://example.test/jbrsdk_dcevm-11_0_16-linux-x64-b2043.64.tar.gz', created_at: '2026-02-01' }),
      entry({ vendor: 'jetbrains', version: '11.0.16-b2043.64', url: 'https://example.test/jbrsdk_nomod-11_0_16-linux-x64-b2043.64.tar.gz', created_at: '2026-01-01' }),
    ]);
    assert.match((await tool('java').parseIndex(variants)[0]!.artifacts(LINUX_X64))[0]!.url, /jbrsdk_nomod/, 'the plain JDK, not the DCEVM build');
  });

  it('Rust: the components of the manifest, into one folder, without what each archive repeats', async () => {
    const table = (pkg: string, target: string, available = true) =>
      [
        `[pkg.${pkg}.target.${target}]`,
        `available = ${available}`,
        `url = "https://static.rust-lang.org/dist/2024-11-28/${pkg}-1.83.0-${target}.tar.gz"`,
        `hash = "${sum('1')}"`,
        ...(available ? [`xz_url = "https://static.rust-lang.org/dist/2024-11-28/${pkg}-1.83.0-${target}.tar.xz"`, `xz_hash = "${sum('2')}"`] : []),
        '',
      ].join('\n');
    const manifest = [
      'manifest-version = "2"',
      '[pkg.rustc]',
      'version = "1.83.0"',
      table('rustc', 'x86_64-unknown-linux-gnu'),
      table('cargo', 'x86_64-unknown-linux-gnu'),
      table('rust-std', 'x86_64-unknown-linux-gnu'),
      table('rustfmt-preview', 'x86_64-unknown-linux-gnu'),
      table('clippy-preview', 'x86_64-unknown-linux-gnu', false),
      table('rustc', 'aarch64-apple-darwin'),
      '[renames.clippy]',
      'to = "clippy-preview"',
    ].join('\n');
    assert.equal(parseRustManifest(manifest).get('cargo/x86_64-unknown-linux-gnu')?.get('xz_hash'), sum('2'));
    serve('https://static.rust-lang.org/dist/channel-rust-1.83.0.toml', manifest);
    const rust = release('rust', '1.83.0\nstable\n', '1.83.0');
    const artifacts = await rust.artifacts(LINUX_X64);
    assert.deepEqual(
      artifacts.map((artifact) => [artifact.format, artifact.root, artifact.checksum.hex === sum('2'), artifact.skip]),
      [
        ['tar.xz', 'rustc-1.83.0-x86_64-unknown-linux-gnu/rustc', true, ['manifest.in']],
        ['tar.xz', 'cargo-1.83.0-x86_64-unknown-linux-gnu/cargo', true, ['manifest.in']],
        ['tar.xz', 'rust-std-1.83.0-x86_64-unknown-linux-gnu/rust-std-x86_64-unknown-linux-gnu', true, ['manifest.in']],
        ['tar.xz', 'rustfmt-preview-1.83.0-x86_64-unknown-linux-gnu/rustfmt-preview', true, ['manifest.in']],
      ],
      'clippy is not there for this release and is left out',
    );
    await assert.rejects(rust.artifacts(MAC_ARM64), NoDownloadError, 'without cargo there is no Rust');
  });
});

describe('runtime tools: Ruby, Erlang, Elixir', () => {
  /** A ref list as a git server answers `info/refs?service=git-upload-pack`. */
  const refs = (tags: string[]) =>
    ['001e# service=git-upload-pack', ...tags.flatMap((tag) => [`0040${'1'.repeat(40)} refs/tags/${tag}`, `0043${'2'.repeat(40)} refs/tags/${tag}^{}`])].join('\n');
  /** A sigstore or in-toto bundle naming `subjects`. */
  const bundle = (subjects: Record<string, string>) =>
    JSON.stringify({
      dsseEnvelope: {
        payload: Buffer.from(JSON.stringify({ subject: Object.entries(subjects).map(([name, sha256]) => ({ name, digest: { sha256 } })) })).toString('base64'),
      },
    });

  it('Ruby: the newest build of each version from the tags, its file from the provenance, none for musl or Intel Macs', async () => {
    const list = refs(['3.4.4', '3.4.4-2', '3.4.4-1', '3.4.5', '4.0.0-preview2', 'maint']);
    assert.deepEqual(tool('ruby').parseIndex(list).map((entry) => entry.version), ['3.4.4', '3.4.5', '4.0.0-preview2']);
    serve('https://github.com/jdx/ruby/releases/download/3.4.4-2/ruby-3.4.4.intoto.jsonl', bundle({ 'ruby-3.4.4.arm64_linux.tar.gz': sum('7'), 'ruby-3.4.4.macos.tar.gz': sum('8') }));
    const ruby = release('ruby', list, '3.4.4');
    assert.deepEqual(await ruby.artifacts(LINUX_ARM64), [
      { url: 'https://github.com/jdx/ruby/releases/download/3.4.4-2/ruby-3.4.4.arm64_linux.tar.gz', checksum: { algorithm: 'sha256', hex: sum('7') }, format: 'tar.gz', root: '*' },
    ]);
    assert.equal((await ruby.artifacts(MAC_ARM64))[0]!.checksum.hex, sum('8'));
    assert.equal(ruby.has(MUSL_X64), false);
    assert.equal(ruby.has(MAC_X64), false);
    // One file with two checksums: neither is trusted.
    const twice = `${bundle({ 'ruby-3.4.5.macos.tar.gz': sum('1') })}\n${bundle({ 'ruby-3.4.5.macos.tar.gz': sum('2') })}`;
    assert.throws(() => provenanceDigests(twice), /ruby-3\.4\.5\.macos\.tar\.gz with two different checksums/);
  });

  it('Erlang: the Hex.pm builds with their sums on Linux, set up by their Install script; the erlef builds on macOS', async () => {
    const builds = [`OTP-27.0 ${'a'.repeat(40)} 2024-05-20T09:54:18Z`, `OTP-28.1 ${'b'.repeat(40)} 2025-09-17T00:00:00Z ${sum('9')}`, `maint-28 ${'c'.repeat(40)} 2025-09-18T00:00:00Z ${sum('0')}`].join('\n');
    assert.equal(tool('erlang').indexUrl(LINUX_ARM64), 'https://builds.hex.pm/builds/otp/arm64/ubuntu-22.04/builds.txt');
    assert.deepEqual(tool('erlang').parseIndex(builds).map((entry) => entry.version), ['28.1'], 'a build without a checksum and a branch are left out');
    assert.deepEqual(await release('erlang', builds, '28.1').artifacts(LINUX_ARM64), [
      { url: 'https://builds.hex.pm/builds/otp/arm64/ubuntu-22.04/OTP-28.1.tar.gz', checksum: { algorithm: 'sha256', hex: sum('9') }, format: 'tar.gz', root: 'OTP-28.1' },
    ]);
    assert.deepEqual(tool('erlang').setup!(LINUX_X64), ['Install', '-cross', '-minimal', '{dir}']);
    assert.equal(tool('erlang').setup!(MAC_ARM64), undefined);

    const tags = refs(['OTP-28.1', 'OTP-28.0-rc1', 'master-latest']);
    assert.equal(tool('erlang').indexUrl(MAC_X64), 'https://github.com/erlef/otp_builds.git/info/refs?service=git-upload-pack');
    serve('https://github.com/erlef/otp_builds/releases/download/OTP-28.1/otp-x86_64-apple-darwin.tar.gz.sigstore', bundle({ 'otp.tar.gz': sum('6') }));
    const mac = tool('erlang').parseIndex(tags);
    assert.deepEqual(mac.map((entry) => entry.version), ['28.1', '28.0-rc1']);
    assert.deepEqual(await mac[0]!.artifacts(MAC_X64), [
      { url: 'https://github.com/erlef/otp_builds/releases/download/OTP-28.1/otp-x86_64-apple-darwin.tar.gz', checksum: { algorithm: 'sha256', hex: sum('6') }, format: 'tar.gz', root: '' },
    ]);
  });

  it('Elixir: tagged builds only, for any OTP or one', async () => {
    const builds = [`v1.18.4 ${'a'.repeat(40)} d ${sum('1')}`, `v1.18.4-otp-27 ${'a'.repeat(40)} d ${sum('2')}`, `v1.18 ${'a'.repeat(40)} d ${sum('3')}`, `main ${'a'.repeat(40)} d ${sum('4')}`].join('\n');
    assert.deepEqual(tool('elixir').parseIndex(builds).map((entry) => entry.version), ['1.18.4', '1.18.4-otp-27']);
    assert.deepEqual(await release('elixir', builds, '1.18.4-otp-27').artifacts(MAC_ARM64), [
      { url: 'https://builds.hex.pm/builds/elixir/v1.18.4-otp-27.zip', checksum: { algorithm: 'sha256', hex: sum('2') }, format: 'zip', root: '' },
    ]);
  });
});

describe('runtime tools: minisign and setup commands', () => {
  /** A minisign key and a signer, as `minisign -G` and `minisign -S -H` make them. */
  function minisignKey(keyId = Buffer.from('0123456789abcdef', 'hex')) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
    const key = Buffer.concat([Buffer.from('Ed'), keyId, raw]).toString('base64');
    const signFile = (content: Buffer, trusted = 'timestamp:1\tfile:zig.tar.xz\thashed', prehash = true) => {
      const message = prehash ? createHash('blake2b512').update(content).digest() : content;
      const signature = sign(null, message, privateKey);
      const global = sign(null, Buffer.concat([signature, Buffer.from(trusted)]), privateKey);
      const head = Buffer.concat([Buffer.from(prehash ? 'ED' : 'Ed'), keyId, signature]).toString('base64');
      return `untrusted comment: signature from minisign secret key\n${head}\ntrusted comment: ${trusted}\n${global.toString('base64')}\n`;
    };
    return { key, signFile };
  }

  it('accepts a signed file and refuses a changed file, another key, or a changed trusted comment', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-minisign-'));
    try {
      const file = path.join(dir, 'zig.tar.xz');
      const content = Buffer.from('zig');
      await fs.writeFile(file, content);
      const { key, signFile } = minisignKey();
      await verifyMinisign(file, signFile(content), key, 'zig.tar.xz');
      await verifyMinisign(file, signFile(content, 'legacy', false), key, 'zig.tar.xz');
      await assert.rejects(verifyMinisign(file, signFile(Buffer.from('other')), key, 'zig.tar.xz'), /does not match the file/);
      const other = minisignKey(Buffer.from('fedcba9876543210', 'hex'));
      await assert.rejects(verifyMinisign(file, other.signFile(content), key, 'zig.tar.xz'), /another key/);
      const forged = signFile(content).replace('trusted comment: timestamp:1', 'trusted comment: timestamp:2');
      await assert.rejects(verifyMinisign(file, forged, key, 'zig.tar.xz'), /trusted comment .* was changed/);
      await assert.rejects(verifyMinisign(file, 'nothing', key, 'zig.tar.xz'), /not readable/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('runs a tool\'s setup command in the new install, naming the folder it ends up in', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-setup-'));
    try {
      await fs.mkdir(path.join(dir, 'top', 'bin'), { recursive: true });
      await fs.writeFile(path.join(dir, 'top', 'Install'), '#!/bin/sh\nprintf %s "$2" > "$PWD/bin/where"\nprintf "#!/bin/sh\\n" > "$PWD/bin/t" && chmod 755 "$PWD/bin/t"\n', { mode: 0o755 });
      execFileSync('tar', ['-cf', path.join(dir, 'a.tar'), '-C', dir, 'top']);
      const archive = gzipSync(await fs.readFile(path.join(dir, 'a.tar')));
      serve('https://example.test/setup-tool.tar.gz', archive);
      const fake: RuntimeTool = {
        name: 'setup-tool',
        source: () => 'https://example.test',
        indexUrl: () => 'https://example.test/index',
        validSelector: () => false,
        selectorHelp: '',
        parseIndex: () => [],
        marksSecurityReleases: false,
        bins: ['bin/t'],
        setup: () => ['Install', '-x', '{dir}'],
        env: () => ({ paths: [], env: {}, defaults: {} }),
      };
      const fakeRelease: Release = {
        version: '1.0.0',
        lts: false,
        security: false,
        has: () => true,
        artifacts: async () => [
          { url: 'https://example.test/setup-tool.tar.gz', checksum: { algorithm: 'sha256', hex: createHash('sha256').update(archive).digest('hex') }, format: 'tar.gz', root: 'top' },
        ],
      };
      const installed = await installRelease(fake, fakeRelease, LINUX_X64);
      assert.equal(await fs.readFile(path.join(installed, 'bin', 'where'), 'utf8'), installed);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('runtime tools: what comes from outside', () => {
  it('refuses a checksum list that names one file twice with two checksums, and reads any case', () => {
    assert.deepEqual([...parseSums(`${sum('A')}  a.zip\n${sum('a')} *a.zip\n`)], [['a.zip', sum('a')]]);
    assert.throws(() => parseSums(`${sum('0')}  a.zip\n${sum('1')}  a.zip\n`), /names "a\.zip" twice/);
  });

  it('writes terminal control characters out, and keeps line breaks and tabs', () => {
    assert.equal(printable('a\u001b[31mb\u009b\u202e\tc\nd\u0007'), 'a\\u{1b}[31mb\\u{9b}\\u{202e}\tc\nd\\u{7}');
  });

  it('installs with a global dir it cannot write a release list to, and installs with fixed modes whatever the umask', async (context) => {
    if (process.getuid?.() === 0) return context.skip('root writes anywhere');
    serve('https://mise-versions.jdx.dev/bun', '1.2.20\n');
    const readOnly = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-readonly-'));
    await fs.chmod(readOnly, 0o500);
    process.env.PORTLER_GLOBAL_DIR = readOnly;
    try {
      assert.equal((await planVersion('bun', '1.2', LINUX_X64)).version, '1.2.20', 'the list was read; keeping it failed quietly');
    } finally {
      process.env.PORTLER_GLOBAL_DIR = globalDir;
      await fs.chmod(readOnly, 0o700);
      await fs.rm(readOnly, { recursive: true, force: true });
    }

    const umask = process.umask(0);
    try {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-umask-'));
      await fs.mkdir(path.join(dir, 'top', 'bin'), { recursive: true });
      await fs.writeFile(path.join(dir, 'top', 'bin', 't'), '#!/bin/sh\n', { mode: 0o755 });
      execFileSync('tar', ['-cf', path.join(dir, 'a.tar'), '-C', dir, 'top']);
      const archive = gzipSync(await fs.readFile(path.join(dir, 'a.tar')));
      await fs.rm(dir, { recursive: true, force: true });
      serve('https://example.test/umask.tar.gz', archive);
      const fake: RuntimeTool = {
        name: 'umask-tool',
        source: () => 'https://example.test',
        indexUrl: () => 'https://example.test/index',
        validSelector: () => false,
        selectorHelp: '',
        parseIndex: () => [],
        marksSecurityReleases: false,
        bins: ['bin/t'],
        env: () => ({ paths: [], env: {}, defaults: {} }),
      };
      const installed = await installRelease(fake, {
        version: '1.0.0',
        lts: false,
        security: false,
        has: () => true,
        artifacts: async () => [
          { url: 'https://example.test/umask.tar.gz', checksum: { algorithm: 'sha256', hex: createHash('sha256').update(archive).digest('hex') }, format: 'tar.gz', root: 'top' },
        ],
      }, LINUX_X64);
      const mode = async (file: string) => (await fs.stat(file)).mode & 0o777;
      assert.equal(await mode(path.dirname(installed)), 0o700);
      assert.equal(await mode(installed), 0o755);
      assert.equal(await mode(path.join(installed, 'bin')), 0o755);
      assert.equal(await mode(path.join(installed, '.portler-runtime.json')), 0o644);
      assert.equal(await mode(path.join(globalDir, 'runtimes', '.staging')), 0o700);
      serve('https://example.test/sums.txt', 'sums');
      await keptText('umask-tool', 'https://example.test/sums.txt', undefined, true);
      const kept = (await fs.readdir(path.join(globalDir, 'runtimes', 'umask-tool'))).filter((name) => name.startsWith('kept-'));
      assert.equal(kept.length, 1);
      assert.equal(await mode(path.join(globalDir, 'runtimes', 'umask-tool', kept[0]!)), 0o644);
    } finally {
      process.umask(umask);
    }

    // Portler 0.6's copy of a Node checksum list is still read: no request for it.
    const url = 'https://example.test/v20.0.0/SHASUMS256.txt';
    await fs.mkdir(path.join(globalDir, 'runtimes', 'node'), { recursive: true });
    await fs.writeFile(path.join(globalDir, 'runtimes', 'node', `shasums-${fnv1aBase36(url)}.txt`), 'kept by 0.6');
    assert.equal(await keptText('node', url, undefined, false), 'kept by 0.6');

    // A kept copy that gives nothing (a mirror's error page, kept once) is read again, not trusted forever.
    const manifest = 'https://example.test/kept/channel.toml';
    await fs.writeFile(path.join(globalDir, 'runtimes', 'node', `kept-${fnv1aBase36(rewriteUrl(manifest))}.txt`), '<html>');
    serve(manifest, 'good');
    assert.equal(await keptUsable('node', manifest, undefined, (text) => (text === 'good' ? 1 : undefined)), 1);
    assert.equal(await keptUsable('node', manifest, undefined, (text) => JSON.parse(text === 'good' ? '2' : text) as number), 2);
    // Offline, a readable kept copy without the file means no such download, not a network error.
    files.delete(`/${manifest.replace(/^https:\/\//, '')}`);
    assert.equal(await keptUsable('node', manifest, undefined, () => undefined), undefined);
    await assert.rejects(keptUsable('node', manifest, undefined, () => { throw new Error('unreadable'); }), /answered 404/);
  });
});

describe('runtime tools: images', () => {
  it('reads a machine\'s kept release list once more when it predates the version this machine picked', async () => {
    const jdk = (version: string, arch: string) => ({
      vendor: 'temurin',
      version,
      image_type: 'jdk',
      features: [],
      file_type: 'tar.gz',
      url: `https://example.test/jdk-${version}-${arch}.tar.gz`,
      checksum: `sha256:${sum(arch === 'aarch64' ? 'b' : 'a')}`,
    });
    const both = (arch: string) => JSON.stringify([jdk('21.0.8+9', arch), jdk('21.0.9+10', arch)]);
    for (const os of ['linux', 'macosx']) for (const arch of ['x86_64', 'aarch64']) serve(`https://mise-java.jdx.dev/jvm/ga/${os}/${arch}.json`, both(arch));
    // The Linux arm64 list kept an hour ago, before 21.0.9 came out.
    const url = 'https://mise-java.jdx.dev/jvm/ga/linux/aarch64.json';
    await fs.mkdir(path.join(globalDir, 'runtimes', 'java'), { recursive: true });
    await fs.writeFile(path.join(globalDir, 'runtimes', 'java', `index-${fnv1aBase36(rewriteUrl(url))}.json`), JSON.stringify([jdk('21.0.8+9', 'aarch64')]));
    const java = (await resolveImageRuntimes(['java@21'])).get('java@21')!;
    assert.equal(java.version, 'temurin-21.0.9+10');
    assert.deepEqual(Object.keys(java.downloads).sort(), ['amd64', 'arm64']);
    assert.equal(java.downloads.arm64![0]!.url, 'https://example.test/jdk-21.0.9+10-aarch64.tar.gz');
  });
});
