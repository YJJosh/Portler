import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { failedAfterStop, refusedAfterStop } from '../src/cli/commands/restart.ts';
import { main } from '../src/cli/index.ts';
import { assertReleaseMinVersion, parseReleaseManifest, type ReleaseManifest } from '../src/compose/release.ts';
import { loadConfig } from '../src/config/loader.ts';
import { warnOfNewerPortler } from '../src/config/portler-version.ts';
import { VERSION } from '../src/constants.ts';
import { assertRequiredEnv } from '../src/env/index.ts';
import { currentPolicy, parsePolicy, resetNetworkSettings } from '../src/net/settings.ts';
import { adviceOf, beforeAdvice, UnknownConfigError, withoutAdvice } from '../src/update/hint.ts';
import { installCommandsFor, isNewer, sourceUrl } from '../src/update/index.ts';
import { busyVolumeMessage } from '../src/volumes/in-use.ts';
import './own-global-dir.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const ISSUES = 'https://github.com/YJJosh/Portler/issues';
const INSTALL = "curl --proto '=https' --tlsv1.2 -fsSL https://github.com/YJJosh/Portler/releases/latest/download/install.sh";
const script = (version: string) => `${INSTALL} | PORTLER_VERSION=${version} sh`;
/** The `version:` this Portler tells a project to write: its own release, and no release older than the key. */
const TO_WRITE = isNewer('0.8.0', VERSION.split('-')[0]!) ? '0.8.0' : VERSION.split('-')[0]!;
const KEEPS_RUNNING = 'node -e "setInterval(() => {}, 1000)"';
const UPDATE = 'To update, run: git pull';
const hint = (update = UPDATE, newer = '') => [
  `  You are on Portler ${VERSION}; a newer release may support this${newer}. ${update}`,
  `  If it still fails on the newest Portler, open an issue at ${ISSUES}`,
];
const typoHint = `  If that is not a typo, a newer Portler may support it (you are on ${VERSION}). ${UPDATE}`;
let dir: string;
let made = 0;

async function project(text: string, files: Record<string, string> = {}): Promise<string> {
  const projectDir = path.join(dir, `project-${(made += 1)}`);
  await fs.mkdir(projectDir);
  for (const [name, content] of Object.entries({ 'portler.yml': text, ...files })) await fs.writeFile(path.join(projectDir, name), content);
  return projectDir;
}

function portler(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, nodeArgs: string[] = []): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', ...nodeArgs, cli, ...args], {
    cwd,
    env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global'), PORTLER_NO_UPDATE_CHECK: '1', ...env },
    encoding: 'utf8',
  });
}

/** A policy only this user can change, as Portler wants one. */
async function policy(...lines: string[]): Promise<string> {
  const file = path.join(await fs.mkdtemp(path.join(dir, 'policy-')), 'policy.yml');
  await fs.writeFile(file, `${['version: 1', ...lines].join('\n')}\n`, { mode: 0o644 });
  await fs.chmod(file, 0o644);
  return file;
}

/** Node arguments that make `portler` take itself for the standalone binary, which is what its install kind goes by. */
async function asBinary(): Promise<string[]> {
  const file = path.join(dir, 'as-binary.mjs');
  await fs.writeFile(file, `globalThis.PORTLER_STANDALONE = ${JSON.stringify({ version: VERSION, presets: {} })};\n`);
  return ['--import', pathToFileURL(file).href];
}

/** Runs `work` with PORTLER_POLICY_FILE set in this process. */
async function underPolicy<T>(file: string, work: () => T | Promise<T>): Promise<T> {
  process.env.PORTLER_POLICY_FILE = file;
  resetNetworkSettings();
  try {
    return await work();
  } finally {
    delete process.env.PORTLER_POLICY_FILE;
    resetNetworkSettings();
  }
}

/** The warning for a file written for `written` under its old key, as `portler` prints it from a checkout. */
function warning(written: string, install: string): string {
  return [
    `[portler] warning: portler.yml is written for Portler ${written} ("min_portler_version:") and this is Portler ${VERSION}. Things may have changed or been removed since.`,
    `  If the project works, set "version: ${TO_WRITE}" in portler.yml, in place of "min_portler_version".`,
    `  If it does not, install Portler ${written}: ${install}`,
    `  If you think it should work with ${VERSION}, open an issue at ${ISSUES}`,
    '',
  ].join('\n');
}

const count = (text: string, part: string): number => text.split(part).length - 1;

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
    assert.deepEqual(lines.slice(1), [...hint(), '']);
  });

  it('names the newer release the last update check found, without asking a server, and goes without a cache it cannot read', async () => {
    const cwd = await project('services:\n  api: {command: x, healthcheck: grpc}\n');
    const error = '[portler] error: services.api.healthcheck must be one of: none, tcp, http, command';
    const withCache = async (write: (file: string) => Promise<unknown>): Promise<string[]> => {
      const global = await fs.mkdtemp(path.join(dir, 'global-check-'));
      await write(path.join(global, 'update-check.json'));
      // A lookup would fail: nothing listens on port 9.
      const run = portler(cwd, ['ports'], { PORTLER_GLOBAL_DIR: global, PORTLER_RELEASES_URL: undefined, HTTPS_PROXY: 'http://127.0.0.1:9' });
      assert.equal(run.status, 1);
      return run.stderr.split('\n');
    };
    const check = (latest: unknown) => JSON.stringify({ [sourceUrl('github')]: { checkedAt: Date.now(), latest } });
    assert.deepEqual(await withCache((file) => fs.writeFile(file, check('999.0.0'))), [error, ...hint(UPDATE, ' (999.0.0 is out)'), '']);
    for (const write of [
      (file: string) => fs.writeFile(file, check(VERSION)),
      (file: string) => fs.writeFile(file, check('<newest>')),
      (file: string) => fs.writeFile(file, '{"broken'),
      (file: string) => fs.writeFile(file, '[]'),
      (file: string) => fs.mkdir(file),
    ]) {
      assert.deepEqual(await withCache(write), [error, ...hint(), '']);
    }
  });

  it('keeps the close match first and says it in one line', async () => {
    const run = portler(await project('services:\n  api: {comand: x}\n'), ['ports']);
    assert.equal(run.status, 1);
    const lines = run.stderr.split('\n');
    assert.match(lines[0]!, /^\[portler\] error: unknown key "services\.api\.comand" \(did you mean "command"\?\); allowed keys: /);
    assert.deepEqual(lines.slice(1), [typoHint, '']);
  });

  it('says it for a property of a reference: in full for an unknown one, in one line after a close match', async () => {
    const env = async (value: string) => portler(await project(`services:\n  api:\n    command: x\n    port: 3000\n    env:\n      A: ${value}\n`), ['env', 'api']).stderr.split('\n');
    const unknown = await env('${portler.machine_id}');
    assert.equal(unknown[0], '[portler] error: unknown property "machine_id" in "portler.machine_id". Valid properties of portler: checkout_id. If you mean the text "${portler.machine_id}" itself, write "$${portler.machine_id}".');
    assert.deepEqual(unknown.slice(1), [...hint(), '']);
    const close = await env('${portler.checkout_idd}');
    assert.match(close[0]!, /^\[portler\] error: unknown property "checkout_idd" in "portler\.checkout_idd" \(did you mean "checkout_id"\?\)\. /);
    assert.deepEqual(close.slice(1), [typoHint, '']);
    assert.deepEqual((await env('${api.futureprop}')).slice(1), [...hint(), '']);
    assert.deepEqual((await env('${api.prt}')).slice(1), [typoHint, '']);
  });

  it('says it for a lock a newer Portler wrote, and not to fix or remove the file', async () => {
    const download = (algorithm: string) => [{ url: 'https://example.com/node.tar.gz', algorithm, checksum: 'ab' }];
    const locks: Array<[lock: unknown, error: string]> = [
      [{ portlerLock: 99, runtimes: {} }, 'portler.lock was written by a newer Portler'],
      [{ portlerLock: 1, runtimes: { 'node@24': { version: '24.1.0', downloads: { 'plan9-mips': download('sha256') } } } }, 'portler.lock: runtimes["node@24"].downloads has an unknown machine "plan9-mips"'],
      [{ portlerLock: 1, runtimes: { 'node@24': { version: '24.1.0', downloads: { 'linux-x64': download('blake3') } } } }, 'portler.lock: runtimes["node@24"].downloads["linux-x64"][0].algorithm must be sha256, sha512 or sha1'],
    ];
    for (const [lock, error] of locks) {
      const run = portler(await project('runtime: node@24\ntasks: {t: "true"}\n', { 'portler.lock': JSON.stringify(lock) }), ['lock', '--check']);
      assert.equal(run.status, 1);
      assert.equal(run.stderr, [`[portler] error: ${error}`, ...hint(), ''].join('\n'));
    }
    const broken = portler(await project('runtime: node@24\ntasks: {t: "true"}\n', { 'portler.lock': '{"portlerLock": 1, "runtimes": 3}' }), ['lock', '--check']);
    assert.equal(broken.stderr, '[portler] error: portler.lock must have a "runtimes" object. Fix the file, or remove it and run "portler lock"\n');
  });

  it('says what the admin policy says in place of the command, where the policy turns portler update off', async () => {
    const cwd = await project('services:\n  api: {command: x, future_key: 1}\n');
    const advice = (file: string) => portler(cwd, ['ports'], { PORTLER_POLICY_FILE: file }).stderr.split('\n').slice(1);
    assert.deepEqual(advice(await policy('updates: {self_update: false, message: "Ask IT to update Portler."}')), [...hint('Ask IT to update Portler.'), '']);
    assert.deepEqual(advice(await policy('updates: {self_update: false}')), [...hint('The admin policy of this machine turns "portler update" off; ask whoever manages it.'), '']);
    assert.deepEqual(advice(await policy('updates: {self_update: true}')), [...hint(), '']);
    const typo = portler(await project('services:\n  api: {comand: x}\n'), ['ports'], { PORTLER_POLICY_FILE: await policy('updates: {self_update: false, message: "Ask IT."}') });
    assert.equal(typo.stderr.split('\n')[1], `  If that is not a typo, a newer Portler may support it (you are on ${VERSION}). Ask IT.`);
    const older = portler(await project('version: 999.0.0\nservices:\n  api: {command: x}\n'), ['ports'], { PORTLER_POLICY_FILE: await policy('updates: {self_update: false, message: "Ask IT."}') });
    assert.equal(older.stderr, `[portler] error: portler.yml is written for Portler 999.0.0 ("version:"), but this is Portler ${VERSION}. Ask IT.\n`);
  });

  it('takes a policy message of several lines as one line', async () => {
    const file = await policy('updates:', '  self_update: false', '  message: |', '    Ask IT to update Portler.', '    Call 123.');
    const cwd = await project('services:\n  api: {command: x, future_key: 1}\n');
    assert.deepEqual(portler(cwd, ['ports'], { PORTLER_POLICY_FILE: file }).stderr.split('\n').slice(1), [...hint('Ask IT to update Portler. Call 123.'), '']);
    await fs.mkdir(path.join(cwd, '.portler'));
    const down = portler(cwd, ['down'], { PORTLER_POLICY_FILE: file });
    assert.equal(down.status, 0, down.stderr);
    const lines = down.stderr.split('\n');
    assert.match(lines[0]!, /^\[portler\] warning: unknown key "services\.api\.future_key"; .*; "down" goes by \.portler\/ alone$/);
    assert.deepEqual(lines.slice(1), [...hint('Ask IT to update Portler. Call 123.'), '']);
  });

  it('says what a policy too new to apply says of updates, also where no command has set it aside', async () => {
    const advice = async (...lines: string[]) => {
      const file = await policy(...lines);
      await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('version: 1', 'version: 2'));
      return underPolicy(file, () => new UnknownConfigError('unknown key "x"').message.split('\n').slice(1));
    };
    assert.deepEqual(await advice('updates: {self_update: false, message: "Ask IT."}', 'future_key: 1'), hint('Ask IT.'));
    assert.deepEqual(await advice('updates: {self_update: false}'), hint('The admin policy of this machine turns "portler update" off; ask whoever manages it.'));
    assert.deepEqual(await advice('updates: {self_update: true}'), hint());
    assert.deepEqual(await advice('future_key: 1'), hint());
    assert.match((await advice('updates: {self_update: "no"}'))[0]!, /a newer release may support this\. The admin policy \S+ is newer than this Portler reads, .*so "portler update" does not replace Portler; ask whoever manages this machine\.$/);
  });

  it('names a command that runs for a mistake in the policy itself: the install script for the binary, the usual command otherwise', async () => {
    const stop = 'Portler does not run until the admin policy is fixed (ask whoever manages this machine)';
    const cwd = await project('services:\n  api: {command: x}\n');
    const binary = await asBinary();
    for (const [line, problem] of [
      ['future_key: 1', 'unknown key "future_key"; use "version", "network", "updates"'],
      ['network: {locked: [mirrors, dns]}', 'network.locked must be a list of "mirrors", "proxy"'],
    ] as const) {
      const file = await policy('updates: {self_update: false, message: "Ask IT."}', line);
      const run = portler(cwd, ['ports'], { PORTLER_POLICY_FILE: file });
      assert.equal(run.status, 1);
      assert.equal(run.stderr, [`[portler] error: ${file}: ${problem}; ${stop}`, ...hint(), ''].join('\n'));
      // The binary's "portler update" reads the policy too, and stops at the same mistake.
      for (const args of [['ports'], ['update']]) {
        const run = portler(cwd, args, { PORTLER_POLICY_FILE: file }, binary);
        assert.equal(run.status, 1);
        assert.equal(run.stderr, [`[portler] error: ${file}: ${problem}; ${stop}`, ...hint(`To update, run: ${INSTALL} | sh`), ''].join('\n'));
      }
    }
    // A policy that reads has the binary's own command.
    const fine = portler(await project('services:\n  api: {command: x, future_key: 1}\n'), ['ports'], { PORTLER_POLICY_FILE: await policy() }, binary);
    assert.deepEqual(fine.stderr.split('\n').slice(1), [...hint('To update, run: portler update'), '']);
    assert.throws(() => parsePolicy('version: 1\nnetwork: {locked: mirrors}\n', 'policy.yml'), (error: Error) => error.message === 'policy.yml: network.locked must be a list of "mirrors", "proxy"');
    assert.throws(() => parsePolicy('version: 1\nfuture_key: 1\n', 'policy.yml'), (error: Error) => error.message === ['policy.yml: unknown key "future_key"; use "version", "network", "updates"', ...hint()].join('\n'));
  });

  it('reads the policy file once for a mistake in it: the advice does not ask the policy while it is read', async () => {
    const file = await policy('future_key: 1');
    const open = mock.method(fsSync, 'openSync');
    syncBuiltinESMExports();
    try {
      await underPolicy(file, () => assert.throws(() => currentPolicy(), /unknown key "future_key"/));
      assert.equal(open.mock.calls.filter((call) => call.arguments[0] === file).length, 1);
    } finally {
      open.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it('says it for a release manifest of a newer format, and how to update for one that needs a newer Portler', () => {
    assert.throws(() => parseReleaseManifest({ schemaVersion: 2 }), (error: Error) => error.message === ['release manifest: unsupported schemaVersion 2 (expected 1)', ...hint()].join('\n'));
    assert.throws(() => parseReleaseManifest({ schemaVersion: '1' }), (error: Error) => !(error instanceof UnknownConfigError));
    const manifest = { name: 'shop', portler: { minVersion: '999.0.0' } } as ReleaseManifest;
    assert.throws(() => assertReleaseMinVersion(manifest), (error: Error) => error.message === `release manifest "shop" requires Portler >= 999.0.0, but this is Portler ${VERSION}. ${UPDATE}`);
  });

  it('keeps what a command adds to the error before the advice', async () => {
    const advice = hint().join('\n');
    assert.equal(beforeAdvice(`a\n${advice}`, (fact) => `${fact}; b`), `a; b\n${advice}`);
    assert.equal(beforeAdvice('a', (fact) => `${fact}; b`), 'a; b');
    assert.equal(beforeAdvice(`a\n${typoHint}`, (fact) => `${fact}; b`), `a; b\n${typoHint}`);
    // Several facts, one per line, are no advice, and neither are indented lines that open none.
    assert.equal(withoutAdvice('a\nb'), 'a\nb');
    assert.equal(adviceOf('a\nb'), '');
    const command = 'command "test ! \\\n  -e broken" failed';
    assert.equal(beforeAdvice(command, (fact) => `${fact}; b`), `${command}; b`);
    assert.equal(beforeAdvice(`${command}\n${advice}`, (fact) => `${fact}; b`), `${command}; b\n${advice}`);
    const long = `a${'\n  b'.repeat(20_000)}`;
    assert.equal(withoutAdvice(long), long);
    assert.equal(adviceOf(`${long}\n${advice}`), `\n${advice}`);

    const lock = { 'portler.lock': '{"portlerLock": 99, "runtimes": {}}' };
    const env = portler(await project('runtime: node@24\nservices:\n  api: {command: x, port: 3000}\n', lock), ['env', 'api']);
    assert.equal(env.status, 0, env.stderr);
    assert.equal(env.stderr, ['[portler] warning: service "api": portler.lock was written by a newer Portler; the variables its runtime sets are not shown', ...hint(), ''].join('\n'));

    const fallback = await project('services:\n  api: {command: x, future_key: 1}\n');
    await fs.mkdir(path.join(fallback, '.portler'));
    const down = portler(fallback, ['down']);
    assert.equal(down.status, 0, down.stderr);
    const lines = down.stderr.split('\n');
    assert.match(lines[0]!, /^\[portler\] warning: unknown key "services\.api\.future_key"; allowed keys: .* \(or x-<anything> for notes\); "down" goes by \.portler\/ alone$/);
    assert.deepEqual(lines.slice(1, 3), hint());
  });

  it('keeps what restart says it stopped before the advice', async () => {
    const service = `services:\n  api:\n    command: ${JSON.stringify(KEEPS_RUNNING)}\n`;
    const cwd = await project(service);
    try {
      assert.equal(portler(cwd, ['up', '--detach']).status, 0);
      await fs.writeFile(path.join(cwd, 'portler.yml'), `${service}    setup:\n      - echo \${api.futureprop}\n`);
      const run = portler(cwd, ['restart']);
      assert.equal(run.status, 1);
      const lines = run.stderr.split('\n');
      assert.match(lines[0]!, /^\[portler\] error: setup service:api: step "echo \$\{api\.futureprop\}": unknown property "futureprop" .* write "\$\$\{api\.futureprop\}"\. Restart stopped nothing\. api is still running\.$/);
      assert.deepEqual(lines.slice(1), [...hint(), '']);
    } finally {
      await fs.writeFile(path.join(cwd, 'portler.yml'), service);
      portler(cwd, ['down']);
    }
  });

  it('keeps a restart error with indented lines of its own whole, and what restart adds after it', async () => {
    const cwd = await project('services:\n  db:\n    image: postgres:17\n    volumes: ["@data:/var/lib/postgresql/data"]\n');
    const config = await loadConfig(cwd);
    const busy = busyVolumeMessage(config, [{ name: 'data', fullName: 'shop_data', users: [{ container: 'other-db' }] }]);
    assert.match(busy, /\n {2}portler volumes fork \S+ <name> && portler up --volume-set <name>$/);
    let required = '';
    try {
      assertRequiredEnv('service "api"', ['API_KEY'], {}, new Set(), { descriptions: new Map([['API_KEY', 'the key of the payment API']]) });
    } catch (error) {
      required = (error as Error).message;
    }
    assert.match(required, /\n {2}API_KEY: the key of the payment API$/);
    const advice = hint().join('\n');
    for (const message of [busy, required]) {
      const refused = `db exited on its own while restart was stopping api, and starting again is refused: ${message} Nothing was started, so api is stopped.`;
      assert.equal(refusedAfterStop('db exited on its own while restart was stopping api', message, 'api is'), refused);
      assert.equal(refusedAfterStop('db exited on its own while restart was stopping api', `${message}\n${advice}`, 'api is'), `${refused}\n${advice}`);
      const failed = `${message}. Restart had stopped api before this; "portler ps" shows what runs now.`;
      assert.equal(failedAfterStop(message, 'api'), failed);
      assert.equal(failedAfterStop(`${message}\n${advice}`, 'api'), `${failed}\n${advice}`);
    }
  });

  it('keeps a setup command of several lines whole in what restart says', async () => {
    const service = (step: string) => `services:\n  api:\n    command: ${JSON.stringify(KEEPS_RUNNING)}\n    setup:\n      - {run: ${JSON.stringify(step)}, always: true}\n`;
    const cwd = await project(service('true'));
    try {
      assert.equal(portler(cwd, ['up', '--detach']).status, 0);
      await fs.writeFile(path.join(cwd, 'portler.yml'), service('test ! \\\n  -e broken'));
      await fs.writeFile(path.join(cwd, 'broken'), '');
      const run = portler(cwd, ['restart', '--setup', 'api']);
      assert.equal(run.status, 1);
      assert.equal(
        run.stderr,
        '[portler] error: setup service:api: command "test ! \\\n  -e broken" failed (exit code 1). Restart stopped nothing. api is still running. ' +
          'If the step fails only because the old copy still runs (a file in use, ETXTBSY, a database it holds), run "portler down api", then "portler up -d --setup api".\n',
      );
    } finally {
      portler(cwd, ['down']);
    }
  });
});

describe('version: in portler.yml', () => {
  const NEWER_LINE = 'min_portler_version: 0.1.0\n';

  it('stops an older Portler before it reads anything else', async () => {
    const run = portler(await project('version: 999.0.0\nfuture_key: 1\nservices:\n  api: {command: x}\n'), ['ports', '--json']);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr, `[portler] error: portler.yml is written for Portler 999.0.0 ("version:"), but this is Portler ${VERSION}. ${UPDATE}\n`);
  });

  it('refuses a release that does not know the key, and a value that is no Portler release', async () => {
    const stderr = async (line: string) => portler(await project(`${line}\nservices:\n  api: {command: x}\n`), ['ports']).stderr;
    assert.equal(await stderr('version: 0.7.0'), '[portler] error: version must be 0.8.0 or newer, the first Portler release that knows this key, got 0.7.0; older releases know it as "min_portler_version"\n');
    assert.equal(await stderr('version: "3"'), `[portler] error: version must be a Portler release such as ${TO_WRITE}, got "3". It is Portler's version, not the project's; most projects leave "version:" out\n`);
  });

  it('says nothing for the same release line', async () => {
    const run = portler(await project(`min_portler_version: ${VERSION}\nservices:\n  api: {command: x, port: 3000}\n`), ['ports', '--json']);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
  });

  it('warns a Portler of a newer release line on stderr, and stdout stays one JSON value', async () => {
    const cwd = await project(`${NEWER_LINE}services:\n  api: {command: x, port: 3000}\n`);
    for (const args of [['ports', '--json'], ['env', '--json'], ['ps', '--json']]) {
      const run = portler(cwd, args);
      assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
      assert.equal(count(run.stderr, 'is written for Portler'), 1, `${args.join(' ')}: ${run.stderr}`);
      // A release older than 0.6.0 has no install script.
      assert.ok(run.stderr.startsWith(warning('0.1.0', 'npm install -g portler@0.1.0')), `${args.join(' ')}: ${run.stderr}`);
      assert.doesNotThrow(() => JSON.parse(run.stdout), `${args.join(' ')}: ${run.stdout}`);
    }
    const scripted = portler(await project('min_portler_version: 0.6.0\nservices:\n  api: {command: x, port: 3000}\n'), ['ports', '--json']);
    assert.equal(scripted.stderr, warning('0.6.0', `${script('0.6.0')}, or for the npm package: npm install -g portler@0.6.0`));
  });

  it('warns once in a command that loads the file more than once, and not in the logs of what it starts', async () => {
    const cwd = await project(`${NEWER_LINE}services:\n  api:\n    command: ${JSON.stringify(KEEPS_RUNNING)}\n`);
    try {
      const up = portler(cwd, ['up', '--detach']);
      assert.equal(up.status, 0, up.stderr);
      assert.equal(count(up.stderr, 'is written for Portler'), 1, up.stderr);
      assert.equal(count(up.stdout, 'is written for Portler'), 0);
    } finally {
      const down = portler(cwd, ['down']);
      assert.equal(down.status, 0, down.stderr);
      assert.equal(count(down.stderr, 'is written for Portler'), 1, down.stderr);
    }
    const logs = await fs.readdir(path.join(cwd, '.portler', 'logs'));
    for (const log of logs) assert.doesNotMatch(await fs.readFile(path.join(cwd, '.portler', 'logs', log), 'utf8'), /written for Portler/);
  });

  it('warns once for exec in a subfolder', async () => {
    const cwd = await project(`${NEWER_LINE}services:\n  api: {command: x}\n`);
    assert.equal(spawnSync('git', ['init', '-q', cwd]).status, 0);
    await fs.mkdir(path.join(cwd, 'sub'));
    const run = portler(path.join(cwd, 'sub'), ['exec', '--', 'true']);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stderr.startsWith(warning('0.1.0', 'npm install -g portler@0.1.0')), run.stderr);
    assert.equal(count(run.stderr, 'is written for Portler'), 1);
    assert.equal(run.stdout, '');
  });

  it('puts what the warning says next to the error of a file that does not load, in place of the warning and of the advice to update', async () => {
    const expected = [
      `  portler.yml is written for Portler 0.1.0 ("min_portler_version:") and this is Portler ${VERSION}. Things may have changed or been removed since.`,
      '  To run this project as it is, install Portler 0.1.0: npm install -g portler@0.1.0',
      `  If you think it should work with ${VERSION}, open an issue at ${ISSUES}`,
      '',
    ];
    const cases: Array<[text: string, args: string[], error: RegExp]> = [
      ['services:\n  api: {command: x, future_key: 1}\n', ['ports', '--json'], /^\[portler\] error: unknown key "services\.api\.future_key"; /],
      ['runtime: cobol@1\nservices:\n  api: {command: x}\n', ['exec', '--', 'true'], /^\[portler\] error: runtime: Portler cannot install "cobol"; /],
    ];
    for (const [text, args, error] of cases) {
      const run = portler(await project(`${NEWER_LINE}${text}`), args);
      assert.equal(run.status, 1, args.join(' '));
      assert.equal(run.stdout, '');
      const lines = run.stderr.split('\n');
      assert.match(lines[0]!, error);
      assert.deepEqual(lines.slice(1), expected);
    }
  });

  it('never advises to update after the warning: an unknown value found later is the error alone', async () => {
    const later: Array<[text: string, files: Record<string, string>, args: string[], error: RegExp]> = [
      ['services:\n  api:\n    command: x\n    port: 3000\n    env:\n      A: ${api.futureprop}\n', {}, ['env', 'api'], /^\[portler\] error: unknown property "futureprop" [^\n]*\n$/],
      ['runtime: node@24\ntasks: {t: "true"}\n', { 'portler.lock': '{"portlerLock": 99, "runtimes": {}}' }, ['lock', '--check'], /^\[portler\] error: portler\.lock was written by a newer Portler\n$/],
      ['runtime: node@24\ntasks: {t: "true"}\n', { 'portler.lock': '{"portlerLock": 99, "runtimes": {}}' }, ['run', 't'], /^\[portler\] error: top-level runtime: portler\.lock was written by a newer Portler\n$/],
    ];
    for (const [text, files, args, error] of later) {
      const run = portler(await project(`${NEWER_LINE}${text}`, files), args);
      assert.equal(run.status, 1, `${args.join(' ')}: ${run.stderr}`);
      const told = warning('0.1.0', 'npm install -g portler@0.1.0');
      assert.ok(run.stderr.startsWith(told), run.stderr);
      assert.match(run.stderr.slice(told.length), error);
      assert.doesNotMatch(run.stderr, /To update|newer release may support/);
    }
  });

  it('is quiet about other projects in --all, which keep a file that does not load to one line', async () => {
    const global = path.join(dir, 'global-all');
    const bin = await fs.mkdtemp(path.join(dir, 'bin-'));
    // No container engine answers, so `volumes --all` lists nothing after it has read the projects.
    await fs.writeFile(path.join(bin, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { PORTLER_GLOBAL_DIR: global, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const service = `${NEWER_LINE}services:\n  api:\n    command: ${JSON.stringify(KEEPS_RUNNING)}\n`;
    const loads = await project(service);
    const fails = await project(service);
    try {
      for (const cwd of [loads, fails]) assert.equal(portler(cwd, ['up', '--detach'], env).status, 0);
      await fs.appendFile(path.join(fails, 'portler.yml'), '    future_key: 1\n');
      const text = portler(dir, ['ps', '--all'], env);
      assert.doesNotMatch(text.stderr, /written for Portler|open an issue/);
      assert.match(text.stderr, /^\[portler\] warning: [^\n]*: unknown key "services\.api\.future_key"; [^\n]*\n$/);
      const json = portler(dir, ['ps', '--all', '--json'], env);
      assert.equal(json.stderr, text.stderr);
      const errors = (JSON.parse(json.stdout) as { projects: Array<{ config: { error: string | null } }> }).projects.map((entry) => entry.config.error);
      assert.equal(errors.filter((error) => error === null).length, 1);
      assert.equal(errors.filter((error) => error?.startsWith('unknown key "services.api.future_key"; ') && !error.includes('\n')).length, 1);
      for (const args of [['down', '--all'], ['down', '--all', '--json'], ['volumes', '--all'], ['volumes', '--all', '--json']]) {
        const run = portler(dir, args, env);
        assert.doesNotMatch(`${run.stderr}${run.stdout}`, /written for Portler|open an issue|To update/, args.join(' '));
      }
    } finally {
      await fs.writeFile(path.join(fails, 'portler.yml'), service);
      for (const cwd of [loads, fails]) portler(cwd, ['down'], env);
    }
  });

  it('forgets the printer and what it warned of when a process runs a second command', async () => {
    const cwd = await project(`${NEWER_LINE}services:\n  api: {command: x, future_key: 1}\n`);
    const ok = await project(`${NEWER_LINE}services:\n  api: {command: x}\n`);
    const warnings: string[] = [];
    const out = process.stdout.write;
    try {
      warnOfNewerPortler((text) => warnings.push(text));
      await loadConfig(ok);
      await loadConfig(ok);
      assert.equal(warnings.length, 1);
      // Under the notice of this run, an unknown value says nothing about updating.
      assert.equal(new UnknownConfigError('a').message, 'a');
      await assert.rejects(loadConfig(cwd), /^UnknownConfigError: unknown key [^\n]*\n {2}portler\.yml is written for Portler 0\.1\.0 [^\n]*\n {2}To run this project as it is, install Portler 0\.1\.0: [^\n]*\n[^\n]*$/);

      process.stdout.write = (() => true) as typeof process.stdout.write;
      assert.equal(await main(['--version']), 0);
      process.stdout.write = out;
      await loadConfig(ok);
      assert.equal(warnings.length, 1);
      assert.equal(new UnknownConfigError('a').message, ['a', ...hint()].join('\n'));

      warnOfNewerPortler((text) => warnings.push(text));
      await loadConfig(ok);
      assert.equal(warnings.length, 2);
    } finally {
      process.stdout.write = out;
      warnOfNewerPortler(undefined);
    }
  });

  it('names the install command that fits how Portler was installed, and only npm for a release without a binary', () => {
    assert.deepEqual(installCommandsFor('binary', '0.6.0'), [script('0.6.0')]);
    assert.deepEqual(installCommandsFor('npm', '0.6.0'), ['npm install -g portler@0.6.0']);
    assert.deepEqual(installCommandsFor('npx', '0.6.0'), ['npx portler@0.6.0']);
    assert.deepEqual(installCommandsFor('project', '0.6.0'), ['npm install portler@0.6.0 in the project that depends on it']);
    assert.deepEqual(installCommandsFor('source', '0.6.0'), [script('0.6.0'), 'npm install -g portler@0.6.0']);
    for (const kind of ['binary', 'npm', 'source'] as const) assert.deepEqual(installCommandsFor(kind, '0.5.1'), ['npm install -g portler@0.5.1']);
    assert.deepEqual(installCommandsFor('npx', '0.5.1'), ['npx portler@0.5.1']);
    assert.deepEqual(installCommandsFor('project', '0.5.1'), ['npm install portler@0.5.1 in the project that depends on it']);
  });
});
