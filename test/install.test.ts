/** install.sh against a release folder on disk (PORTLER_RELEASES_URL=file://…), with a shell script as the binary. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

const installScript = path.resolve(import.meta.dirname, '..', 'install.sh');
const targets = ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64'];

interface Sandbox {
  root: string;
  releases: string;
  home: string;
  binDir: string;
}

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function sandbox(): Sandbox {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'portler-install-')));
  cleanup.push(root);
  const box = { root, releases: path.join(root, 'releases'), home: path.join(root, 'home'), binDir: path.join(root, 'home', '.local', 'bin') };
  for (const dir of [box.releases, box.home]) fs.mkdirSync(dir);
  return box;
}

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Writes a release like GitHub serves it: download/v<version>/, and latest/download/ for the newest one. The same
 * shell script stands in for the binary of every target. */
function publish(releases: string, version: string, options: { latest?: boolean; binary?: string } = {}): string[] {
  const stage = fs.mkdtempSync(path.join(path.dirname(releases), 'stage-'));
  fs.writeFileSync(path.join(stage, 'portler'), options.binary ?? `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  const dirs = [path.join(releases, 'download', `v${version}`), ...(options.latest ? [path.join(releases, 'latest', 'download')] : [])];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
    const sums = targets.map((target) => {
      const archive = `portler-${target}.tar.gz`;
      execFileSync('tar', ['-czf', path.join(dir, archive), '-C', stage, 'portler']);
      return `${sha256(path.join(dir, archive))}  ${archive}\n`;
    });
    fs.writeFileSync(path.join(dir, 'SHA256SUMS'), sums.join(''));
  }
  return dirs;
}

function rewriteSums(dir: string, change: (line: string) => string[]): void {
  const file = path.join(dir, 'SHA256SUMS');
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n').flatMap(change);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
}

function install(box: Sandbox, env: Record<string, string> = {}, command: string[] = [installScript]): SpawnSyncReturns<string> {
  return spawnSync('/bin/sh', command, {
    cwd: box.root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: box.home, PORTLER_RELEASES_URL: `file://${box.releases}`, ...env },
  });
}

function installedVersion(box: Sandbox, binDir = box.binDir): string {
  return execFileSync(path.join(binDir, 'portler'), ['--version'], { encoding: 'utf8' }).trim();
}

const hasCurl = spawnSync('curl', ['--version']).status === 0;

describe('install.sh', { skip: hasCurl ? false : 'needs curl for file:// downloads' }, () => {
  it('installs the latest release into ~/.local/bin and leaves no other file behind', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const result = install(box);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Installed portler 1\.2\.3 to .*\/home\/\.local\/bin\/portler/);
    assert.equal(installedVersion(box), '1.2.3');
    assert.equal(fs.statSync(path.join(box.binDir, 'portler')).mode & 0o777, 0o755);
    assert.deepEqual(fs.readdirSync(box.binDir), ['portler']);
  });

  it('installs the version PORTLER_VERSION names, with or without the v', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3');
    publish(box.releases, '1.3.0', { latest: true });
    assert.equal(install(box, { PORTLER_VERSION: '1.2.3' }).status, 0);
    assert.equal(installedVersion(box), '1.2.3');
    const other = path.join(box.root, 'other bin');
    assert.equal(install(box, { PORTLER_VERSION: 'v1.3.0', PORTLER_INSTALL_DIR: `${other}/` }).status, 0);
    assert.equal(installedVersion(box, other), '1.3.0');
  });

  it('keeps the installed binary when the download does not match SHA256SUMS', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    assert.equal(install(box).status, 0);
    const [, latest] = publish(box.releases, '1.3.0', { latest: true });
    rewriteSums(latest!, (line) => [line.replace(/^[0-9a-f]{8}/, '00000000')]);
    const result = install(box);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /checksum mismatch/);
    assert.equal(installedVersion(box), '1.2.3');
    assert.deepEqual(fs.readdirSync(box.binDir), ['portler']);
  });

  it('needs exactly one SHA256SUMS line that names the archive itself', () => {
    const cases: Record<string, (line: string) => string[]> = {
      'no line': (line) => [line.replace('  portler-', '  other-')],
      'two lines': (line) => [line, line],
      'a name that only ends with the archive name': (line) => [line.replace('  portler-', '  x-portler-')],
      'a name that only starts with the archive name': (line) => [`${line}.sig`],
      'the archive name as a third field': (line) => [line.replace('  portler-', '  x  portler-')],
    };
    for (const [name, change] of Object.entries(cases)) {
      const box = sandbox();
      const [, latest] = publish(box.releases, '1.2.3', { latest: true });
      rewriteSums(latest!, change);
      const result = install(box);
      assert.equal(result.status, 1, name);
      assert.match(result.stderr, /SHA256SUMS has no single entry/, name);
      assert.equal(fs.existsSync(path.join(box.binDir, 'portler')), false, name);
    }
  });

  it('accepts the binary-mode marker sha256sum --binary writes', () => {
    const box = sandbox();
    const [, latest] = publish(box.releases, '1.2.3', { latest: true });
    rewriteSums(latest!, (line) => [line.replace('  portler-', ' *portler-')]);
    assert.equal(install(box).status, 0);
    assert.equal(installedVersion(box), '1.2.3');
  });

  it('keeps the installed binary when a pinned release holds another version', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    assert.equal(install(box).status, 0);
    publish(box.releases, '1.3.0', { binary: '#!/bin/sh\necho 1.1.0\n' });
    const result = install(box, { PORTLER_VERSION: '1.3.0' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /the v1\.3\.0 download contains portler 1\.1\.0/);
    assert.equal(installedVersion(box), '1.2.3');
    assert.deepEqual(fs.readdirSync(box.binDir), ['portler']);
  });

  it('rejects a PORTLER_VERSION that is not a version before it downloads anything', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const ran = path.join(box.root, 'foreign-binary-ran');
    // Another repository's release, three folders up from releases/download/v1.2.3: curl resolves ".." in a URL.
    publish(path.join(box.root, 'foreign'), '1.2.3', { binary: `#!/bin/sh\ntouch '${ran}'\necho 1.2.3\n` });
    const versions = ['1.2.3/../../../foreign/download/v1.2.3', '../1.2.3', '1.2.3?x', '1.2.3#x', '1.2.3%2f..', 'latest', 'v', ' 1.2.3', '1.2.3\n', '-1.2.3', '1.2', '1x.2.3', '1.2.3.4', '1..2.3', '.1.2.3', '1.2.3.', '1.2.3-rc.1'];
    for (const version of versions) {
      const result = install(box, { PORTLER_VERSION: version });
      assert.equal(result.status, 1, JSON.stringify(version));
      assert.match(result.stderr, /PORTLER_VERSION/, JSON.stringify(version));
      assert.doesNotMatch(result.stdout, /Downloading/, JSON.stringify(version));
    }
    assert.equal(fs.existsSync(ran), false);
    assert.equal(fs.existsSync(path.join(box.binDir, 'portler')), false);
  });

  it('does not write through a symlink planted where it stages the binary', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    fs.mkdirSync(box.binDir, { recursive: true });
    const victim = path.join(box.root, 'victim');
    fs.writeFileSync(victim, 'keep me\n', { mode: 0o600 });
    // `exec` keeps the pid, so the link sits at the name a pid-based staging path would get.
    const plant = 'ln -s "$1" "$2/.portler.$$" && exec sh "$3"';
    const result = install(box, {}, ['-c', plant, 'sh', victim, box.binDir, installScript]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me\n');
    assert.equal(fs.statSync(victim).mode & 0o777, 0o600);
    assert.equal(fs.lstatSync(path.join(box.binDir, 'portler')).isFile(), true);
    assert.equal(installedVersion(box), '1.2.3');
  });

  it('downloads with curl only, over TLS 1.2 or newer, and follows redirects to https only', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const stubs = path.join(box.root, 'stubs');
    const log = path.join(box.root, 'curl.log');
    fs.mkdirSync(stubs);
    fs.writeFileSync(path.join(stubs, 'curl'), '#!/bin/sh\nprintf "%s\\n" "$*" >>"$CURL_LOG"\nexec "$REAL_CURL" "$@"\n', { mode: 0o755 });
    const realCurl = execFileSync('/bin/sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).trim();
    const result = install(box, { PATH: `${stubs}:${process.env.PATH}`, CURL_LOG: log, REAL_CURL: realCurl });
    assert.equal(result.status, 0, result.stderr);
    const calls = fs.readFileSync(log, 'utf8').trimEnd().split('\n');
    assert.equal(calls.length, 2);
    for (const call of calls) assert.match(call, /^-fsSL --proto =https,file --proto-redir =https --tlsv1\.2 -o /);

    // BusyBox wget does not check certificates, so a machine with only wget gets an error, not a download.
    const wgetRan = path.join(box.root, 'wget-ran');
    fs.rmSync(path.join(stubs, 'curl'));
    fs.writeFileSync(path.join(stubs, 'wget'), `#!/bin/sh\necho ran >'${wgetRan}'\n`, { mode: 0o755 });
    const withoutCurl = install(box, { PATH: stubs });
    assert.equal(withoutCurl.status, 1);
    assert.match(withoutCurl.stderr, /needs curl/);
    assert.equal(fs.existsSync(wgetRan), false);
  });

  it('takes a relative install folder, also one that starts with a dash, as a path', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const result = install(box, { PORTLER_INSTALL_DIR: '-bin' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`Installed portler 1.2.3 to ${box.root}/-bin/portler`), result.stdout);
    assert.ok(result.stdout.includes(`export PATH="${box.root}/-bin:$PATH"`), result.stdout);
    assert.equal(installedVersion(box, path.join(box.root, '-bin')), '1.2.3');
  });

  it('refuses a plain http mirror before it connects', () => {
    const box = sandbox();
    const result = install(box, { PORTLER_RELEASES_URL: 'http://127.0.0.1:9/releases' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /download failed/);
    assert.match(result.stderr, /Protocol "?http"? .*disabled/);
  });

  it('installs into a folder whose path holds a backslash', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const binDir = path.join(box.root, 'back\\slash');
    const result = install(box, { PORTLER_INSTALL_DIR: binDir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(installedVersion(box, binDir), '1.2.3');
  });

  it('stops when HOME is empty and no install folder is given', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const result = install(box, { HOME: '' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /HOME/);
    assert.doesNotMatch(result.stdout, /Downloading/);
  });

  it('replaces a symlink named portler instead of writing to its target', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    fs.mkdirSync(box.binDir, { recursive: true });
    const target = path.join(box.root, 'npm-portler.js');
    fs.writeFileSync(target, 'npm install\n');
    fs.symlinkSync(target, path.join(box.binDir, 'portler'));
    assert.equal(install(box).status, 0);
    assert.equal(fs.readFileSync(target, 'utf8'), 'npm install\n');
    assert.equal(fs.lstatSync(path.join(box.binDir, 'portler')).isFile(), true);
  });

  it('refuses to install over a directory named portler', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    fs.mkdirSync(path.join(box.binDir, 'portler'), { recursive: true });
    const result = install(box);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /is a directory/);
    assert.deepEqual(fs.readdirSync(path.join(box.binDir, 'portler')), []);
  });
});
