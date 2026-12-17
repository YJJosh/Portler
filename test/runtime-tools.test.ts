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
import { crc32, gzipSync } from 'node:zlib';
import { verifyMinisign } from '../src/runtime/minisign.ts';
import type { RuntimeTarget } from '../src/runtime/platform.ts';
import { installRelease, planVersion } from '../src/runtime/store.ts';
import { keptText, keptUsable, parseSums } from '../src/runtime/tool.ts';
import { printable } from '../src/util/terminal.ts';
import { fnv1aBase36 } from '../src/util/hash.ts';
import { findTool, NoDownloadError, RUNTIME_TOOLS, runtimeTool, type Release, type RuntimeTool } from '../src/runtime/tools.ts';
import { fileFormat, pickFile, programName, tagVersion } from '../src/runtime/tools/forge.ts';
import { JAVA_VERSIONS } from '../src/runtime/tools/java.ts';
import { parseRustManifest } from '../src/runtime/tools/rust.ts';
import { checkSignedName } from '../src/runtime/tools/zig.ts';
import { provenanceDigests } from '../src/runtime/tools/ruby.ts';
import { resetNetworkSettings } from '../src/net/settings.ts';
import { rewriteUrl } from '../src/net/mirrors.ts';
import { assertNeedsListed, resolveImageRuntimes } from '../src/runtime/dockerfile.ts';
import { sha512Of } from '../src/runtime/tools/maven.ts';
import { madeByRetiredKeyTooLate, verifyGradleSignature } from '../src/runtime/tools/gradle.ts';
import { trustTestKey } from '../src/runtime/pgp.ts';
import { hostTarget, targetName as targetNameOf } from '../src/runtime/platform.ts';
import { hostPlatform } from '../src/runtime/tools/swift.ts';
import { lockedPlan, lockEntry, lockMismatch, missingMachine } from '../src/runtime/lock.ts';
import { signDetached, TEST_KEY } from './fixtures/pgp.ts';
import { elixirOtpBuilds, elixirOtpMismatch } from '../src/runtime/tools/elixir.ts';
import { assertErlangForElixir, withRuntime } from '../src/runtime/index.ts';

trustTestKey(TEST_KEY);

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
    assert.equal((await bun.artifacts(MAC_ARM64))[0]!.checksum!.hex, sum('c'));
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
    assert.equal(artifact!.checksum!.hex, sum('d'));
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
    assert.equal((await release('dotnet', list, '10.0.101').artifacts({ os: 'linux', arch: 'arm64', libc: 'musl' }))[0]!.checksum!.hex, sum('b', 128));
    assert.deepEqual(tool('dotnet').endOfLife!('10.0.101'), { product: 'dotnet', cycle: '10' });
    assert.deepEqual(tool('dotnet').endOfLife!('3.1.426'), { product: 'dotnet', cycle: '3.1' });
  });
});

describe('runtime tools: Swift', () => {
  const LIST = JSON.stringify([
    { name: '6.0.3', tag: 'swift-6.0.3-RELEASE', platforms: [
      { name: 'Ubuntu 24.04', platform: 'Linux', archs: ['x86_64', 'aarch64'] },
      { name: 'Red Hat Universal Base Image 9', platform: 'Linux', dir: 'ubi9', archs: ['x86_64'] },
      { name: 'Windows 10', platform: 'Windows', archs: ['x86_64'] },
      { name: 'Static SDK', platform: 'static-sdk', archs: ['x86_64'] },
    ] },
    { name: '6.1-dev', platforms: [] },
  ]);

  it('reads the builds per Linux distribution, none for musl or macOS, and this machine\'s distribution', async () => {
    assert.deepEqual(tool('swift').parseIndex(LIST).map((entry) => entry.version), ['6.0.3']);
    const swift = release('swift', LIST, '6.0.3');
    const previous = process.env.PORTLER_SWIFT_PLATFORM;
    try {
      process.env.PORTLER_SWIFT_PLATFORM = 'ubuntu24.04';
      assert.deepEqual([LINUX_X64, LINUX_ARM64, MUSL_X64, MAC_ARM64].map((target) => swift.has(target)), [true, true, false, false]);
      // On this machine only a build for its distribution counts.
      process.env.PORTLER_SWIFT_PLATFORM = 'debian12';
      assert.equal(swift.has(hostTarget()), false);
      const linux = hostTarget().os === 'linux' && hostTarget().libc !== 'musl';
      assert.equal(tool('swift').variant!(hostTarget()), linux ? 'debian12' : undefined);
      assert.equal(tool('swift').variant!(MAC_ARM64), undefined);
    } finally {
      if (previous === undefined) delete process.env.PORTLER_SWIFT_PLATFORM;
      else process.env.PORTLER_SWIFT_PLATFORM = previous;
    }
    const dir = await fs.mkdtemp(path.join(globalDir, 'os-'));
    const read = async (text: string, env: NodeJS.ProcessEnv = {}) => {
      await fs.writeFile(path.join(dir, 'os-release'), text);
      return hostPlatform(env, [path.join(dir, 'missing'), path.join(dir, 'os-release')]);
    };
    assert.equal(await read('ID=ubuntu\nVERSION_ID="24.04"\n'), 'ubuntu24.04');
    assert.equal(await read('ID=debian\nVERSION_ID="12"\n'), 'debian12');
    assert.equal(await read('ID="rocky"\nVERSION_ID="9.4"\n'), 'ubi9');
    assert.equal(await read('ID=amzn\nVERSION_ID="2023"\n'), 'amazonlinux2023');
    assert.equal(await read('ID=centos\nVERSION_ID="7"\n'), 'centos7');
    assert.equal(await read('ID=centos\nVERSION_ID="9"\n'), 'ubi9');
    assert.equal(await read('ID=linuxmint\nID_LIKE="ubuntu debian"\nVERSION_ID="22"\nUBUNTU_CODENAME=noble\n'), 'ubuntu24.04');
    assert.equal(await read('ID=raspbian\nID_LIKE=debian\nVERSION_ID="11"\n'), 'debian11');
    assert.equal(await read('ID=arch\n'), undefined);
    assert.equal(await read('ID=debian\nPRETTY_NAME="Debian GNU/Linux trixie/sid"\n'), undefined);
    assert.equal(await read('ID=fedora\nVERSION_ID=rawhide\n'), undefined);
    assert.equal(await read('ID=kali\nID_LIKE=debian\nVERSION_ID="2025.1"\n'), undefined);
    assert.equal(await read('ID=arch\n', { PORTLER_SWIFT_PLATFORM: 'debian12' }), 'debian12');
    assert.equal(await read('ID=ubuntu\nVERSION_ID="24.04"\n', { PORTLER_SWIFT_PLATFORM: '../ubuntu' }), undefined);
    assert.equal(await hostPlatform({}, [path.join(dir, 'missing')]), undefined);
    // Docker Hub tags Swift by major.minor (swift:6.1) or full version, never as swift:6.
    await assert.rejects(resolveImageRuntimes(['swift@6'], undefined), /swift@6: a generated image cannot install swift yet, .* \(such as a swift:6\.<minor> tag\)/);
    await assert.rejects(resolveImageRuntimes(['swift@6.1'], undefined), /\(such as swift:6\.1\)/);
    await assert.rejects(resolveImageRuntimes(['swift@6.1.3'], undefined), /\(such as swift:6\.1\.3\)/);
  });

  it('says Portler installs Swift on Linux only, with Xcode\'s on macOS, before it reads any list', async () => {
    const lock = { file: path.join(globalDir, 'portler.lock'), runtimes: new Map([['swift@6', { version: '6.0.3' }]]) };
    for (const [target, reason] of [[MAC_ARM64, /Portler installs swift on Linux only, and on macOS Swift comes with Xcode, so on this machine a swift entry works only for services that run in Docker with their own image/], [MUSL_X64, /swift\.org has no build for musl Linux/]] as const) {
      await assert.rejects(planVersion('swift', '6', target), new RegExp(`^Error: swift@6: ${reason.source}`));
      await assert.rejects(lockedPlan('swift@6', lock, target), new RegExp(`^Error: swift@6: ${reason.source}`));
    }
    // `lock` works on every machine: one Portler never installs swift on does not hide a version that does not exist.
    serve('https://www.swift.org/api/v1/install/releases.json', LIST);
    await assert.rejects(lockEntry('swift@99'), /no swift release matches swift@99/);
  });

  it('installs a build signed with a Swift release key, and refuses another signature or another build in the file', { skip: targetNameOf(hostTarget()) !== 'linux-x64' && 'needs Linux x64 with glibc' }, async () => {
    const stem = 'swift-6.0.3-RELEASE-ubuntu24.04';
    const url = `https://download.swift.org/swift-6.0.3-release/ubuntu2404/swift-6.0.3-RELEASE/${stem}.tar.gz`;
    const tarball = async (top: string) => {
      const dir = await fs.mkdtemp(path.join(globalDir, 'swift-'));
      await fs.mkdir(path.join(dir, top, 'usr', 'bin'), { recursive: true });
      await fs.writeFile(path.join(dir, top, 'usr', 'bin', 'swift'), '#!/bin/sh\necho swift\n', { mode: 0o755 });
      execFileSync('tar', ['-czf', path.join(dir, 'out.tar.gz'), '-C', dir, top]);
      return fs.readFile(path.join(dir, 'out.tar.gz'));
    };
    const good = await tarball(stem);
    const previous = process.env.PORTLER_SWIFT_PLATFORM;
    process.env.PORTLER_SWIFT_PLATFORM = 'ubuntu24.04';
    try {
      const swift = release('swift', LIST, '6.0.3');
      // Signed by a key Swift does not use: refused before the large download.
      serve(url, good);
      serve(`${url}.sig`, await fs.readFile(path.join(import.meta.dirname, 'fixtures', 'pgp', 'node-v24.11.0-SHASUMS256.txt.sig')));
      const before = requests.length;
      await assert.rejects(installRelease(tool('swift'), swift, LINUX_X64), /is signed by C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C, a key this Portler does not know/);
      assert.deepEqual(requests.slice(before).map((request) => request.endsWith('.sig')), [true]);

      serve(`${url}.sig`, signDetached(good));
      const [artifact] = await swift.artifacts(LINUX_X64);
      assert.equal(artifact!.url, url);
      assert.equal(artifact!.checksum, undefined, 'swift.org publishes no checksum');
      assert.equal(artifact!.root, stem);

      serve(url, good);
      serve(`${url}.sig`, signDetached(Buffer.from('another file')));
      await assert.rejects(installRelease(tool('swift'), swift, LINUX_X64), new RegExp(`the signature of ${stem}\\.tar\\.gz does not match it; nothing was installed`));
      // Another signed Swift file under this name: its folder says what it is.
      const other = await tarball('swift-5.10-RELEASE-ubuntu22.04');
      serve(url, other);
      serve(`${url}.sig`, signDetached(other));
      await assert.rejects(installRelease(tool('swift'), swift, LINUX_X64), /swift-6\.0\.3-RELEASE-ubuntu24\.04/);

      serve(url, good);
      serve(`${url}.sig`, Buffer.from(`-----BEGIN PGP SIGNATURE-----\nVersion: GnuPG v2\n\n${signDetached(good).toString('base64').replace(/(.{64})/g, '$1\n')}\n=abcd\n-----END PGP SIGNATURE-----\n`));
      const dir = await installRelease(tool('swift'), swift, LINUX_X64);
      assert.equal(path.basename(dir), '6.0.3-linux-x64-ubuntu24.04', 'each distribution has its own folder');
      assert.equal(execFileSync(path.join(dir, 'usr', 'bin', 'swift'), { encoding: 'utf8' }), 'swift\n');
      const marker = JSON.parse(await fs.readFile(path.join(dir, '.portler-runtime.json'), 'utf8')) as { artifacts: unknown };
      assert.deepEqual(marker.artifacts, [{ url, algorithm: 'sha256', checksum: createHash('sha256').update(good).digest('hex') }], 'the marker records what was downloaded');

      // A lock holds only the version: there is no checksum to hold.
      serve('https://www.swift.org/api/v1/install/releases.json', LIST);
      assert.deepEqual(await lockEntry('swift@6'), { version: '6.0.3' });
      const lock = { file: path.join(globalDir, 'portler.lock'), runtimes: new Map([['swift@6', { version: '6.0.3' }]]) };
      assert.equal(lockMismatch('swift@6', { version: '6.0.3' }), undefined);
      assert.equal(lockMismatch('swift@6', { version: '5.10.1' }), '5.10.1 is not a swift 6 release');
      assert.equal((await lockedPlan('swift@6', lock, LINUX_X64)).installed, true);

      process.env.PORTLER_SWIFT_PLATFORM = 'debian99';
      await assert.rejects(planVersion('swift', '6', LINUX_X64), /swift 6\.0\.3 \(swift@6\) has no download for linux-x64: swift\.org has no build of it for debian99\. Set PORTLER_SWIFT_PLATFORM to a build it has: ubuntu24\.04, ubi9 \(it may need libraries of that distribution\)$/);
      await assert.rejects(lockEntry('swift@6'), /has no build of it for debian99/, 'no version of another machine');
      process.env.PORTLER_SWIFT_PLATFORM = 'Ubuntu-24';
      await assert.rejects(planVersion('swift', '6', LINUX_X64), /PORTLER_SWIFT_PLATFORM is "Ubuntu-24", not a build name such as ubuntu24\.04/);
      process.env.PORTLER_SWIFT_PLATFORM = 'debian99';
      await assert.rejects(lockedPlan('swift@6', lock, LINUX_X64), /^Error: swift@6: the swift release list has no 6\.0\.3 for linux-x64, which portler\.lock names: swift\.org has no build of it for debian99\. Set PORTLER_SWIFT_PLATFORM to a build it has: ubuntu24\.04, ubi9 /);
      await assert.rejects(swift.artifacts(LINUX_X64), /swift 6\.0\.3 has no build for debian99 on x64; swift\.org builds it for ubuntu24\.04, ubi9\. Set PORTLER_SWIFT_PLATFORM/);
    } finally {
      if (previous === undefined) delete process.env.PORTLER_SWIFT_PLATFORM;
      else process.env.PORTLER_SWIFT_PLATFORM = previous;
    }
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

  it('a tool with no musl build at all says so on Alpine, instead of naming one release', async () => {
    const MUSL_X64: RuntimeTarget = { os: 'linux', arch: 'x64', libc: 'musl' };
    for (const name of ['ruby', 'deno', 'erlang']) {
      await assert.rejects(planVersion(name, '3', MUSL_X64), new RegExp(`^Error: ${name}@3: ${name} has no builds for musl Linux \\(such as Alpine\\); use a glibc base image such as Debian, or the system's ${name} without an entry for it$`));
      assert.equal(tool(name).unsupported!(LINUX_X64), undefined);
    }
    assert.match(tool('swift').unsupported!(MUSL_X64)!, /^swift\.org has no build for musl Linux \(such as Alpine\)/);
    assert.match(tool('ruby').unsupported!(MAC_X64)!, /^ruby has no builds for Intel Macs/);
    assert.equal(tool('ruby').unsupported!(MAC_ARM64), undefined);
  });

  it('Python: a release without a build for this machine names that, and the newest of its line that has one', async () => {
    const MUSL_ARM64: RuntimeTarget = { os: 'linux', arch: 'arm64', libc: 'musl' };
    const list = (triple: string, versions: string[]) =>
      gzipSync(versions.map((version) => `cpython-${version}+20250612-${triple}-install_only_stripped.tar.gz`).join('\n'));
    serve('https://mise-versions.jdx.dev/tools/python-precompiled-aarch64-unknown-linux-musl.gz', list('aarch64-unknown-linux-musl', ['3.12.9', '3.13.18']));
    serve('https://mise-versions.jdx.dev/tools/python-precompiled-aarch64-unknown-linux-gnu.gz', list('aarch64-unknown-linux-gnu', ['3.13.5', '3.13.18']));
    await assert.rejects(planVersion('python', '3.13.5', MUSL_ARM64), /^Error: python 3\.13\.5 \(python@3\.13\.5\) has no download for linux-arm64-musl: the newest 3\.13 with one is 3\.13\.18 \(python@3\.13\)$/);
    await assert.rejects(planVersion('python', '3.11.2', MUSL_ARM64), /^Error: no python release matches python@3\.11\.2/);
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

  it('Rust: the helpers in lib/rustlib find libLLVM, also in an install made before', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-rust-home-'));
    try {
      const rust = runtimeTool('rust');
      for (const [target, triple, name] of [
        [MAC_ARM64, 'aarch64-apple-darwin', 'libLLVM.dylib'],
        [LINUX_ARM64, 'aarch64-unknown-linux-gnu', 'libLLVM.so.23.1-rust-1.100.1-stable'],
      ] as const) {
        const helperLib = path.join(home, 'lib', 'rustlib', triple, 'lib');
        await fs.mkdir(helperLib, { recursive: true });
        await fs.writeFile(path.join(home, 'lib', name), 'llvm');
        await rust.prepare!(home, target);
        await rust.prepare!(home, target);
        assert.equal(await fs.readFile(path.join(helperLib, name), 'utf8'), 'llvm', 'rust-objcopy and rust-lld load it from their ../lib');
        assert.equal(await fs.readlink(path.join(helperLib, name)), `../../../${name}`);
      }
      await assert.rejects(fs.lstat(path.join(home, 'lib', 'rustlib', 'aarch64-apple-darwin', 'lib', 'libLLVM.so.23.1-rust-1.100.1-stable')), { code: 'ENOENT' });
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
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
      artifacts.map((artifact) => [artifact.format, artifact.root, artifact.checksum!.hex === sum('2'), artifact.skip]),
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

  it('Ruby: advisories by commit look up the tag form of each version, underscores before 4.0 and dots from it', () => {
    const tags = (version: string) => tool('ruby').osv?.(version).map((entry) => entry.tag);
    assert.deepEqual(tags('3.4.9'), ['v3_4_9']);
    assert.deepEqual(tags('3.5.0-preview1'), ['v3_5_0_preview1']);
    assert.deepEqual(tags('4.0.10'), ['v4.0.10']);
    assert.deepEqual(tags('4.0.0-preview2'), ['v4.0.0-preview2']);
  });

  it('Ruby: the newest build of each version from the tags, its file from the provenance, none for musl or Intel Macs', async () => {
    const list = refs(['3.4.4', '3.4.4-2', '3.4.4-1', '3.4.5', '4.0.0-preview2', 'maint']);
    assert.deepEqual(tool('ruby').parseIndex(list).map((entry) => entry.version), ['3.4.4', '3.4.5', '4.0.0-preview2']);
    serve('https://github.com/jdx/ruby/releases/download/3.4.4-2/ruby-3.4.4.intoto.jsonl', bundle({ 'ruby-3.4.4.arm64_linux.tar.gz': sum('7'), 'ruby-3.4.4.macos.tar.gz': sum('8') }));
    const ruby = release('ruby', list, '3.4.4');
    assert.deepEqual(await ruby.artifacts(LINUX_ARM64), [
      { url: 'https://github.com/jdx/ruby/releases/download/3.4.4-2/ruby-3.4.4.arm64_linux.tar.gz', checksum: { algorithm: 'sha256', hex: sum('7') }, format: 'tar.gz', root: '*' },
    ]);
    assert.equal((await ruby.artifacts(MAC_ARM64))[0]!.checksum!.hex, sum('8'));
    assert.equal(ruby.has(MUSL_X64), false);
    assert.equal(ruby.has(MAC_X64), false);
    // One file with two checksums: neither is trusted.
    const twice = `${bundle({ 'ruby-3.4.5.macos.tar.gz': sum('1') })}\n${bundle({ 'ruby-3.4.5.macos.tar.gz': sum('2') })}`;
    assert.throws(() => provenanceDigests(twice), /ruby-3\.4\.5\.macos\.tar\.gz with two different checksums/);
  });

  it('Erlang: the Hex.pm builds with their sums on Linux, set up by their Install script; the erlef builds on macOS', async () => {
    const builds = [`OTP-27.0 ${'a'.repeat(40)} 2024-05-20T09:54:18Z`, `OTP-28.1 ${'b'.repeat(40)} 2025-09-17T00:00:00Z ${sum('9')}`, `maint-28 ${'c'.repeat(40)} 2025-09-18T00:00:00Z ${sum('0')}`].join('\n');
    assert.equal(tool('erlang').indexUrl(LINUX_ARM64), 'https://builds.hex.pm/builds/otp/arm64/ubuntu-22.04/builds.txt');
    assert.deepEqual(tool('erlang').parseIndex(builds).map((entry) => entry.version), ['27.0', '28.1'], 'a branch is left out');
    const unchecked = release('erlang', builds, '27.0');
    assert.equal(unchecked.has(LINUX_X64), false, 'a build without a checksum is not installed');
    assert.match(unchecked.unchecked!(LINUX_X64)!, /Hex\.pm lists its Linux build without a checksum/);
    assert.equal(release('erlang', builds, '28.1').unchecked?.(LINUX_X64), undefined);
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

  it('Erlang: a release Hex.pm lists without a checksum says so, names the nearest one, and lock leaves Linux out by name', async () => {
    const line = (version: string, checksum?: string) => `OTP-${version} ${'a'.repeat(40)} 2024-01-01T00:00:00Z${checksum ? ` ${checksum}` : ''}`;
    const builds = [line('26.0.2'), line('26.2.5.6'), line('26.2.5.7', sum('7')), line('26.2.5.21', sum('8')), line('27.0', sum('9')), line('27.2'), line('27.2.4', sum('a'))].join('\n');
    serve('https://builds.hex.pm/builds/otp/ubuntu-22.04/builds.txt', builds);
    serve('https://builds.hex.pm/builds/otp/arm64/ubuntu-22.04/builds.txt', builds);
    await assert.rejects(planVersion('erlang', '26.0.2', LINUX_X64), /^Error: erlang 26\.0\.2 \(erlang@26\.0\.2\) has no download for linux-x64: Hex\.pm lists its Linux build without a checksum, so Portler does not install it; the newest 26 with one is 26\.2\.5\.21 \(erlang@26\)$/);
    await assert.rejects(planVersion('erlang', '26.2.5.6', LINUX_X64), /without a checksum, so Portler does not install it; the newest 26\.2 with one is 26\.2\.5\.21 \(erlang@26\.2\)$/);
    await assert.rejects(planVersion('erlang', '27.2.0', LINUX_X64), /^Error: erlang 27\.2 \(erlang@27\.2\.0\) has no download for linux-x64: Hex\.pm lists its Linux build without a checksum, so Portler does not install it; the newest 27\.2 with one is 27\.2\.4 \(erlang@27\.2\)$/, 'a release named with two numbers');
    await assert.rejects(planVersion('erlang', '23.3', LINUX_X64), /^Error: no erlang release matches erlang@23\.3 \(the oldest here is 26\.2\.5\.7, the newest 27\.2\.4\); erlang versions are a version such as 28, 28\.1 or 28\.1\.1/);
    // macOS has builds from OTP 25 on: a version only Linux lists has no macOS build, and is not a version that does not exist.
    serve('https://github.com/erlef/otp_builds.git/info/refs?service=git-upload-pack', refs(['OTP-27.0', 'OTP-28.1']));
    await assert.rejects(planVersion('erlang', '26.2.5.6', MAC_ARM64), /^Error: erlang 26\.2\.5\.6 \(erlang@26\.2\.5\.6\) has no download for darwin-arm64: only the Linux release list has it$/);
    await assert.rejects(planVersion('erlang', '23.3', MAC_ARM64), /^Error: no erlang release matches erlang@23\.3 \(the oldest here is 27\.0, the newest 28\.1\);/, 'a version no list has');

    serve('https://github.com/erlef/otp_builds.git/info/refs?service=git-upload-pack', refs(['OTP-26.0.2']));
    serve('https://github.com/erlef/otp_builds/releases/download/OTP-26.0.2/otp-x86_64-apple-darwin.tar.gz.sigstore', bundle({ 'otp.tar.gz': sum('1') }));
    serve('https://github.com/erlef/otp_builds/releases/download/OTP-26.0.2/otp-aarch64-apple-darwin.tar.gz.sigstore', bundle({ 'otp.tar.gz': sum('2') }));
    const leftOut: string[] = [];
    const locked = await lockEntry('erlang@26.0.2', undefined, (machine, reason) => leftOut.push(`${machine}: ${reason}`));
    assert.equal(locked.version, '26.0.2');
    assert.deepEqual(Object.keys(locked.downloads!).sort(), ['darwin-arm64', 'darwin-x64']);
    assert.deepEqual(leftOut.sort(), ['linux-arm64', 'linux-x64'].map((machine) => `${machine}: Hex.pm lists its Linux build without a checksum, so Portler does not install it`));
    assert.equal(missingMachine('erlang@26.0.2', locked, LINUX_X64), 'erlang 26.0.2 has no download for this machine (linux-x64)');
    assert.equal(missingMachine('erlang@26.0.2', locked, MAC_ARM64), undefined);
    assert.equal(missingMachine('swift@6', { version: '6.0.3' }, LINUX_X64), undefined, 'a tool that checks its own signature has no downloads in the lock');
  });

  it('Elixir: a release with builds per OTP only is its oldest one, and a build says which Erlang it cannot run on', async () => {
    const line = (ref: string, char: string) => `${ref} ${'a'.repeat(40)} d ${sum(char)}`;
    const builds = [
      line('v1.18.4', 'c'), line('v1.18.4-otp-25', 'd'), line('v1.18.4-otp-28', 'e'),
      line('v1.18.6', '1'), line('v1.18.6-otp-25', '2'), line('v1.18.6-otp-26', '3'), line('v1.18.6-otp-27', '4'),
      line('v1.19.0-otp-27', '5'), line('v1.19.0-otp-26', '6'), line('v1.19.0-otp-28', '7'),
      line('v1.20.5', '8'), line('v1.20.5-otp-27', '9'), line('v1.20.5-otp-28', 'a'), line('v1.20.5-otp-29', 'b'),
    ].join('\n');
    const releases = tool('elixir').parseIndex(builds);
    assert.deepEqual(await release('elixir', builds, '1.19.0').artifacts(LINUX_X64), [
      { url: 'https://builds.hex.pm/builds/elixir/v1.19.0-otp-26.zip', checksum: { algorithm: 'sha256', hex: sum('6') }, format: 'zip', root: '' },
    ]);
    assert.equal(releases.filter((entry) => entry.version === '1.18.6').length, 1, 'a plain build is kept as it is');
    assert.deepEqual(elixirOtpBuilds(releases, '1.19.0'), [26, 27, 28]);
    assert.equal(elixirOtpMismatch(releases, '1.18.6', 27, 'erlang@27'), undefined);
    assert.equal(elixirOtpMismatch(releases, '1.18.6', 28, 'erlang@28'), undefined, 'its line has a build for OTP 28 (1.18.4), so it runs there too');
    assert.equal(elixirOtpMismatch(releases, '1.19.0', 28, 'erlang@28'), undefined);
    assert.equal(elixirOtpMismatch(releases, '1.20.5-otp-28', 29, 'erlang@29'), undefined, 'a build for OTP 28 runs on a newer OTP that release supports');
    assert.equal(
      elixirOtpMismatch(releases, '1.20.5-otp-28', 27, 'erlang@27.3.4 (27.3.4)'),
      'elixir 1.20.5-otp-28 is built for Erlang/OTP 28, and erlang@27.3.4 (27.3.4) is OTP 27: list erlang@28, or elixir@1.20.5-otp-27',
    );
    assert.equal(
      elixirOtpMismatch(releases, '1.18.6', 29, 'erlang@29 (29.0)'),
      'elixir 1.18.6 runs on Erlang/OTP 25 to 28, and erlang@29 (29.0) is OTP 29: list an erlang in that range, or another elixir',
    );
    assert.match(elixirOtpMismatch([], '1.20.5-otp-28', 27, 'erlang@27')!, /built for Erlang\/OTP 28, and erlang@27 is OTP 27: list erlang@28$/, 'without the list, the build still names its own OTP');
    assert.equal(elixirOtpMismatch([], '1.18.6', 29, 'erlang@29'), undefined, 'without the list, a plain build is not judged');
    assert.match(elixirOtpMismatch(releases, '1.19.0', 25, 'erlang@25')!, /^elixir 1\.19\.0 runs on Erlang\/OTP 26 to 28, and erlang@25 is OTP 25/);
    assert.equal(elixirOtpMismatch(releases, '1.18.6', 29, 'erlang@29', false), undefined, 'an old list may predate builds for a newer OTP');
    assert.match(elixirOtpMismatch(releases, '1.19.0', 25, 'erlang@25', false)!, /runs on Erlang\/OTP 26 to 28/, 'an old list still tells the oldest');
    assert.equal(
      elixirOtpMismatch(releases.filter((release) => release.version !== '1.18.4-otp-28'), '1.18.4-otp-28', 28, 'erlang@28'),
      undefined,
      'a list without the build itself still lets it run on its own OTP',
    );
    assert.match(elixirOtpMismatch(releases, '1.19.0-otp-28', 29, 'erlang@29')!, /^elixir 1\.19\.0-otp-28 runs on Erlang\/OTP 28, and erlang@29 is OTP 29/, 'a build for one OTP starts there');
  });

  it('Elixir without an erlang entry, on a machine without erl, is refused before anything is downloaded', async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-no-erl-'));
    const saved = process.env.PATH;
    process.env.PATH = empty;
    try {
      await assert.rejects(withRuntime({ PATH: empty }, ['elixir@1.18'], { filePath: path.join(empty, 'portler.yml') }), /^Error: elixir@1\.18 runs on Erlang, and this machine has no erl on PATH: list erlang@<version> next to it$/);
      // The command's PATH counts, not Portler's own: a project may put its Erlang there in .env.
      await fs.writeFile(path.join(empty, 'erl'), '#!/bin/sh\n', { mode: 0o755 });
      assertErlangForElixir(['elixir@1.18'], `/nowhere${path.delimiter}${empty}`);
      assert.throws(() => assertErlangForElixir(['elixir@1.18'], '/nowhere'), /no erl on PATH/);
      assertErlangForElixir(['elixir@1.18'], `/nowhere${path.delimiter}tools/bin`);
      assertErlangForElixir(['elixir@1.18'], `/nowhere${path.delimiter}`);
      assertErlangForElixir(['erlang@28', 'elixir@1.18'], '/nowhere');
      assertErlangForElixir(['mise:erlang@28', 'elixir@1.18'], '/nowhere');
    } finally {
      process.env.PATH = saved;
      await fs.rm(empty, { recursive: true, force: true });
    }
  });

  it('Elixir: tagged builds only, for any OTP or one', async () => {
    const builds = [`v1.18.4 ${'a'.repeat(40)} d ${sum('1')}`, `v1.18.4-otp-27 ${'a'.repeat(40)} d ${sum('2')}`, `v1.18 ${'a'.repeat(40)} d ${sum('3')}`, `main ${'a'.repeat(40)} d ${sum('4')}`].join('\n');
    assert.deepEqual(tool('elixir').parseIndex(builds).map((entry) => entry.version), ['1.18.4', '1.18.4-otp-27']);
    assert.deepEqual(await release('elixir', builds, '1.18.4-otp-27').artifacts(MAC_ARM64), [
      { url: 'https://builds.hex.pm/builds/elixir/v1.18.4-otp-27.zip', checksum: { algorithm: 'sha256', hex: sum('2') }, format: 'zip', root: '' },
    ]);
  });
});

describe('runtime tools: Maven, Gradle', () => {
  const MAVEN = 'https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven';
  const METADATA = `<?xml version="1.0" encoding="UTF-8"?>
<metadata>
  <groupId>org.apache.maven</groupId>
  <artifactId>apache-maven</artifactId>
  <versioning>
    <release>4.0.0-rc-7</release>
    <versions>
      ${['2.2.1', '3.0-alpha-2', '3.8.8', '3.9.0', '3.9.1', '3.9.9', '3.10.0-rc-1', '3.10.3', '4.0.0-rc-7', '3.9.10-SNAPSHOT', '../3.9.9', '4.0.0-alpha-4', '4.0.0-alpha-5'].map((version) => `<version>${version}</version>`).join('\n      ')}
    </versions>
  </versioning>
</metadata>
`;
  const DISTRIBUTIONS = 'https://services.gradle.org/distributions';
  const gradleEntry = (version: string, fields: Record<string, unknown> = {}) => ({
    version,
    snapshot: false,
    nightly: false,
    releaseNightly: false,
    broken: false,
    downloadUrl: `${DISTRIBUTIONS}/gradle-${version}-bin.zip`,
    checksum: sum('1'),
    ...fields,
  });
  const GRADLE = JSON.stringify([
    gradleEntry('9.10.0-20261217055944+0000', { snapshot: true, releaseNightly: true, downloadUrl: 'https://services.gradle.org/distributions-snapshots/x.zip' }),
    gradleEntry('9.10.0-rc-1'),
    gradleEntry('9.9.4', { checksum: sum('9') }),
    gradleEntry('9.0.0'),
    gradleEntry('8.14.9'),
    gradleEntry('8.10.2'),
    gradleEntry('8.10'),
    gradleEntry('8.9', { broken: true }),
    gradleEntry('8.8', { downloadUrl: 'https://elsewhere.example/gradle-8.8-bin.zip' }),
    gradleEntry('8.7', { checksum: 'abc' }),
    gradleEntry('1.0-milestone-8a'),
  ]);

  async function tarball(top: string, bin: string): Promise<Buffer> {
    const dir = await fs.mkdtemp(path.join(globalDir, 'maven-'));
    await fs.mkdir(path.join(dir, top, 'bin'), { recursive: true });
    await fs.writeFile(path.join(dir, top, 'bin', bin), `#!/bin/sh\necho ${top}\n`, { mode: 0o755 });
    execFileSync('tar', ['-czf', path.join(dir, 'out.tar.gz'), '-C', dir, top]);
    return fs.readFile(path.join(dir, 'out.tar.gz'));
  }

  /** A zip of stored files with Unix modes, as Gradle's distributions are laid out. */
  function storedZip(entries: Array<{ name: string; data: Buffer; mode: number }>): Buffer {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;
    for (const { name, data, mode } of entries) {
      const nameBytes = Buffer.from(name);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt32LE(crc32(data), 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE((3 << 8) | 20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt32LE(crc32(data), 16);
      central.writeUInt32LE(data.length, 20);
      central.writeUInt32LE(data.length, 24);
      central.writeUInt16LE(nameBytes.length, 28);
      central.writeUInt32LE((mode << 16) >>> 0, 38);
      central.writeUInt32LE(offset, 42);
      locals.push(local, nameBytes, data);
      centrals.push(central, nameBytes);
      offset += 30 + nameBytes.length + data.length;
    }
    const directory = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, end]);
  }

  const gradleZip = (top: string) =>
    storedZip([
      { name: `${top}/`, data: Buffer.alloc(0), mode: 0o40755 },
      { name: `${top}/bin/`, data: Buffer.alloc(0), mode: 0o40755 },
      { name: `${top}/bin/gradle`, data: Buffer.from(`#!/bin/sh\necho ${top}\n`), mode: 0o100755 },
    ]);
  const sha512 = (data: Buffer) => createHash('sha512').update(data).digest('hex');

  it('Maven: releases from 3.9.1 on in Central\'s metadata, prereleases only by exact version, the .sha512 of each', async () => {
    assert.deepEqual(tool('maven').parseIndex(METADATA).map((entry) => entry.version), ['3.9.1', '3.9.9', '3.10.0-rc-1', '3.10.3', '4.0.0-rc-7', '4.0.0-alpha-5'], 'none without a .sha512 on Central');
    assert.throws(() => tool('maven').parseIndex('<html>Not Found</html>'), /not the metadata of apache-maven/);
    serve(`${MAVEN}/maven-metadata.xml`, METADATA);
    assert.equal((await planVersion('maven', '3', LINUX_X64)).version, '3.10.3');
    assert.equal((await planVersion('maven', '3.9', MUSL_X64)).version, '3.9.9');
    assert.equal((await planVersion('maven', '4.0.0-rc-7', MAC_ARM64)).version, '4.0.0-rc-7');
    await assert.rejects(planVersion('maven', '4', LINUX_X64), /no maven release matches maven@4 \(the newest is 3\.\d+\.\d+\); maven versions are .*3\.9\.1 and later/);
    await assert.rejects(planVersion('maven', '3.8', LINUX_X64), /no maven release matches maven@3\.8/);

    const file = 'apache-maven-3.9.9-bin.tar.gz';
    assert.equal(sha512Of(`${sum('A', 128)}\n`, file), sum('a', 128));
    assert.equal(sha512Of(`${sum('b', 128)}  ${file}\n`, file), sum('b', 128));
    assert.equal(sha512Of(`${sum('b', 128)} *${file}`, file), sum('b', 128));
    assert.equal(sha512Of(`${sum('b', 128)}  apache-maven-3.9.8-bin.tar.gz`, file), undefined, 'the checksum of another file');
    assert.equal(sha512Of(`${sum('b', 128)}  ${file}\n${sum('c', 128)}  ${file}`, file), undefined, 'two lines');
    assert.equal(sha512Of(`${sum('b', 128)}  ${file} trailing`, file), undefined);
    assert.equal(sha512Of('<html>Not Found</html>', file), undefined);
    assert.equal(sha512Of(sum('c', 40), file), undefined, 'a SHA-1 is not a SHA-512');
    const url = `${MAVEN}/3.9.9/apache-maven-3.9.9-bin.tar.gz`;
    serve(`${url}.sha512`, sum('d', 128));
    serve(`${url}.asc`, signDetached(Buffer.from('a release'), { hash: 10 }));
    const artifacts = await release('maven', METADATA, '3.9.9').artifacts(LINUX_ARM64);
    assert.deepEqual(artifacts.map(({ verify, ...rest }) => ({ ...rest, verify: typeof verify })), [
      { url, checksum: { algorithm: 'sha512', hex: sum('d', 128) }, format: 'tar.gz', root: 'apache-maven-3.9.9', verify: 'function' },
    ]);
    serve(`${MAVEN}/3.10.3/apache-maven-3.10.3-bin.tar.gz.sha512`, '<html>Not Found</html>');
    await assert.rejects(release('maven', METADATA, '3.10.3').artifacts(LINUX_X64), /apache-maven-3\.10\.3-bin\.tar\.gz\.sha512 holds no SHA-512 checksum/);

    assert.deepEqual(tool('maven').env('/r/maven'), { paths: ['/r/maven/bin'], env: { MAVEN_HOME: '/r/maven' }, defaults: {} });
    assert.deepEqual(tool('maven').osv!('3.9.9'), [{ ecosystem: 'Maven', name: 'org.apache.maven:maven-core', version: '3.9.9' }]);
    assert.deepEqual(tool('maven').endOfLife!('3.10.3'), { product: 'apache-maven', cycle: '3.10' });
    assert.equal(tool('maven').endOfLife!('4.0.0-rc-7'), undefined, 'endoflife.date has released lines only');
  });

  it('Maven: installs a release signed by a pinned key, and refuses another signature or another release in the file', async () => {
    const url = `${MAVEN}/3.9.1/apache-maven-3.9.1-bin.tar.gz`;
    // Another release, published and signed, under this release's name: its folder gives it away.
    const older = await tarball('apache-maven-3.9.0', 'mvn');
    serve(url, older);
    serve(`${url}.sha512`, sha512(older));
    serve(`${url}.asc`, signDetached(older, { hash: 10 }));
    await assert.rejects(installRelease(tool('maven'), release('maven', METADATA, '3.9.1'), LINUX_X64), /the archive has nothing under "apache-maven-3\.9\.1\/"/);

    const good = await tarball('apache-maven-3.9.9', 'mvn');
    const goodUrl = `${MAVEN}/3.9.9/apache-maven-3.9.9-bin.tar.gz`;
    serve(goodUrl, good);
    serve(`${goodUrl}.sha512`, `${sha512(good)}  apache-maven-3.9.9-bin.tar.gz\n`);
    await keptText('maven', `${goodUrl}.sha512`, undefined, true);
    serve(`${goodUrl}.asc`, signDetached(Buffer.from('another file'), { hash: 10 }));
    const maven = release('maven', METADATA, '3.9.9');
    await assert.rejects(installRelease(tool('maven'), maven, LINUX_X64), /the signature of apache-maven-3\.9\.9-bin\.tar\.gz does not match it; nothing was installed/);
    serve(`${goodUrl}.asc`, await fs.readFile(path.join(import.meta.dirname, 'fixtures', 'pgp', 'node-v24.11.0-SHASUMS256.txt.sig')));
    await assert.rejects(installRelease(tool('maven'), maven, LINUX_X64), /signed by C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C, a key this Portler does not know/);
    // A signature read for the first time, by a key Portler does not know: nothing is downloaded.
    const newer = `${MAVEN}/3.10.3/apache-maven-3.10.3-bin.tar.gz`;
    serve(`${newer}.sha512`, sum('f', 128));
    await keptText('maven', `${newer}.sha512`, undefined, true);
    serve(`${newer}.asc`, await fs.readFile(path.join(import.meta.dirname, 'fixtures', 'pgp', 'node-v24.11.0-SHASUMS256.txt.sig')));
    const before = requests.length;
    await assert.rejects(installRelease(tool('maven'), release('maven', METADATA, '3.10.3'), LINUX_X64), /a key this Portler does not know/);
    assert.ok(!requests.slice(before).some((request) => request.endsWith('.tar.gz')), 'the archive is not downloaded');
    serve(`${goodUrl}.asc`, signDetached(good, { hash: 10 }));
    const dir = await installRelease(tool('maven'), maven, LINUX_X64);
    assert.equal(execFileSync(path.join(dir, 'bin', 'mvn'), { encoding: 'utf8' }), 'apache-maven-3.9.9\n');
  });

  it('Gradle: releases with their SHA-256 from versions/all, no nightly, broken or moved one; 8.10 is a prefix, 8.10.0 is 8.10', async () => {
    assert.deepEqual(tool('gradle').parseIndex(GRADLE).map((entry) => entry.version), ['9.10.0-rc-1', '9.9.4', '9.0.0', '8.14.9', '8.10.2', '8.10', '1.0-milestone-8a']);
    serve('https://services.gradle.org/versions/all', GRADLE);
    assert.equal((await planVersion('gradle', '9', MAC_X64)).version, '9.9.4');
    assert.equal((await planVersion('gradle', '8', MUSL_X64)).version, '8.14.9');
    assert.equal((await planVersion('gradle', '8.10', LINUX_X64)).version, '8.10.2');
    assert.equal((await planVersion('gradle', '8.10.0', LINUX_X64)).version, '8.10');
    await assert.rejects(planVersion('gradle', '8.9', LINUX_X64), /no gradle release matches gradle@8\.9/);
    serve(`${DISTRIBUTIONS}/gradle-9.9.4-bin.zip.asc`, signDetached(Buffer.from('a release'), { hash: 10 }));
    const [artifact] = await release('gradle', GRADLE, '9.9.4').artifacts(LINUX_X64);
    assert.equal(artifact!.url, `${DISTRIBUTIONS}/gradle-9.9.4-bin.zip`);
    assert.deepEqual(artifact!.checksum, { algorithm: 'sha256', hex: sum('9') });
    assert.equal(artifact!.root, 'gradle-9.9.4');
    assert.deepEqual(tool('gradle').env('/r/gradle'), { paths: ['/r/gradle/bin'], env: { GRADLE_HOME: '/r/gradle' }, defaults: {} });
    assert.deepEqual(tool('gradle').osv!('8.10'), [{ ecosystem: 'Maven', name: 'org.gradle:gradle-core', version: '8.10' }]);
    assert.deepEqual(tool('gradle').endOfLife!('8.14.9'), { product: 'gradle', cycle: '8' });
    assert.deepEqual(tool('gradle').endOfLife!('9.10.0-rc-1'), { product: 'gradle', cycle: '9' });
    assert.equal(tool('gradle').endOfLife!('0.9.2'), undefined);
  });

  it('Gradle: the retired key counts for signatures made before Gradle retired it, the current one for any', async () => {
    const fixture = (name: string) => fs.readFile(path.join(import.meta.dirname, 'fixtures', 'pgp', name));
    // Made with the retired key in May 2026 and the current subkey in December 2026.
    await verifyGradleSignature(await fixture('gradle-tooling-api-8.14.5.pom'), await fixture('gradle-tooling-api-8.14.5.pom.asc'), 'x');
    await verifyGradleSignature(await fixture('gradle-tooling-api-9.9.4.pom'), await fixture('gradle-tooling-api-9.9.4.pom.asc'), 'x');
    const retired = '1BD97A6A154E7810EE0BC832E2F38302C8075E3D';
    // The time of Gradle's revocation signature, 2026-08-08 12:00 UTC.
    const revoked = Date.UTC(2026, 7, 8, 12) / 1000;
    assert.equal(madeByRetiredKeyTooLate(retired, revoked - 1), false);
    assert.equal(madeByRetiredKeyTooLate(retired, revoked), true);
    assert.equal(madeByRetiredKeyTooLate('F3FF33E96F18AA62DD580F9651FBF517CE6D6B80', revoked + 86400), false);
  });

  it('Gradle: installs a zip signed by a pinned key, and refuses another signature', async () => {
    const zip = gradleZip('gradle-8.14.9');
    const list = JSON.stringify([gradleEntry('8.14.9', { checksum: createHash('sha256').update(zip).digest('hex') })]);
    const url = `${DISTRIBUTIONS}/gradle-8.14.9-bin.zip`;
    serve(url, zip);
    serve(`${url}.asc`, signDetached(zip.subarray(1), { hash: 10 }));
    const gradle = release('gradle', list, '8.14.9');
    await assert.rejects(installRelease(tool('gradle'), gradle, LINUX_X64), /the signature of gradle-8\.14\.9-bin\.zip does not match it; nothing was installed/);
    serve(`${url}.asc`, Buffer.from(`-----BEGIN PGP SIGNATURE-----\n\n${signDetached(zip, { hash: 10 }).toString('base64')}\n-----END PGP SIGNATURE-----\n`));
    const dir = await installRelease(tool('gradle'), gradle, MAC_ARM64);
    assert.equal(execFileSync(path.join(dir, 'bin', 'gradle'), { encoding: 'utf8' }), 'gradle-8.14.9\n');

    // Another release, published and signed, under this release's name: its folder gives it away.
    const other = gradleZip('gradle-8.14.8');
    const otherUrl = `${DISTRIBUTIONS}/gradle-8.14.7-bin.zip`;
    serve(otherUrl, other);
    serve(`${otherUrl}.asc`, signDetached(other, { hash: 10 }));
    const renamed = release('gradle', JSON.stringify([gradleEntry('8.14.7', { checksum: createHash('sha256').update(other).digest('hex') })]), '8.14.7');
    await assert.rejects(installRelease(tool('gradle'), renamed, LINUX_X64), /the archive has nothing under "gradle-8\.14\.7\/"/);
  });

  it('a lock records one file for every machine, and a generated image needs a java entry next to them', async () => {
    serve(`${MAVEN}/maven-metadata.xml`, METADATA);
    serve(`${MAVEN}/3.10.3/apache-maven-3.10.3-bin.tar.gz.sha512`, sum('e', 128));
    await keptText('maven', `${MAVEN}/3.10.3/apache-maven-3.10.3-bin.tar.gz.sha512`, undefined, true);
    serve(`${MAVEN}/3.10.3/apache-maven-3.10.3-bin.tar.gz.asc`, signDetached(Buffer.from('a release'), { hash: 10 }));
    const locked = await lockEntry('maven@3');
    assert.equal(locked.version, '3.10.3');
    const downloads = Object.values(locked.downloads!);
    assert.equal(downloads.length, 6, 'every machine');
    assert.ok(downloads.every((files) => JSON.stringify(files) === JSON.stringify([{ url: `${MAVEN}/3.10.3/apache-maven-3.10.3-bin.tar.gz`, algorithm: 'sha512', checksum: sum('e', 128) }])));

    assert.throws(() => assertNeedsListed(['maven@3'], 'service "api"'), /^Error: service "api": maven@3 runs on java, and a generated image has no java of its own; list java@<version> next to it$/);
    assert.throws(() => assertNeedsListed(['java@21', 'gradle@9', 'elixir@1.18'], 'the top-level runtime'), /elixir@1\.18 runs on erlang/);
    assertNeedsListed(['java@21', 'maven@3', 'gradle@9', 'erlang@28', 'elixir@1.18'], 'x');
    const image = await resolveImageRuntimes(['maven@3.10.3'], undefined);
    const maven = image.get('maven@3.10.3')!;
    assert.deepEqual(Object.keys(maven.downloads).sort(), ['amd64', 'arm64']);
    assert.equal(maven.downloads.amd64![0]!.checksum!.algorithm, 'sha512');
    assert.deepEqual(maven.env.env, { MAVEN_HOME: '/opt/portler/runtimes/maven/3.10.3' });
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
    // A Linux image list that is not this machine's own, kept from before 21.0.9 came out. This machine's own list
    // picks the version, so on Linux arm64 the stale list is the x64 one.
    const [cpu, image] = process.platform === 'linux' && process.arch === 'arm64' ? ['x86_64', 'amd64'] as const : ['aarch64', 'arm64'] as const;
    const url = `https://mise-java.jdx.dev/jvm/ga/linux/${cpu}.json`;
    await fs.mkdir(path.join(globalDir, 'runtimes', 'java'), { recursive: true });
    await fs.writeFile(path.join(globalDir, 'runtimes', 'java', `index-${fnv1aBase36(rewriteUrl(url))}.json`), JSON.stringify([jdk('21.0.8+9', cpu)]));
    const java = (await resolveImageRuntimes(['java@21'], undefined)).get('java@21')!;
    assert.equal(java.version, 'temurin-21.0.9+10');
    assert.deepEqual(Object.keys(java.downloads).sort(), ['amd64', 'arm64']);
    assert.equal(java.downloads[image]![0]!.url, `https://example.test/jdk-21.0.9+10-${cpu}.tar.gz`);
    // Releases of all vendors sort by vendor first, so none of them is named as the newest for java@99.
    await assert.rejects(planVersion('java', '99', LINUX_X64), (error: Error) => /no java release matches java@99; java versions are/.test(error.message));
  });
});

// macOS tar adds `._` entries for extended attributes, a second top entry beside the archive's folder.
const NO_MAC_METADATA = { ...process.env, COPYFILE_DISABLE: '1' };

describe('runtime tools: release files on GitHub, GitLab and Forgejo', () => {
  const sha = (body: Buffer | string) => createHash('sha256').update(body).digest('hex');

  it('picks the file for each machine by its name, and says when two fit', () => {
    const names = [
      'tool_1.2.3_checksums.txt',
      'tool-1.2.3-x86_64-unknown-linux-gnu.tar.gz',
      'tool-1.2.3-x86_64-unknown-linux-musl.tar.gz',
      'tool-1.2.3-aarch64-unknown-linux-gnu.tar.gz',
      'tool-1.2.3-armv7-unknown-linux-gnueabihf.tar.gz',
      'tool-1.2.3-x86_64-apple-darwin.tar.gz',
      'tool-1.2.3-aarch64-apple-darwin.tar.gz',
      'tool-1.2.3-x86_64-pc-windows-msvc.zip',
      'tool-1.2.3-x86_64-unknown-linux-gnu.tar.gz.sha256',
      'tool_1.2.3_amd64.deb',
    ];
    const files = names.map((name) => ({ name, url: `https://example.test/${name}` }));
    const pick = (target: RuntimeTarget) => pickFile(files, target)?.name;
    assert.equal(pick(LINUX_X64), 'tool-1.2.3-x86_64-unknown-linux-gnu.tar.gz');
    assert.equal(pick(MUSL_X64), 'tool-1.2.3-x86_64-unknown-linux-musl.tar.gz');
    assert.equal(pick(LINUX_ARM64), 'tool-1.2.3-aarch64-unknown-linux-gnu.tar.gz');
    assert.equal(pick(MAC_ARM64), 'tool-1.2.3-aarch64-apple-darwin.tar.gz');
    assert.equal(pick({ os: 'linux', arch: 'arm64', libc: 'musl' }), undefined, 'a glibc build does not run on musl');
    // A bare program, and a macOS build for both machines.
    const bare = ['jq-linux-amd64', 'jq-linux64', 'jq-linux-arm64', 'jq-macos-universal', 'jq-linux-i386'].map((name) => ({ name, url: `https://example.test/${name}` }));
    assert.equal(pickFile(bare, LINUX_X64)?.name, 'jq-linux-amd64');
    assert.equal(pickFile(bare, MAC_X64)?.name, 'jq-macos-universal');
    assert.equal(fileFormat('jq-linux-amd64'), 'file');
    assert.equal(programName('forgejo-runner-13.3.0-linux-amd64', 'runner'), 'forgejo-runner');
    assert.equal(programName('jq-linux-amd64', 'jq'), 'jq');
    assert.equal(programName('linux-amd64', 'tool'), 'tool');
    assert.equal(fileFormat('tool-1.2.3-linux-amd64'), 'file');
    for (const name of ['tool.tar.bz2', 'tool-linux-amd64.7z', 'tool-linux-amd64.minisig', 'tool-linux-amd64.sig']) assert.equal(fileFormat(name), undefined, name);
    // Names are read by their parts: the machine has to be named, and a name for another system is not this one's.
    const parts = (names: string[], target: RuntimeTarget, project = '') => pickFile(names.map((name) => ({ name, url: `https://example.test/${name}` })), target, project)?.name;
    assert.equal(parts(['tool-darwin.tar.gz'], MAC_ARM64), undefined, 'a Mac build without a machine may be Intel only');
    assert.equal(parts(['tool-macos-intel.tar.gz', 'tool-macos-apple-silicon.tar.gz'], MAC_X64), 'tool-macos-intel.tar.gz');
    assert.equal(parts(['tool-macos-intel.tar.gz', 'tool-macos-apple-silicon.tar.gz'], MAC_ARM64), 'tool-macos-apple-silicon.tar.gz');
    assert.equal(parts(['linuxkit-darwin-arm64.tar.gz'], LINUX_ARM64), undefined, 'linuxkit is no Linux build');
    assert.equal(parts(['linuxkit-darwin-arm64.tar.gz'], MAC_ARM64), 'linuxkit-darwin-arm64.tar.gz');
    assert.equal(parts(['tool-linux-armv7.tar.gz', 'tool-linux-arm.tar.gz', 'tool-x86-linux.tar.gz'], LINUX_X64), undefined);
    assert.equal(parts(['tool-linux-amd64.tar.gz', 'tool-linux-amd64-static.tar.gz'], MUSL_X64), 'tool-linux-amd64-static.tar.gz');
    assert.equal(parts(['tool-linux-amd64.tar.gz'], MUSL_X64), 'tool-linux-amd64.tar.gz', 'most unnamed builds are static Go programs');
    const same = ['jq-macos-amd64', 'jq-osx-amd64'].map((name) => ({ name, url: `https://example.test/${name}`, digest: `sha256:${sum('a')}` }));
    assert.equal(pickFile(same, MAC_X64)?.name, 'jq-macos-amd64', 'the same file under two names');
    assert.throws(() => pickFile([same[0]!, { ...same[1]!, digest: `sha256:${sum('b')}` }], MAC_X64), /more than one file/);
    assert.equal(parts(['yq_linux_amd64.tar.gz', 'yq_linux_amd64', 'yq_linux_arm64.tar.gz'], LINUX_X64), 'yq_linux_amd64', 'the same program bare is named, packed not');
    assert.equal(parts(['sops-v3.9.0.linux.amd64', 'sops-v3.9.0.linux.arm64', 'sops-v3.9.0.darwin.amd64'], LINUX_ARM64), 'sops-v3.9.0.linux.arm64');
    assert.equal(programName('sops-v3.9.0.linux.amd64', 'sops'), 'sops');
    assert.equal(parts(['t-linux-x86_64', 't-linux-x86_64_v3', 't-linux-amd64-debug'], LINUX_X64, 't'), 't-linux-x86_64', 'the fewest extra words');
    const mise = ['mise-v1-linux-x64.tar.xz', 'mise-v1-linux-x64.zip', 'mise-v1-linux-x64.tar.gz', 'tool-1.0.0-linux-x64-fips.tar.gz'];
    assert.equal(pickFile(mise.map((name) => ({ name, url: `https://example.test/${name}` })), LINUX_X64, 'mise')?.name, 'mise-v1-linux-x64.tar.gz', 'tar.gz before tar.xz before zip, the extension is no extra word');
    assert.throws(() => parts(['a-linux-amd64.tar.gz', 'a-tools-linux-amd64.tar.gz'], LINUX_X64), /more than one file/, 'other programs than the project\'s stay a tie');
    // DuckDB: the CLI, not a library; `static` starting a name is not a static build.
    const duck = ['libduckdb-linux-amd64.zip', 'static-libs-linux-amd64.zip', 'duckdb_cli-linux-amd64.zip', 'duckdb_cli-linux-amd64-musl.zip'];
    const duckOn = (target: RuntimeTarget) => pickFile(duck.map((name) => ({ name, url: `https://example.test/${name}` })), target, 'duckdb')?.name;
    assert.equal(duckOn(LINUX_X64), 'duckdb_cli-linux-amd64.zip');
    assert.equal(duckOn(MUSL_X64), 'duckdb_cli-linux-amd64-musl.zip');
    assert.equal(parts(['duckdb-cli-linux-amd64.tar.gz', 'duckdb-static-libs-linux-amd64.tar.gz'], MUSL_X64, 'duckdb'), 'duckdb-cli-linux-amd64.tar.gz', 'static libraries are no static build');
    const duck14 = ['duckdb_cli-osx-universal.zip', 'static-libs-osx-amd64.zip', 'static-libs-osx-arm64.zip', 'libduckdb-osx-universal.zip'];
    assert.equal(parts(duck14, MAC_X64, 'duckdb'), 'duckdb_cli-osx-universal.zip', 'a library never, even for the named machine');
    assert.equal(parts(duck14, MAC_ARM64, 'duckdb'), 'duckdb_cli-osx-universal.zip');
    assert.throws(() => parts(['a-linux-amd64.zip', 'b-linux-amd64.tar.gz'], LINUX_X64, 'test'), /more than one file/, 'the format does not choose between programs');
    assert.equal(parts(['sticky-linux-x86_64-glibc2.17', 'sticky-linux-x86_64-musl'], MUSL_X64, 'sticky'), 'sticky-linux-x86_64-musl');
    assert.equal(parts(['sticky-linux-x86_64-glibc2.17'], MUSL_X64, 'sticky'), undefined, 'a versioned glibc is glibc');
    assert.equal(parts(['serve-static-linux-amd64.tar.gz', 'serve-static-linux-amd64-musl.tar.xz'], MUSL_X64, 'serve-static'), 'serve-static-linux-amd64-musl.tar.xz');
    assert.equal(parts(['example-aarch64-apple-tvos.tar.gz', 'example-macos-universal.tar.gz'], MAC_ARM64, 'example'), 'example-macos-universal.tar.gz');
    assert.equal(parts(['universaltool-macos.zip'], MAC_ARM64, 'universaltool'), undefined, 'universal in the name is no machine');
    // Musl builds that do not say linux.
    const wasm = ['wasmtime-v48.0.11-x86_64-linux.tar.xz', 'wasmtime-v48.0.11-x86_64-musl.tar.xz', 'wasmtime-v48.0.11-x86_64-macos.tar.xz'];
    assert.equal(parts(wasm, MUSL_X64, 'wasmtime'), wasm[1]);
    assert.equal(parts(wasm, LINUX_X64, 'wasmtime'), wasm[0]);
    assert.equal(parts(wasm, MAC_X64, 'wasmtime'), wasm[2]);
    assert.equal(parts(['pkl-linux-amd64', 'pkl-alpine-linux-amd64'], MUSL_X64, 'pkl'), 'pkl-alpine-linux-amd64');
    assert.equal(parts(['pnpm-linux-x64', 'pnpm-linuxstatic-x64'], MUSL_X64, 'pnpm'), 'pnpm-linuxstatic-x64');
    assert.equal(programName('pnpm-linuxstatic-x64', 'x'), 'pnpm');
    assert.equal(parts(['tilt.0.38.0.linux.x86_64.tar.gz', 'tilt.0.38.0.linux-alpine.x86_64.tar.gz'], LINUX_X64, 'tilt'), 'tilt.0.38.0.linux.x86_64.tar.gz');
    assert.equal(parts(['tool-x86_64-unknown-linux-gnu2.17.tar.gz'], MUSL_X64, 'tool'), undefined);
    assert.equal(parts(['formatfirst-linux-amd64', 'formatfirst-plugins-linux-amd64.tar.gz'], LINUX_X64, 'formatfirst'), 'formatfirst-linux-amd64', 'its own program before an archive');
    assert.equal(programName('websocat.x86_64-unknown-linux-musl', 'x'), 'websocat');
    assert.equal(parts(['tilt.0.38.0.mac.arm64.tar.gz', 'tilt.0.38.0.linux.arm64.tar.gz'], MAC_ARM64, 'tilt'), 'tilt.0.38.0.mac.arm64.tar.gz');
    assert.equal(parts(['t_Darwin_all.tar.gz', 't_Linux_x86_64.tar.gz'], MAC_X64, 't'), 't_Darwin_all.tar.gz');
    assert.equal(parts(['t-macos-universal2.tar.gz'], MAC_ARM64, 't'), 't-macos-universal2.tar.gz');
    assert.equal(parts(['alpine-tool-darwin-arm64.tar.gz', 'alpine-tool-linux-arm64.tar.gz'], MAC_ARM64, 'alpine-tool'), 'alpine-tool-darwin-arm64.tar.gz', 'a project named alpine is no Linux build');
    assert.equal(parts(['alpine-tool-linux-arm64.tar.gz', 'alpine-tool-linux-arm64-musl.tar.gz'], LINUX_ARM64, 'alpine-tool'), 'alpine-tool-linux-arm64.tar.gz');
    assert.equal(parts(['websocat.aarch64-unknown-linux-musl', 'websocat_max.aarch64-unknown-linux-musl'], LINUX_ARM64, 'websocat'), 'websocat.aarch64-unknown-linux-musl');
    for (const name of ['t-aarch64-unknown-linux-ohos.tar.gz', 't-x86_64-unknown-linux-gnux32.tar.gz', 't-x86_64-unknown-linux-uclibc.tar.gz', 't-mips64-unknown-linux-muslabi64.tar.gz']) {
      assert.equal(parts([name], { os: 'linux', arch: name.includes('aarch64') ? 'arm64' : 'x64', libc: 'musl' }), undefined, name);
    }
    assert.equal(pickFile(['mytool-linux-amd64.tar.gz', 'helper-linux-amd64.tar.gz'].map((name) => ({ name, url: `https://example.test/${name}` })), LINUX_X64, 'MyTool')?.name, 'mytool-linux-amd64.tar.gz');
    assert.equal(parts(['helios-linux-amd64.tar.gz'], LINUX_X64), 'helios-linux-amd64.tar.gz', 'not iOS');
    const sws = ['static-web-server-v2-x86_64-unknown-linux-gnu.tar.gz', 'static-web-server-v2-x86_64-unknown-linux-musl.tar.gz'];
    assert.equal(parts(sws, LINUX_X64), sws[0], '"static" in the project name is not a static build');
    assert.equal(parts(sws, MUSL_X64), sws[1]);
    const fips = [...sws, 'static-web-server-v2-x86_64-unknown-linux-gnu-fips.tar.gz', 'static-web-server-v2-x86_64-unknown-linux-musl-fips.tar.gz'];
    assert.equal(parts(fips, LINUX_X64, 'static-web-server'), sws[0], 'its own program, without the extra fips word');
    assert.equal(parts(fips, MUSL_X64, 'static-web-server'), sws[1]);
    // The project's own program, then the fewest extra words.
    const own = (names: string[], project: string) => pickFile(names.map((name) => ({ name, url: `https://example.test/${name}` })), LINUX_X64, project)?.name;
    assert.equal(own(['denort-x86_64-unknown-linux-gnu.zip', 'deno-x86_64-unknown-linux-gnu.zip', 'libdenort-x86_64-unknown-linux-gnu.zip'], 'deno'), 'deno-x86_64-unknown-linux-gnu.zip');
    assert.equal(own(['cosign-linux-pivkey-pkcs11key-amd64', 'cosign-linux-amd64'], 'cosign'), 'cosign-linux-amd64');
    const two = ['a-linux-amd64.tar.gz', 'b-linux-amd64.tar.gz'].map((name) => ({ name, url: `https://example.test/${name}` }));
    assert.throws(() => pickFile(two, LINUX_X64), /more than one file fits this machine: a-linux-amd64\.tar\.gz, b-linux-amd64\.tar\.gz/);
    assert.equal(tagVersion('v1.2.3'), '1.2.3');
    assert.equal(tagVersion('jq-1.7.1'), '1.7.1');
    assert.equal(tagVersion('nightly'), undefined);
    assert.equal(tagVersion('v1.2.3+build.4'), '1.2.3', 'build metadata says nothing about order');
    for (const [tag, version] of [['sqlite3-3.45.0', '3.45.0'], ['k9s-v0.32.5', '0.32.5'], ['oauth2-proxy-v7.6.0', '7.6.0'], ['v1.2.3-4', '1.2.3-4'], ['pkg@1.2.3', '1.2.3'], ['v1.2.3-rc-1', '1.2.3-rc-1'], ['cli/v1.2.3', '1.2.3'], ['v2ray-1.2.3', '1.2.3']]) {
      assert.equal(tagVersion(tag!), version, tag);
    }
    for (const tag of ['2024-01-15', 'nightly-2024-05-01', '1.2.3_1', 'v25.05.1-0-1', 'RELEASE.2025-04-22T22-12-26Z']) assert.equal(tagVersion(tag), undefined, tag);
    assert.equal(tagVersion('v1.2.3-1.beta-2'), '1.2.3-1.beta-2', 'not 2');
    assert.equal(programName('acme-build.linux.amd64', 'x'), 'acme-build');
    assert.equal(programName('my_tool_linux_amd64', 'x'), 'my_tool', 'its own separators');
  });

  it('installs a GitHub release checked by GitHub\'s digest: its only folder is the install, bin and top on PATH', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-forge-'));
    try {
      await fs.mkdir(path.join(dir, 'tool-1.2.3', 'bin'), { recursive: true });
      await fs.writeFile(path.join(dir, 'tool-1.2.3', 'bin', 'tool'), '#!/bin/sh\necho tool\n', { mode: 0o755 });
      execFileSync('tar', ['-cf', path.join(dir, 'a.tar'), '-C', dir, 'tool-1.2.3'], { env: NO_MAC_METADATA });
      const archive = gzipSync(await fs.readFile(path.join(dir, 'a.tar')));
      const asset = 'https://github.com/acme/tool/releases/download/v1.2.3/tool-1.2.3-linux-amd64.tar.gz';
      serve(asset, archive);
      const list = JSON.stringify([
        { tag_name: 'v1.3.0-rc.1', prerelease: true, assets: [] },
        { tag_name: 'v1.2.3', assets: [{ name: 'tool-1.2.3-linux-amd64.tar.gz', browser_download_url: asset, digest: `sha256:${sha(archive)}` }] },
        { tag_name: 'v1.1.0', draft: true, assets: [] },
      ]);
      serve('https://api.github.com/repos/acme/tool/releases?per_page=100', list);
      const forge = runtimeTool('github:acme/tool');
      assert.equal(forge.indexUrl(LINUX_X64), 'https://api.github.com/repos/acme/tool/releases?per_page=100');
      assert.deepEqual(forge.parseIndex(list).map((entry) => entry.version), ['1.2.3'], 'no drafts or prereleases');
      const plan = await planVersion('github:acme/tool', '1', LINUX_X64);
      assert.equal(plan.version, '1.2.3');
      const installed = await installRelease(forge, plan.release!, LINUX_X64);
      assert.equal(installed, path.join(globalDir, 'runtimes', 'github', 'acme', 'tool', '1.2.3-linux-x64'), 'no ":" in the folder, which goes on PATH');
      assert.equal(execFileSync(path.join(installed, 'bin', 'tool'), { encoding: 'utf8' }), 'tool\n');
      assert.deepEqual(forge.env(installed).paths, [`${installed}/bin`, installed]);
      assert.deepEqual(forge.osv?.('1.2.3'), [{ ecosystem: 'GIT', name: 'https://github.com/acme/tool', version: '1.2.3', tag: 'v1.2.3' }]);
      assert.equal(forge.endOfLife, undefined, 'endoflife.date: not covered');
      assert.equal((await planVersion('github:acme/tool', '1.2.3', LINUX_X64)).release, undefined, 'an installed exact version needs no list');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('names the files of a forge release when none of them names this machine', async () => {
    const assets = (tag: string, names: string[]) => names.map((name) => ({ name, browser_download_url: `https://github.com/acme/plain/releases/download/${tag}/${name}`, digest: `sha256:${'a'.repeat(64)}` }));
    serve('https://api.github.com/repos/acme/plain/releases?per_page=100', JSON.stringify([
      { tag_name: '3.29.1', assets: assets('3.29.1', ['plain', 'plain.sigstore', 'checksums.txt']) },
      { tag_name: '3.28.2', assets: assets('3.28.2', ['plain-3.28.2.dmg']) },
      { tag_name: '3.28.1', assets: assets('3.28.1', ['plain-linux-amd64']) },
    ]));
    await assert.rejects(planVersion('github:acme/plain', '3.29', LINUX_X64), /^Error: github:acme\/plain 3\.29\.1 \(github:acme\/plain@3\.29\) has no download for linux-x64: none of its files \(plain, plain\.sigstore\) is an archive or program for linux x64 by its name; the newest 3 with one is 3\.28\.1 \(github:acme\/plain@3\)$/);
    await assert.rejects(planVersion('github:acme/plain', '3.28.2', LINUX_X64), /: none of its files \(plain-3\.28\.2\.dmg\) is an archive or program for linux x64 by its name; the newest 3\.28 with one is 3\.28\.1 \(github:acme\/plain@3\.28\)$/);
  });

  it('installs a bare program from Codeberg checked by the release\'s checksum list, and refuses a file without one', async () => {
    const program = Buffer.from('#!/bin/sh\necho hi\n');
    const base = 'https://codeberg.org/acme/hi/releases/download/2.0.0';
    serve(`${base}/hi-linux-amd64`, program);
    serve(`${base}/SHA256SUMS`, `${sha(program)}  hi-linux-amd64\n`);
    const list = JSON.stringify([
      {
        tag_name: '2.0.0',
        assets: [
          { name: 'hi-linux-amd64', browser_download_url: `${base}/hi-linux-amd64` },
          { name: 'hi-linux-arm64', browser_download_url: `${base}/hi-linux-arm64` },
          { name: 'SHA256SUMS', browser_download_url: `${base}/SHA256SUMS` },
        ],
      },
    ]);
    const forge = runtimeTool('forgejo:acme/hi');
    assert.equal(forge.indexUrl(LINUX_X64), 'https://codeberg.org/api/v1/repos/acme/hi/releases?limit=50');
    const [release] = forge.parseIndex(list);
    const installed = await installRelease(forge, release!, LINUX_X64);
    assert.equal(execFileSync(path.join(installed, 'hi'), { encoding: 'utf8' }), 'hi\n', 'named as the file, without its system and machine');
    await assert.rejects(release!.artifacts(LINUX_ARM64), /hi-linux-arm64 has no checksum/);
  });

  it('takes a checksum only from a line naming the file, or from a file\'s own .sha256 that holds nothing else', async () => {
    const base = 'https://codeberg.org/acme/sums/releases/download/1.0.0';
    const asset = (name: string) => ({ name, browser_download_url: `${base}/${name}` });
    serve(`${base}/a-linux-amd64.tar.gz.sha256`, `${sum('1')}  other-linux-amd64.tar.gz\n`);
    serve(`${base}/b-linux-amd64.tar.gz.sha256`, `${sum('2')}\n`);
    serve(`${base}/checksums.sha256`, `${sum('3')}  c-linux-amd64.tar.gz\n`);
    const forge = runtimeTool('forgejo:acme/sums');
    const files = (name: string, ...lists: string[]) =>
      forge.parseIndex(JSON.stringify([{ tag_name: '1.0.0', assets: [asset(name), ...lists.map(asset)] }]))[0]!.artifacts(LINUX_X64);
    await assert.rejects(files('a-linux-amd64.tar.gz', 'a-linux-amd64.tar.gz.sha256'), /has no checksum/, 'a line for another file');
    assert.equal((await files('b-linux-amd64.tar.gz', 'b-linux-amd64.tar.gz.sha256'))[0]!.checksum!.hex, sum('2'));
    assert.equal((await files('c-linux-amd64.tar.gz', 'checksums.sha256'))[0]!.checksum!.hex, sum('3'), 'a list in .sha256 form');
    serve(`${base}/sha256.txt`, `${sum('4')}  ./d-linux-amd64.tar.gz\n`);
    assert.equal((await files('d-linux-amd64.tar.gz', 'sha256.txt'))[0]!.checksum!.hex, sum('4'), 'a name with ./ in front');
    serve(`${base}/SHA256SUMS`, `${sum('5')}  e-linux-amd64.tar.gz\n`);
    // e-darwin-arm64.tar.gz.sha256 and f-darwin-arm64.sha256 are not served: they belong to other files (even one not
    // in the release) and are not read.
    assert.equal((await files('e-linux-amd64.tar.gz', 'e-darwin-arm64.tar.gz', 'e-darwin-arm64.tar.gz.sha256', 'f-darwin-arm64.sha256', 'SHA256SUMS'))[0]!.checksum!.hex, sum('5'));
  });

  it('takes one file under two names when the release\'s checksum file gives both one sum, and lock names a machine it leaves out', async () => {
    const base = 'https://codeberg.org/acme/twins/releases/download/1.7.1';
    const names = ['twins-linux-amd64', 'twins-macos-amd64', 'twins-osx-amd64', 'twins-macos-arm64', 'twins-osx-arm64'];
    serve('https://codeberg.org/api/v1/repos/acme/twins/releases?limit=50', JSON.stringify([
      { tag_name: 'twins-1.7.1', assets: [...names, 'sha256sum.txt'].map((name) => ({ name, browser_download_url: `${base}/${name}` })) },
    ]));
    serve(`${base}/sha256sum.txt`, [
      `${sum('1')}  twins-linux-amd64`, `${sum('2')}  twins-macos-amd64`, `${sum('2')}  twins-osx-amd64`,
      `${sum('3')}  twins-macos-arm64`, `${sum('4')}  twins-osx-arm64`, '',
    ].join('\n'));
    const leftOut: string[] = [];
    const locked = await lockEntry('forgejo:acme/twins@1.7', undefined, (machine, reason) => leftOut.push(`${machine}: ${reason}`));
    assert.deepEqual(locked.downloads!['darwin-x64'], [{ url: `${base}/twins-macos-amd64`, algorithm: 'sha256', checksum: sum('2') }]);
    assert.equal(locked.downloads!['darwin-arm64'], undefined, 'two different files fit');
    assert.deepEqual(leftOut, ['darwin-arm64: forgejo:acme/twins 1.7.1: more than one file fits this machine: twins-macos-arm64, twins-osx-arm64']);
  });

  it('never takes tied files for one when their checksum list cannot be read or they share a name', async () => {
    const forge = runtimeTool('forgejo:acme/unread');
    const base = 'https://codeberg.org/acme/unread/releases/download/1.0.0';
    const tied = (names: string[], urls = names.map((name) => `${base}/${name}`)) => forge.parseIndex(JSON.stringify([
      { tag_name: '1.0.0', assets: [...names.map((name, index) => ({ name, browser_download_url: urls[index] })), { name: 'sha256sum.txt', browser_download_url: `${base}/sha256sum.txt` }] },
    ]))[0]!.artifacts(MAC_X64);
    await assert.rejects(tied(['t-macos-amd64', 't-osx-amd64']), (error: Error) => !/more than one file/.test(error.message), 'a list that cannot be read is not a tie');
    serve(`${base}/sha256sum.txt`, `${sum('7')}  t-macos-amd64\n`);
    await assert.rejects(tied(['t-macos-amd64', 't-macos-amd64'], [`${base}/a/t-macos-amd64`, `${base}/b/t-macos-amd64`]), /more than one file fits/, 'one line for two files of one name');
  });

  it('unpacks the one folder of an archive as the install, and checks its links where they end up', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-forge-'));
    try {
      await fs.mkdir(path.join(dir, 'tool-2.0.0', 'bin'), { recursive: true });
      await fs.writeFile(path.join(dir, 'tool-2.0.0', 'bin', 'tool'), 'x', { mode: 0o755 });
      // Inside the archive's folder, but outside the install once that folder is the install.
      await fs.symlink('../tool-2.0.0/bin/tool', path.join(dir, 'tool-2.0.0', 'tool'));
      execFileSync('tar', ['-cf', path.join(dir, 'a.tar'), '-C', dir, 'tool-2.0.0'], { env: NO_MAC_METADATA });
      const archive = gzipSync(await fs.readFile(path.join(dir, 'a.tar')));
      const url = 'https://github.com/acme/links/releases/download/v2.0.0/tool-2.0.0-linux-amd64.tar.gz';
      serve(url, archive);
      const list = JSON.stringify([{ tag_name: 'v2.0.0', assets: [{ name: 'tool-2.0.0-linux-amd64.tar.gz', browser_download_url: url, digest: `sha256:${sha(archive)}` }] }]);
      const forge = runtimeTool('github:acme/links');
      await assert.rejects(installRelease(forge, forge.parseIndex(list)[0]!, LINUX_X64), /link pointing outside its folder/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('reads GitLab\'s releases and a forge on its own host, and only takes names it understands', async () => {
    const gitlab = runtimeTool('gitlab:group/sub/tool');
    assert.equal(gitlab.indexUrl(LINUX_X64), 'https://gitlab.com/api/v4/projects/group%2Fsub%2Ftool/releases?per_page=100');
    const list = JSON.stringify([
      { tag_name: 'v3.0.0', upcoming_release: true, assets: { links: [] } },
      {
        tag_name: 'v2.1.0',
        assets: { links: [{ name: 'Linux (64 bit)', url: 'https://gitlab.com/x', direct_asset_url: 'https://gitlab.com/group/sub/tool/-/releases/v2.1.0/downloads/tool-linux-x86_64.tar.gz' }] },
      },
    ]);
    const releases = gitlab.parseIndex(list);
    assert.deepEqual(releases.map((entry) => entry.version), ['2.1.0']);
    assert.equal(releases[0]!.has(LINUX_X64), true, 'a link is named by the end of its URL, not its free-text name');
    assert.equal(runtimeTool('forgejo:git.example.com/acme/tool').indexUrl(LINUX_X64), 'https://git.example.com/api/v1/repos/acme/tool/releases?limit=50');
    assert.equal(runtimeTool('gitlab:my.group/project').indexUrl(LINUX_X64), 'https://gitlab.com/api/v4/projects/my.group%2Fproject/releases?per_page=100');
    assert.equal(runtimeTool('forgejo:git.example.com/tool').indexUrl(LINUX_X64), 'https://codeberg.org/api/v1/repos/git.example.com/tool/releases?limit=50', 'a host needs a project after it');
    for (const name of ['github:acme', 'github:a/b/c', 'github:../b', 'gitlab:', 'npm:left-pad', 'forgejo:git.example.com/../tool', 'gitlab:a/./b', 'forgejo:-x.y/a/b/c', 'forgejo:../a/b', 'forgejo:a..b/x/y']) {
      assert.equal(findTool(name), undefined, name);
    }
  });
});
