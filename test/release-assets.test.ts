/** scripts/verify-release-assets.sh on folders of release files, with a stub in place of `gh attestation verify`. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

const script = path.resolve(import.meta.dirname, '..', 'scripts', 'verify-release-assets.sh');
const commit = '0123456789abcdef0123456789abcdef01234567';
const files = [
  'install.sh',
  'portler-interactive.js',
  ...['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'].flatMap((target) => [`portler-${target}.cdx.json`, `portler-${target}.tar.gz`]),
];

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function sums(dir: string, names: string[]): void {
  const lines = names.map((name) => `${createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex')}  ${name}\n`);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), lines.join(''));
}

function release(): { root: string; assets: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portler-assets-'));
  cleanup.push(root);
  const assets = path.join(root, 'assets');
  fs.mkdirSync(assets);
  for (const name of files) fs.writeFileSync(path.join(assets, name), `contents of ${name}\n`);
  sums(assets, files);
  fs.mkdirSync(path.join(root, 'stubs'));
  fs.writeFileSync(path.join(root, 'stubs', 'gh'), '#!/bin/sh\nprintf "%s\\n" "$*" >>"$GH_LOG"\nexit "${GH_EXIT:-0}"\n', { mode: 0o755 });
  return { root, assets };
}

function verify(root: string, env: Record<string, string> = {}): SpawnSyncReturns<string> {
  return spawnSync('bash', [script, path.join(root, 'assets'), 'YJJosh/Portler', commit], {
    encoding: 'utf8',
    env: { PATH: `${path.join(root, 'stubs')}:${process.env.PATH}`, GH_LOG: path.join(root, 'gh.log'), ...env },
  });
}

function ghCalls(root: string): string[] {
  const log = path.join(root, 'gh.log');
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trimEnd().split('\n') : [];
}

describe('verify-release-assets.sh', () => {
  it('accepts the files prepare-release attaches, and asks for provenance from that workflow on main at the commit', () => {
    const { root } = release();
    const result = verify(root);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(ghCalls(root), [
      'attestation verify SHA256SUMS --repo YJJosh/Portler' +
        ' --cert-identity https://github.com/YJJosh/Portler/.github/workflows/prepare-release.yml@refs/heads/main' +
        ` --source-ref refs/heads/main --source-digest ${commit} --deny-self-hosted-runners`,
    ]);
  });

  it('fails when SHA256SUMS has no valid provenance, even though every file matches it', () => {
    const { root } = release();
    assert.equal(verify(root, { GH_EXIT: '1' }).status, 1);
  });

  it('fails when a file was changed after SHA256SUMS was written', () => {
    const { root, assets } = release();
    fs.appendFileSync(path.join(assets, 'portler-linux-x64.tar.gz'), 'x');
    const result = verify(root);
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /portler-linux-x64\.tar\.gz: FAILED/);
  });

  it('fails on a file set other than the expected one, before it asks for provenance', () => {
    const cases: Record<string, (assets: string) => void> = {
      'an extra file that SHA256SUMS lists': (assets) => {
        fs.writeFileSync(path.join(assets, 'portler-extra.tar.gz'), 'extra\n');
        sums(assets, [...files, 'portler-extra.tar.gz']);
      },
      'an extra file that SHA256SUMS does not list': (assets) => fs.writeFileSync(path.join(assets, 'install.ps1'), 'extra\n'),
      'a missing file': (assets) => fs.rmSync(path.join(assets, 'portler-darwin-x64.tar.gz')),
      'a file that SHA256SUMS does not list': (assets) => sums(assets, files.slice(1)),
      'a name that differs where a regex dot would match': (assets) => {
        fs.renameSync(path.join(assets, 'portler-linux-x64.tar.gz'), path.join(assets, 'portler-linux-x64_tar.gz'));
        sums(assets, [...files.slice(0, -1), 'portler-linux-x64_tar.gz']);
      },
      'a file listed twice': (assets) => fs.appendFileSync(path.join(assets, 'SHA256SUMS'), fs.readFileSync(path.join(assets, 'SHA256SUMS'), 'utf8').split('\n')[0] + '\n'),
      'no SHA256SUMS': (assets) => fs.rmSync(path.join(assets, 'SHA256SUMS')),
    };
    for (const [name, change] of Object.entries(cases)) {
      const { root, assets } = release();
      change(assets);
      const result = verify(root);
      assert.equal(result.status, 1, name);
      assert.match(result.stderr, /::error::/, name);
      assert.deepEqual(ghCalls(root), [], name);
    }
  });
});
