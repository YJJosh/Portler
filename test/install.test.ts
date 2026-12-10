/** install.sh against a release folder on disk (PORTLER_RELEASES_URL=file://…), with a shell script as the binary. */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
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
function publish(releases: string, version: string, options: { latest?: boolean; binary?: string; link?: string } = {}): string[] {
  const stage = fs.mkdtempSync(path.join(path.dirname(releases), 'stage-'));
  if (options.link) fs.symlinkSync(options.link, path.join(stage, 'portler'));
  else fs.writeFileSync(path.join(stage, 'portler'), options.binary ?? `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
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

  it('needs exactly one SHA256SUMS line that names the archive itself, with or without the sha256sum --binary marker', () => {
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
    const box = sandbox();
    const [, latest] = publish(box.releases, '1.2.3', { latest: true });
    rewriteSums(latest!, (line) => [line.replace('  portler-', ' *portler-')]);
    assert.equal(install(box).status, 0, 'the binary-mode marker');
    assert.equal(installedVersion(box), '1.2.3', 'the binary-mode marker');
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
    for (const call of calls) assert.match(call, /^-fsSL --proto =https,file --proto-redir =https --noproxy localhost,127\.0\.0\.1,::1 --tlsv1\.2 --connect-timeout 30 --speed-limit 1 --speed-time 60 -o /);
    // --noproxy replaces NO_PROXY in curl, so the user's list is kept next to this machine.
    const bypass = (env: Record<string, string>) => {
      fs.rmSync(log, { force: true });
      assert.equal(install(box, { PATH: `${stubs}:${process.env.PATH}`, CURL_LOG: log, REAL_CURL: realCurl, ...env }).status, 0);
      return /--noproxy (\S+)/.exec(fs.readFileSync(log, 'utf8'))?.[1];
    };
    assert.equal(bypass({ NO_PROXY: 'corp.example,.internal' }), 'localhost,127.0.0.1,::1,corp.example,.internal');
    assert.equal(bypass({ no_proxy: 'mirror.example', NO_PROXY: 'other.example' }), 'localhost,127.0.0.1,::1,mirror.example');
    assert.equal(bypass({ no_proxy: '*' }), '*');

    // BusyBox wget does not check certificates, so a machine with only wget gets an error, not a download.
    const wgetRan = path.join(box.root, 'wget-ran');
    fs.rmSync(path.join(stubs, 'curl'));
    fs.writeFileSync(path.join(stubs, 'wget'), `#!/bin/sh\necho ran >'${wgetRan}'\n`, { mode: 0o755 });
    const withoutCurl = install(box, { PATH: stubs });
    assert.equal(withoutCurl.status, 1);
    assert.match(withoutCurl.stderr, /needs curl/);
    assert.equal(fs.existsSync(wgetRan), false);
  });

  it('takes a relative install folder, also one that starts with a dash or holds a backslash, as a path', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const result = install(box, { PORTLER_INSTALL_DIR: '-bin' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`Installed portler 1.2.3 to ${box.root}/-bin/portler`), result.stdout);
    assert.ok(result.stdout.includes(`export PATH='${box.root}/-bin':"$PATH"`), result.stdout);
    assert.equal(installedVersion(box, path.join(box.root, '-bin')), '1.2.3');
    const backslash = path.join(box.root, 'back\\slash');
    const second = install(box, { PORTLER_INSTALL_DIR: backslash });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(installedVersion(box, backslash), '1.2.3');
  });

  it('refuses a plain http mirror on another machine before it connects', () => {
    const box = sandbox();
    for (const url of ['http://example.com/releases', 'http://localhost.example.com/releases', 'http://localhost:80@example.com/releases', 'http://127.0.0.1#@example.com/', 'http://[::1]x/', '-K']) {
      const result = install(box, { PORTLER_RELEASES_URL: url });
      assert.equal(result.status, 1, url);
      assert.match(result.stderr, /PORTLER_RELEASES_URL must start with https:\/\//, url);
    }
  });

  it('installs from a plain http mirror on this machine, never through a proxy, and follows its redirect to https only', async () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const server = http.createServer((request, response) => {
      if (request.url === '/moved/releases/latest/download/SHA256SUMS') return response.writeHead(302, { location: 'http://127.0.0.1:9/x' }).end();
      const file = path.join(box.releases, decodeURIComponent(new URL(request.url!, 'http://x').pathname).replace(/^\/releases\//, ''));
      if (!file.startsWith(`${box.releases}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return response.writeHead(404).end();
      response.writeHead(200).end(fs.readFileSync(file));
    });
    server.on('connection', (socket) => socket.on('error', () => undefined));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/releases`;
      const run = async (releases: string) => {
        // A proxy that answers nothing: a request through it fails.
        const proxy = { http_proxy: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9' };
        const child = spawn('/bin/sh', [installScript], { cwd: box.root, env: { PATH: process.env.PATH ?? '', HOME: box.home, PORTLER_RELEASES_URL: releases, ...proxy } });
        let stderr = '';
        child.stderr.on('data', (chunk) => (stderr += chunk));
        return { status: await new Promise<number | null>((resolve) => child.on('close', resolve)), stderr };
      };
      const direct = await run(url);
      assert.equal(direct.status, 0, direct.stderr);
      assert.equal(installedVersion(box), '1.2.3');
      const moved = await run(url.replace('/releases', '/moved/releases'));
      assert.equal(moved.status, 1, 'a redirect to plain http is refused');
    } finally {
      server.close();
    }
  });

  it('installs the newest download/v<version>/ of a folder without latest/download/, by number', () => {
    const box = sandbox();
    for (const version of ['1.9.0', '1.10.0', '1.2.3']) publish(box.releases, version);
    fs.mkdirSync(path.join(box.releases, 'download', 'vnext'));
    fs.writeFileSync(path.join(box.releases, 'download', 'v9.0.0'), 'a file, not a release');
    const result = install(box);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Downloading portler v1\.10\.0 /);
    assert.equal(installedVersion(box), '1.10.0');
    assert.equal(install(box, { PORTLER_RELEASES_URL: `file://localhost${box.releases}` }).status, 0, 'file://localhost/ is this machine');
    const empty = sandbox();
    fs.mkdirSync(path.join(empty.releases, 'download'));
    const none = install(empty);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /has no latest\/download\/ and no download\/v<version>\/ folder; set PORTLER_VERSION/);
  });

  it('takes a mirror URL with a trailing slash, and SHA256SUMS with Windows line ends and uppercase hex', () => {
    const box = sandbox();
    const latest = publish(box.releases, '1.2.3', { latest: true }).at(-1)!;
    rewriteSums(latest, (line) => [`${line.slice(0, 64).toUpperCase()}${line.slice(64)}\r`]);
    const result = install(box, { PORTLER_RELEASES_URL: `file://${box.releases}/` });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(installedVersion(box), '1.2.3');
  });

  it('refuses an archive whose portler is a link, and a latest binary that prints no version', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true, link: '/bin/sh' });
    const linked = install(box);
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /the portler in portler-[a-z0-9-]+\.tar\.gz is not a regular file/);
    assert.equal(fs.existsSync(path.join(box.binDir, 'portler')), false);

    publish(box.releases, '1.2.4', { latest: true, binary: '#!/bin/sh\nprintf "\\033[31mFAKE\\n"\n' });
    const fake = install(box);
    assert.equal(fake.status, 1);
    assert.match(fake.stderr, /did not print a version/);
    assert.doesNotMatch(fake.stdout + fake.stderr, /\x1b|FAKE/);
    assert.equal(fs.existsSync(path.join(box.binDir, 'portler')), false);
  });

  it('stops when HOME is empty and no install folder is given', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const result = install(box, { HOME: '' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /HOME/);
    assert.doesNotMatch(result.stdout, /Downloading/);
  });

  it('refuses to replace a symlink named portler, before it downloads', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    fs.mkdirSync(box.binDir, { recursive: true });
    const target = path.join(box.root, 'npm-portler.js');
    fs.writeFileSync(target, 'npm install\n');
    fs.symlinkSync(target, path.join(box.binDir, 'portler'));
    const result = install(box);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /portler is a link \(an npm install\?\)/);
    assert.doesNotMatch(result.stdout, /Downloading/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'npm install\n');
    assert.equal(fs.lstatSync(path.join(box.binDir, 'portler')).isSymbolicLink(), true);
  });

  it('refuses to install into a HOME another user owns as root under sudo or doas, unless PORTLER_INSTALL_DIR is set', { skip: process.getuid?.() === 0 ? 'runs as root, so it owns every HOME' : false }, () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const stubs = path.join(box.root, 'stubs');
    fs.mkdirSync(stubs);
    fs.writeFileSync(path.join(stubs, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
    // `/` belongs to root, so to someone other than this user.
    const asRoot = { PATH: `${stubs}:${process.env.PATH}`, HOME: '/' };
    for (const env of [{ SUDO_USER: 'me' }, { DOAS_USER: 'me' }] as Array<Record<string, string>>) {
      const result = install(box, { ...asRoot, ...env });
      assert.equal(result.status, 1, JSON.stringify(env));
      assert.match(result.stderr, /running as root, but \/ belongs to another user; run this without sudo, or set PORTLER_INSTALL_DIR/);
    }
    const chosen = install(box, { ...asRoot, SUDO_USER: 'me', PORTLER_INSTALL_DIR: box.binDir });
    assert.equal(chosen.status, 0, chosen.stderr);
    assert.equal(install(box, { ...asRoot, HOME: box.home, SUDO_USER: 'me' }).status, 0);
  });

  it('suggests the PATH line for the user\'s shell, quoted for it, and only when the folder is not on PATH', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const dir = path.join(box.root, "it's");
    const quoted = `'${box.root}/it'\\''s'`;
    const bashrc = process.platform === 'darwin' ? '~/.bash_profile' : '~/.bashrc';
    const shells: Array<[string, string]> = [
      ['/bin/zsh', `add this line to ~/.zshrc and open a new terminal:\n  export PATH=${quoted}:"$PATH"\n`],
      ['/usr/local/bin/bash', `add this line to ${bashrc} and open a new terminal:\n  export PATH=${quoted}:"$PATH"\n`],
      ['/usr/bin/fish', `fish_add_path ${quoted}\n`],
      ['', `add this line to ~/.profile and open a new terminal:\n  export PATH=${quoted}:"$PATH"\n`],
    ];
    for (const [shell, hint] of shells) {
      const result = install(box, { SHELL: shell, PORTLER_INSTALL_DIR: dir });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(`Add ${dir} to PATH to run 'portler': ${hint}`), `${shell}: ${result.stdout}`);
    }
    // The same folder by another name: a trailing slash, or a link to it.
    fs.symlinkSync(dir, path.join(box.root, 'link'));
    for (const entry of [`${dir}/`, path.join(box.root, 'link')]) {
      const result = install(box, { PORTLER_INSTALL_DIR: dir, PATH: `${entry}:${process.env.PATH}` });
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /Add .* to PATH|comes first/, entry);
    }
  });

  it('says when another portler comes first on PATH, also when the folder is not on PATH', () => {
    const box = sandbox();
    publish(box.releases, '1.2.3', { latest: true });
    const other = path.join(box.root, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'portler'), '#!/bin/sh\n', { mode: 0o755 });
    for (const env of [{ PATH: `${other}:${process.env.PATH}` }, { PATH: `${other}:${box.binDir}:${process.env.PATH}` }]) {
      const result = install(box, env);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(`Note: ${other}/portler comes first on PATH (an npm install?), so 'portler' runs that one.`), result.stdout);
    }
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
