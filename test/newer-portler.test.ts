import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseReleaseManifest } from '../src/compose/release.ts';
import { VERSION } from '../src/constants.ts';
import { parsePolicy } from '../src/net/settings.ts';
import { reworded, UnknownConfigError } from '../src/update/hint.ts';
import { installCommandsFor, sourceUrl } from '../src/update/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const ISSUES = 'https://github.com/YJJosh/Portler/issues';
const SCRIPT = "curl --proto '=https' --tlsv1.2 -fsSL https://github.com/YJJosh/Portler/releases/latest/download/install.sh | PORTLER_VERSION=0.1.0 sh";
const INSTALL = `${SCRIPT}, or for the npm package: npm install -g portler@0.1.0`;
const KEEPS_RUNNING = 'node -e "setInterval(() => {}, 1000)"';
let dir: string;
let made = 0;

async function project(text: string, files: Record<string, string> = {}): Promise<string> {
  const projectDir = path.join(dir, `project-${(made += 1)}`);
  await fs.mkdir(projectDir);
  for (const [name, content] of Object.entries({ 'portler.yml': text, ...files })) await fs.writeFile(path.join(projectDir, name), content);
  return projectDir;
}

function portler(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args], {
    cwd,
    env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global'), PORTLER_NO_UPDATE_CHECK: '1', ...env },
    encoding: 'utf8',
  });
}

function warning(key = 'version'): string {
  return [
    `[portler] warning: portler.yml is written for Portler 0.1.0 ("${key}:") and this is Portler ${VERSION}. Things may have changed or been removed since.`,
    `  If the project works, set "${key}: ${VERSION}" in portler.yml.`,
    `  If it does not, install Portler 0.1.0: ${INSTALL}`,
    `  If you think it should work with ${VERSION}, open an issue at ${ISSUES}`,
    '',
  ].join('\n');
}

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-newer-')));
});

after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('a portler.yml with something this Portler does not know', () => {
  it('says after the error to update, and where to report it', async () => {
    const run = portler(await project('services:\n  api: {command: x, future_key: 1}\n'), ['ports', '--json']);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    const lines = run.stderr.split('\n');
    assert.match(lines[0]!, /^\[portler\] error: unknown key "services\.api\.future_key"; allowed keys: .* \(or x-<anything> for notes\)$/);
    assert.deepEqual(lines.slice(1), [
      `  This is Portler ${VERSION}; this may be something from a newer Portler. To update, run: git pull`,
      `  If the newest Portler says the same, open an issue at ${ISSUES}`,
      '',
    ]);
  });

  it('names the newer release the last update check found, without asking a server', async () => {
    const global = path.join(dir, 'global-with-check');
    await fs.mkdir(global);
    await fs.writeFile(path.join(global, 'update-check.json'), JSON.stringify({ [sourceUrl('github')]: { checkedAt: Date.now(), latest: '999.0.0' } }));
    // A lookup would fail: nothing listens on port 9.
    const env = { PORTLER_GLOBAL_DIR: global, PORTLER_RELEASES_URL: undefined, HTTPS_PROXY: 'http://127.0.0.1:9' };
    const run = portler(await project('services:\n  api: {command: x, healthcheck: grpc}\n'), ['ports'], env);
    assert.equal(run.status, 1);
    assert.deepEqual(run.stderr.split('\n').slice(0, 2), [
      '[portler] error: services.api.healthcheck must be one of: none, tcp, http, command',
      `  This is Portler ${VERSION}; this may be something from a newer Portler (999.0.0 is out). To update, run: git pull`,
    ]);
  });

  it('keeps the close match first and says it in one line', async () => {
    const run = portler(await project('services:\n  api: {comand: x}\n'), ['ports']);
    assert.equal(run.status, 1);
    const lines = run.stderr.split('\n');
    assert.match(lines[0]!, /^\[portler\] error: unknown key "services\.api\.comand" \(did you mean "command"\?\); allowed keys: /);
    assert.deepEqual(lines.slice(1), [`  If that is not a typo, it may be something from a newer Portler than this ${VERSION}. To update, run: git pull`, '']);
  });

  it('says the same for a lock a newer Portler wrote', async () => {
    const cwd = await project('runtime: node@24\ntasks: {t: "true"}\n', { 'portler.lock': '{"portlerLock": 99, "runtimes": {}}\n' });
    const run = portler(cwd, ['lock', '--check']);
    assert.equal(run.status, 1);
    assert.equal(run.stderr, [
      '[portler] error: portler.lock was written by a newer Portler',
      `  This is Portler ${VERSION}; this may be something from a newer Portler. To update, run: git pull`,
      `  If the newest Portler says the same, open an issue at ${ISSUES}`,
      '',
    ].join('\n'));
  });

  it('says it for a policy key and a release manifest of a newer format, with what follows the error before the advice', () => {
    const update = `\n  This is Portler ${VERSION}; this may be something from a newer Portler. To update, run: git pull\n  If the newest Portler says the same, open an issue at ${ISSUES}`;
    assert.throws(() => parsePolicy('version: 1\nfuture_key: 1\n', 'policy.yml'), (error: Error) => error.message === `policy.yml: unknown key "future_key"; use "version", "network", "updates"${update}`);
    assert.equal(reworded(new UnknownConfigError('a'), (fact) => `${fact}; b`).message, `a; b${update}`);
    assert.equal(reworded(new Error('a'), (fact) => `${fact}; b`).message, 'a; b');
    assert.throws(() => parseReleaseManifest({ schemaVersion: 2 }), (error: Error) => error.message === `release manifest: unsupported schemaVersion 2 (expected 1)${update}`);
    assert.throws(() => parseReleaseManifest({ schemaVersion: '1' }), (error: Error) => !(error instanceof UnknownConfigError));
  });

  it('keeps a warning that embeds the error on one line, with the advice under it', async () => {
    const cwd = await project('services:\n  api: {command: x, future_key: 1}\n');
    await fs.mkdir(path.join(cwd, '.portler'));
    const run = portler(cwd, ['down']);
    assert.equal(run.status, 0, run.stderr);
    const lines = run.stderr.split('\n');
    assert.match(lines[0]!, /^\[portler\] warning: unknown key "services\.api\.future_key"; allowed keys: .* \(or x-<anything> for notes\); "down" goes by \.portler\/ alone$/);
    assert.equal(lines[1], `  This is Portler ${VERSION}; this may be something from a newer Portler. To update, run: git pull`);
  });
});

describe('version: in portler.yml', () => {
  it('stops an older Portler before it reads anything else', async () => {
    const run = portler(await project('version: 999.0.0\nfuture_key: 1\nservices:\n  api: {command: x}\n'), ['ports', '--json']);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr, `[portler] error: portler.yml is written for Portler 999.0.0 ("version:"), but this is the older Portler ${VERSION}. To update, run: git pull\n`);
  });

  it('says nothing for the same release line', async () => {
    const run = portler(await project(`version: ${VERSION}\nservices:\n  api: {command: x, port: 3000}\n`), ['ports', '--json']);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
  });

  it('warns a Portler of a newer release line on stderr, and stdout stays one JSON value', async () => {
    const cwd = await project('version: 0.1.0\nservices:\n  api: {command: x, port: 3000}\n');
    for (const args of [['ports', '--json'], ['env', '--json'], ['ps', '--json']]) {
      const run = portler(cwd, args);
      assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
      assert.equal(run.stderr.split('is written for Portler').length, 2, `${args.join(' ')}: ${run.stderr}`);
      assert.ok(run.stderr.startsWith(warning()), `${args.join(' ')}: ${run.stderr}`);
      assert.doesNotThrow(() => JSON.parse(run.stdout), `${args.join(' ')}: ${run.stdout}`);
    }
    const old = portler(await project('min_portler_version: 0.1.0\nservices:\n  api: {command: x, port: 3000}\n'), ['ports']);
    assert.equal(old.stderr, warning('min_portler_version'));
  });

  it('warns once in a command that loads the file more than once, and not in the logs of what it starts', async () => {
    const cwd = await project(`version: 0.1.0\nservices:\n  api:\n    command: ${JSON.stringify(KEEPS_RUNNING)}\n`);
    try {
      const up = portler(cwd, ['up', '--detach']);
      assert.equal(up.status, 0, up.stderr);
      assert.equal(up.stderr.split('is written for Portler').length, 2, up.stderr);
      assert.equal(up.stdout.includes('is written for Portler'), false);
    } finally {
      const down = portler(cwd, ['down']);
      assert.equal(down.status, 0, down.stderr);
      assert.equal(down.stderr.split('is written for Portler').length, 2, down.stderr);
    }
    const logs = await fs.readdir(path.join(cwd, '.portler', 'logs'));
    for (const log of logs) assert.doesNotMatch(await fs.readFile(path.join(cwd, '.portler', 'logs', log), 'utf8'), /written for Portler/);
  });

  it('puts what the warning says next to the error of a file that does not load, in place of the warning and of the advice to update', async () => {
    const expected = [
      `  portler.yml is written for Portler 0.1.0 ("version:") and this is Portler ${VERSION}. Things may have changed or been removed since.`,
      `  To go on, install Portler 0.1.0: ${INSTALL}`,
      `  If you think it should work with ${VERSION}, open an issue at ${ISSUES}`,
      '',
    ];
    const cases: Array<[text: string, args: string[], error: RegExp]> = [
      ['services:\n  api: {command: x, future_key: 1}\n', ['ports', '--json'], /^\[portler\] error: unknown key "services\.api\.future_key"; /],
      ['runtime: cobol@1\nservices:\n  api: {command: x}\n', ['exec', '--', 'true'], /^\[portler\] error: runtime: Portler cannot install "cobol"; /],
    ];
    for (const [text, args, error] of cases) {
      const run = portler(await project(`version: 0.1.0\n${text}`), args);
      assert.equal(run.status, 1, args.join(' '));
      assert.equal(run.stdout, '');
      const lines = run.stderr.split('\n');
      assert.match(lines[0]!, error);
      assert.deepEqual(lines.slice(1), expected);
    }
  });

  it('is quiet about other projects in --all, which keep a file that does not load to one line', async () => {
    const global = path.join(dir, 'global-all');
    const loads = await project(`version: 0.1.0\nservices:\n  api:\n    command: ${JSON.stringify(KEEPS_RUNNING)}\n`);
    const fails = await project(`version: 0.1.0\nservices:\n  api:\n    command: ${JSON.stringify(KEEPS_RUNNING)}\n`);
    try {
      for (const cwd of [loads, fails]) assert.equal(portler(cwd, ['up', '--detach'], { PORTLER_GLOBAL_DIR: global }).status, 0);
      await fs.appendFile(path.join(fails, 'portler.yml'), '    future_key: 1\n');
      const text = portler(dir, ['ps', '--all'], { PORTLER_GLOBAL_DIR: global });
      assert.doesNotMatch(text.stderr, /written for Portler|open an issue/);
      assert.match(text.stderr, /^\[portler\] warning: [^\n]*: unknown key "services\.api\.future_key"; [^\n]*\n$/);
      const json = portler(dir, ['ps', '--all', '--json'], { PORTLER_GLOBAL_DIR: global });
      assert.equal(json.stderr, text.stderr);
      const errors = (JSON.parse(json.stdout) as { projects: Array<{ config: { error: string | null } }> }).projects.map((entry) => entry.config.error);
      assert.equal(errors.filter((error) => error === null).length, 1);
      assert.equal(errors.filter((error) => error?.startsWith('unknown key "services.api.future_key"; ') && !error.includes('\n')).length, 1);
    } finally {
      await fs.writeFile(path.join(fails, 'portler.yml'), `services:\n  api:\n    command: ${JSON.stringify(KEEPS_RUNNING)}\n`);
      for (const cwd of [loads, fails]) portler(cwd, ['down'], { PORTLER_GLOBAL_DIR: global });
    }
  });

  it('names the install command that fits how Portler was installed', () => {
    assert.deepEqual(installCommandsFor('binary', '0.1.0'), [SCRIPT]);
    assert.deepEqual(installCommandsFor('npm', '0.1.0'), ['npm install -g portler@0.1.0']);
    assert.deepEqual(installCommandsFor('npx', '0.1.0'), ['npx portler@0.1.0']);
    assert.deepEqual(installCommandsFor('project', '0.1.0'), ['npm install portler@0.1.0 in the project that depends on it']);
    assert.deepEqual(installCommandsFor('source', '0.1.0'), [SCRIPT, 'npm install -g portler@0.1.0']);
  });
});
