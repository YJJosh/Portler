/** The interactive app as an add-on file: install, offer, remove, update and run, against a local releases page. */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it, type TestContext } from 'node:test';
import { commandInteractive, offerInstall } from '../src/cli/commands/interactive.ts';
import { updateBinary } from '../src/cli/commands/update.ts';
import { parseArgs, UsageError } from '../src/cli/args.ts';
import { runInteractive } from '../src/cli/interactive.ts';
import { VERSION } from '../src/constants.ts';
import { ADDON_FILE, addonHeader, addonPath, addonVersions, installAddon, lookupAddon, readAddon, removeAddon, rootProblem } from '../src/interactive/addon.ts';
import { resetNetworkSettings } from '../src/net/settings.ts';

const ARCHIVE = `portler-${process.platform}-${process.arch}.tar.gz`;
const NEXT = '99.0.0';
const entry = path.resolve(import.meta.dirname, '..', 'bin', 'portler.ts');
const saved = { ...process.env };
let dir: string;
let global: string;
let server: http.Server;
let routes: Map<string, { status?: number; body?: Buffer | string; hang?: boolean }>;
let requests: string[];

/** An app file whose code prints its arguments and what `require` gives it. */
function app(version: string, code = 'process.stdout.write(`app ${process.argv.slice(2).join(" ")} ${typeof require("node:fs").readFileSync} ${typeof require("events").once}\\n`);'): string {
  return `${addonHeader(version)}\n${code}\n`;
}

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/** Puts `files` on the releases page as release `version`, with their SHA256SUMS. */
function publish(version: string, files: Record<string, Buffer | string>, sums = files): void {
  for (const [name, body] of Object.entries(files)) routes.set(`/download/v${version}/${name}`, { body });
  routes.set(`/download/v${version}/SHA256SUMS`, { body: Object.entries(sums).map(([name, body]) => `${sha256(body)}  ${name}\n`).join('') });
}

async function archive(version: string): Promise<Buffer> {
  const work = await fs.mkdtemp(path.join(dir, 'archive-'));
  await fs.writeFile(path.join(work, 'portler'), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  execFileSync('tar', ['-czf', path.join(work, 'out.tar.gz'), '-C', work, 'portler']);
  return fs.readFile(path.join(work, 'out.tar.gz'));
}

async function binary(): Promise<string> {
  const target = path.join(await fs.mkdtemp(path.join(dir, 'bin-')), 'portler');
  await fs.writeFile(target, `#!/bin/sh\necho ${VERSION}\n`, { mode: 0o755 });
  return target;
}

const printed = (target: string): string => execFileSync(target, { encoding: 'utf8' }).trim();

async function place(version: string, content = app(version)): Promise<string> {
  const file = path.join(global, 'interactive', version, 'app.js');
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, content, { mode: 0o600 });
  return file;
}

/** Runs `work` and returns what it printed, with a pretended terminal. */
async function atTerminal<T>(t: TestContext, work: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
  const text = { stdout: '', stderr: '' };
  const mocks = (['stdout', 'stderr'] as const).map((name) =>
    t.mock.method(process[name], 'write', (chunk: string | Uint8Array) => {
      text[name] += String(chunk);
      return true;
    }),
  );
  const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
  for (const name of ['stdin', 'stdout'] as const) Object.defineProperty(process[name], 'isTTY', { value: true, configurable: true });
  try {
    return { result: await work(), ...text };
  } finally {
    for (const mock of mocks) mock.mock.restore();
    for (const name of ['stdin', 'stdout'] as const) Object.defineProperty(process[name], 'isTTY', { value: tty[name], configurable: true });
  }
}

function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', entry, ...args], { env: process.env, encoding: 'utf8', timeout: 20_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
    );
  });
}

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-addon-')));
  server = http.createServer((request, response) => {
    requests.push(request.url!);
    const route = routes.get(request.url!.replace(/^\/releases/, ''));
    if (!route) return response.writeHead(404).end();
    const body = Buffer.from(route.body ?? '');
    response.writeHead(route.status ?? 200, { 'content-length': body.length });
    // `hang`: half the file, then nothing.
    if (route.hang) response.write(body.subarray(0, body.length / 2));
    else response.end(body);
  });
  server.on('connection', (socket) => socket.on('error', () => undefined));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

beforeEach(async () => {
  routes = new Map();
  requests = [];
  global = await fs.mkdtemp(path.join(dir, 'global-'));
  process.env = { ...saved, PORTLER_GLOBAL_DIR: global, PORTLER_RELEASES_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/releases`, PATH: '/usr/bin:/bin' };
  delete process.env.CI;
  resetNetworkSettings();
});

after(async () => {
  process.env = saved;
  resetNetworkSettings();
  server.closeAllConnections();
  server.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('interactive app add-on', () => {
  it('installs the app of this version from its release, and runs it with only Node\'s own modules', async (t) => {
    publish(VERSION, { [ADDON_FILE]: app(VERSION) });
    const { result, stdout } = await atTerminal(t, () => commandInteractive(parseArgs(['install'], 'interactive'), 'binary'));
    assert.equal(result, 0);
    assert.match(stdout, new RegExp(`Verified sha256 ${sha256(app(VERSION))}`));
    assert.equal(await fs.readFile(addonPath(VERSION), 'utf8'), app(VERSION));
    assert.deepEqual(await fs.readdir(path.join(global, 'interactive')), [VERSION], 'no staging folder stays');
    const run = await cli('__interactive', 'up');
    assert.deepEqual([run.code, run.stdout], [0, 'app up function function\n'], run.stderr);

    await place(VERSION, app(VERSION, 'require("./other.js");'));
    assert.match((await cli('__interactive')).stderr, /asked for "\.\/other\.js", which is not part of Node\.js/);
  });

  it('leaves nothing, or the app that was there, when the download fails a check', async () => {
    const other = app('0.0.1');
    const cases: Array<[() => void, RegExp]> = [
      [() => publish(VERSION, { [ADDON_FILE]: app(VERSION) }, { [ADDON_FILE]: 'something else' }), /does not match its published checksum/],
      [() => publish(VERSION, { [ADDON_FILE]: other }), /the downloaded .* is the interactive app of portler "0\.0\.1", not of .*; nothing was installed/],
      [() => publish(VERSION, { [ADDON_FILE]: '<html>login</html>' }), /is not the interactive app/],
    ];
    for (const present of [undefined, app(VERSION, '// the old one')]) {
      if (present) await place(VERSION, present);
      for (const [serve, error] of cases) {
        serve();
        await assert.rejects(async () => installAddon(await lookupAddon(VERSION)), error);
        assert.equal(await fs.readFile(addonPath(VERSION), 'utf8').catch(() => undefined), present);
        assert.deepEqual(await fs.readdir(path.join(global, 'interactive')), present ? [VERSION] : []);
      }
    }
  });

  it('names the request and the time when the release does not answer', async (t) => {
    t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('late', 'TimeoutError')));
    await assert.rejects(lookupAddon(VERSION), /SHA256SUMS did not answer within 15 s$/);
  });

  it('says when the release has no app, before it asks', async () => {
    publish(VERSION, { 'install.sh': 'x' });
    await assert.rejects(
      offerInstall(() => assert.fail('asked')),
      new RegExp(`the release ${VERSION.replaceAll('.', '\\.')} of portler has no interactive app`),
    );
    routes.clear();
    await assert.rejects(offerInstall(() => assert.fail('asked')), /SHA256SUMS.* answered 404 Not Found/);
  });

  it('asks once with the size: Enter and yes install, anything else and the end of the input do not, Ctrl-C exits 130', async (t) => {
    publish(VERSION, { [ADDON_FILE]: app(VERSION, `/*${'x'.repeat(470_000)}*/`) });
    for (const [answer, code] of [['n', 1], ['later', 1], [undefined, 130], ['', undefined], [' YES', undefined]] as const) {
      const questions: string[] = [];
      const { result } = await atTerminal(t, () =>
        offerInstall(async (question) => {
          questions.push(question);
          return answer;
        }),
      );
      assert.equal(result, code, String(answer));
      assert.deepEqual(questions, ['The interactive app is not installed (0.5 MB). Install it now? [Y/n] ']);
      assert.equal(removeAddon(VERSION), code === undefined, String(answer));
    }
  });

  it('-i in the binary opens the add-on before the PATH command, offers it only when both are missing, and not in CI', async (t) => {
    const bin = path.join(dir, 'path-bin');
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, 'portler-interactive'), '#!/bin/sh\nexit 21\n', { mode: 0o755 });
    const never = () => assert.fail('offered');
    const open = async (offer: () => Promise<number | undefined>) => (await atTerminal(t, () => runInteractive([], { kind: 'binary', offer }))).result;

    await place(VERSION, app(VERSION, 'process.exit(22)'));
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    assert.equal(await open(never), 22);
    removeAddon(VERSION);
    assert.equal(await open(never), 21);
    process.env.PATH = '/usr/bin:/bin';
    assert.equal(await open(async () => 1), 1);
    assert.equal(await open(async () => void (await place(VERSION, app(VERSION, 'process.exit(23)')))), 23, 'opens right after the install');
    removeAddon(VERSION);
    process.env.CI = 'true';
    await assert.rejects(open(never), /run "portler interactive install"/);
    delete process.env.CI;
    await assert.rejects(atTerminal(t, () => runInteractive([], { kind: 'npm', offer: never })), /not on PATH/);
    assert.deepEqual(requests, []);
  });

  it('-i without a terminal exits 2 with one line and looks nothing up', async () => {
    await assert.rejects(runInteractive([], { kind: 'binary' }), (error: Error) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, /^-i needs a terminal.*run "portler interactive install"$/);
      return true;
    });
    assert.deepEqual(requests, []);
  });

  it('downloads nothing when the admin policy turns updates off, and gives its message', async (t) => {
    const policy = path.join(dir, 'policy.yml');
    await fs.writeFile(policy, 'version: 1\nupdates: { self_update: false, message: Use the company package }\n', { mode: 0o644 });
    process.env.PORTLER_POLICY_FILE = policy;
    resetNetworkSettings();
    publish(VERSION, { [ADDON_FILE]: app(VERSION) });
    await assert.rejects(offerInstall(() => assert.fail('asked')), /admin policy does not allow it\. Use the company package/);
    await assert.rejects(atTerminal(t, () => commandInteractive(parseArgs(['install'], 'interactive'), 'binary')), /Use the company package/);
    await assert.rejects(runInteractive([], { kind: 'binary' }), (error: Error) => !error.message.includes('interactive install'));
    const status = await atTerminal(t, () => commandInteractive(parseArgs([], 'interactive'), 'binary'));
    assert.match(status.stdout, /admin policy does not allow the install/);
    assert.deepEqual(requests, []);
  });

  it('downloads nothing under a policy too new to read, with its message when that turns updates off', async (t) => {
    const policy = path.join(dir, 'newer-policy.yml');
    process.env.PORTLER_POLICY_FILE = policy;
    publish(VERSION, { [ADDON_FILE]: app(VERSION) });
    for (const [updates, error] of [['updates: { self_update: false, message: Use the package }', /Use the package/], ['updates: { self_update: true }', /update Portler to a version that reads it/]] as const) {
      await fs.writeFile(policy, `version: 99\n${updates}\n`, { mode: 0o644 });
      for (const work of [() => offerInstall(() => assert.fail('asked')), () => commandInteractive(parseArgs(['install'], 'interactive'), 'binary')]) {
        resetNetworkSettings();
        await assert.rejects(atTerminal(t, work), error);
      }
    }
    assert.deepEqual(requests, []);
    const status = await cli('interactive');
    assert.equal(status.code, 0, status.stderr);
  });

  it('-i opens nothing under a broken policy, also when the app is installed', async () => {
    const policy = path.join(dir, 'broken-policy.yml');
    await fs.writeFile(policy, 'version: 1\nunknown_key: true\n', { mode: 0o644 });
    process.env.PORTLER_POLICY_FILE = policy;
    await place(VERSION);
    const open = await cli('-i');
    assert.equal(open.code, 1);
    assert.match(open.stderr, /unknown_key/);
  });

  it('goes through the mirror rules', async () => {
    publish(VERSION, { [ADDON_FILE]: app(VERSION) });
    const releases = process.env.PORTLER_RELEASES_URL!;
    process.env.PORTLER_RELEASES_URL = 'https://releases.example/portler';
    process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ 'https://releases.example/portler/': `${releases}/` });
    resetNetworkSettings();
    await installAddon(await lookupAddon(VERSION));
    assert.equal(readAddon()?.code, app(VERSION));
  });

  it('runs only a regular file for this version', async () => {
    assert.equal(readAddon(), undefined);
    const file = await place(VERSION, app('0.0.1'));
    assert.throws(() => readAddon(), /is the interactive app of portler "0\.0\.1"/);
    await fs.writeFile(file, 'x');
    assert.throws(() => readAddon(), /is not the interactive app/);
    const elsewhere = path.join(dir, 'elsewhere.js');
    await fs.writeFile(elsewhere, app(VERSION));
    await fs.rm(file);
    await fs.symlink(elsewhere, file);
    assert.throws(() => readAddon(), /cannot read the interactive app/);
    await fs.rm(file);
    execFileSync('mkfifo', [file]);
    assert.throws(() => readAddon(), /is not the file Portler installed/);
  });

  it('runs and installs nothing where others can write, or behind a linked folder', async () => {
    publish(VERSION, { [ADDON_FILE]: app(VERSION) });
    const release = await lookupAddon(VERSION);
    const file = await installAddon(release);
    const [folder, root] = [path.dirname(file), path.join(global, 'interactive')];
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    for (const target of [file, folder, root]) {
      const { mode } = await fs.stat(target);
      await fs.chmod(target, mode | 0o020);
      assert.throws(() => readAddon(), /can be changed by other users/, target);
      if (target !== file) await assert.rejects(installAddon(release), /can be changed by other users/, target);
      await fs.chmod(target, mode);
    }
    const elsewhere = path.join(dir, 'linked-root');
    await fs.rename(root, elsewhere);
    await fs.symlink(elsewhere, root);
    assert.throws(() => readAddon(), /is not a folder/);
    await assert.rejects(installAddon(release), /is not a folder/);
    assert.equal(removeAddon(VERSION), false);
    assert.equal(await fs.readFile(path.join(elsewhere, VERSION, 'app.js'), 'utf8'), app(VERSION));
  });

  it('runs no other user\'s file, and tells root to run as that user', async (t) => {
    const file = await place(VERSION);
    const { uid } = await fs.stat(file);
    if (uid === 0) return t.skip('runs as root');
    let me = uid + 1;
    t.mock.method(process as { getuid: () => number }, 'getuid', () => me);
    assert.throws(() => readAddon(), /belongs to another user \(uid \d+\); delete it/);
    me = 0;
    assert.throws(() => readAddon(), /belongs to another user \(uid \d+\); run portler as that user, not as root$/);
  });

  it('survives several installs at once', async () => {
    publish(VERSION, { [ADDON_FILE]: app(VERSION) });
    const release = await lookupAddon(VERSION);
    await Promise.all(Array.from({ length: 6 }, () => installAddon(release)));
    assert.equal(readAddon()?.code, app(VERSION));
    assert.deepEqual(await fs.readdir(path.join(global, 'interactive')), [VERSION]);
  });

  it('leaves nothing behind when Ctrl-C ends the download', async () => {
    publish(VERSION, { [ADDON_FILE]: app(VERSION) });
    const release = await lookupAddon(VERSION);
    routes.set(`/download/v${VERSION}/${ADDON_FILE}`, { body: app(VERSION), hang: true });
    const script = path.join(dir, 'interrupted.ts');
    await fs.writeFile(script, `import { installAddon } from ${JSON.stringify(path.resolve(import.meta.dirname, '..', 'src', 'interactive', 'addon.ts'))};\nawait installAddon(${JSON.stringify(release)});\n`);
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script], { env: process.env, stdio: 'ignore' });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const root = path.join(global, 'interactive');
    const staged = async (): Promise<boolean> => {
      for (const name of await fs.readdir(root).catch(() => [])) if ((await fs.stat(path.join(root, name, 'app.js')).catch(() => undefined))?.size) return true;
      return false;
    };
    try {
      for (const deadline = Date.now() + 20_000; !(await staged()); ) {
        assert.ok(Date.now() < deadline, 'the download never started');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      child.kill('SIGINT');
      assert.equal(await exited, 130);
      assert.deepEqual(await fs.readdir(root), []);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('refuses as root to write into another user\'s global folder', async (t) => {
    t.mock.method(process as { getuid: () => number }, 'getuid', () => 0);
    const owner = (await fs.stat(global)).uid;
    const problem = await rootProblem();
    if (owner === 0) assert.equal(problem, undefined);
    else assert.match(problem!, /belongs to another user.*not as root/);
  });

  it('remove deletes only the app files', async (t) => {
    await place(VERSION);
    await place('0.0.1');
    const own = path.join(global, 'interactive', 'notes');
    await fs.mkdir(own);
    await fs.mkdir(path.join(global, 'interactive', '0.0.3', 'app.js'), { recursive: true });
    const killed = path.join(global, 'interactive', '.install-abc123');
    await fs.mkdir(killed);
    await fs.utimes(killed, new Date(0), new Date(0));
    const linked = path.join(dir, 'linked');
    await fs.mkdir(linked, { recursive: true });
    await fs.writeFile(path.join(linked, 'app.js'), 'mine');
    await fs.symlink(linked, path.join(global, 'interactive', '0.0.2'));
    const { stdout } = await atTerminal(t, () => commandInteractive(parseArgs(['remove'], 'interactive'), 'binary'));
    assert.match(stdout, /^Removed the interactive app \(for portler 0\.0\.1, /);
    assert.deepEqual((await fs.readdir(path.join(global, 'interactive'))).sort(), ['0.0.2', '0.0.3', 'notes']);
    assert.equal(await fs.readFile(path.join(linked, 'app.js'), 'utf8'), 'mine');
  });

  it('shows what is installed, also as JSON, and refuses other words', async (t) => {
    const show = async (args: string[], kind: 'binary' | 'npm') => (await atTerminal(t, () => commandInteractive(parseArgs(args, 'interactive'), kind))).stdout;
    assert.match(await show([], 'binary'), /not installed\. Install it with: portler interactive install/);
    const file = await place(VERSION);
    assert.match(await show([], 'binary'), new RegExp(`for portler ${VERSION.replaceAll('.', '\\.')} is installed .*app\\.js`));
    assert.deepEqual(JSON.parse(await show(['--json'], 'binary')), { portler: VERSION, app: 'addon', file, addonVersions: [VERSION] });
    assert.equal(JSON.parse(await show(['--json'], 'npm')).app, null);
    for (const words of [['nope'], ['install', 'x'], ['install', '--json']]) await assert.rejects(commandInteractive(parseArgs(words, 'interactive'), 'binary'), UsageError);
    const npm = await atTerminal(t, () => commandInteractive(parseArgs(['install'], 'interactive'), 'npm'));
    assert.equal(npm.result, 1);
    assert.match(npm.stderr, /with this copy of Portler, build it from a Portler checkout and put portler-interactive on your PATH: https:\S+\/guide\/interactive\n$/);
  });
});

describe('portler update with the interactive app installed', () => {
  it('replaces both, and the app file of the old version goes', async () => {
    const target = await binary();
    await place(VERSION);
    publish(NEXT, { [ARCHIVE]: await archive(NEXT), [ADDON_FILE]: app(NEXT) });
    await updateBinary(target, NEXT, () => undefined);
    assert.equal(printed(target), NEXT);
    assert.deepEqual(addonVersions(), [NEXT]);
    assert.equal(readAddon(NEXT)?.code, app(NEXT));
  });

  it('says that nothing was changed before the advice of an error that has one', async () => {
    const target = await binary();
    await place(VERSION);
    const config = path.join(global, 'config.yml');
    await fs.writeFile(config, 'future_key: 1\n');
    resetNetworkSettings();
    await assert.rejects(updateBinary(target, NEXT, () => undefined), (error: Error) => {
      const lines = error.message.split('\n');
      assert.equal(lines.length, 3, error.message);
      assert.match(lines[0]!, /config\.yml: unknown key "future_key"; use .*; nothing was changed\. To update portler without the interactive app, run "portler interactive remove" first$/);
      assert.match(lines[1]!, /^ {2}You are on Portler \S+; a newer release may support this\. To update, run: /);
      assert.match(lines[2]!, /^ {2}If it still fails on the newest Portler, open an issue at /);
      return true;
    });
    assert.equal(printed(target), VERSION);
  });

  it('keeps the old pair when either part fails', async () => {
    const target = await binary();
    await place(VERSION);
    const [good, wrong] = [await archive(NEXT), await archive('98.0.0')];
    const cases: Array<[() => void, RegExp]> = [
      [() => publish(NEXT, { [ARCHIVE]: good }), /has no interactive app.*nothing was changed.*portler interactive remove/],
      [() => publish(NEXT, { [ARCHIVE]: good, [ADDON_FILE]: app(NEXT) }, { [ARCHIVE]: good, [ADDON_FILE]: 'other' }), /does not match its published checksum/],
      [() => publish(NEXT, { [ARCHIVE]: good, [ADDON_FILE]: app(VERSION) }), /is the interactive app of portler/],
      [() => publish(NEXT, { [ARCHIVE]: wrong, [ADDON_FILE]: app(NEXT) }), /contains portler "98\.0\.0"/],
    ];
    for (const [serve, error] of cases) {
      serve();
      await assert.rejects(updateBinary(target, NEXT, () => undefined), error);
      assert.equal(printed(target), VERSION);
      assert.deepEqual(addonVersions(), [VERSION]);
      assert.deepEqual(await fs.readdir(path.dirname(target)), ['portler']);
      assert.deepEqual(await fs.readdir(path.join(global, 'interactive')), [VERSION]);
    }
    // The last step, the rename of the binary, fails: the new app file goes again.
    publish(NEXT, { [ARCHIVE]: good, [ADDON_FILE]: app(NEXT) });
    await fs.rm(target);
    await fs.mkdir(path.join(target, 'full'), { recursive: true });
    await assert.rejects(updateBinary(target, NEXT, () => undefined));
    assert.deepEqual(addonVersions(), [VERSION]);
  });

  it('leaves the app another update installed, and its own once the binary is replaced', async (t) => {
    const target = await binary();
    await place(VERSION);
    const good = await archive(NEXT);
    publish(NEXT, { [ARCHIVE]: good, [ADDON_FILE]: app(NEXT) }, { [ARCHIVE]: 'other', [ADDON_FILE]: app(NEXT) });
    await place(NEXT);
    await assert.rejects(updateBinary(target, NEXT, () => undefined), /does not match/);
    assert.ok(addonVersions().includes(NEXT));
    removeAddon(NEXT);

    publish(NEXT, { [ARCHIVE]: good, [ADDON_FILE]: app(NEXT) });
    const rm = fs.rm;
    t.mock.method(fs, 'rm', async (file: string, options: object) => {
      if (file.includes('.portler-update-')) throw new Error('cleanup failed');
      return rm(file, options);
    });
    await assert.rejects(updateBinary(target, NEXT, () => undefined), /cleanup failed/);
    assert.equal(printed(target), NEXT);
    assert.ok(addonVersions().includes(NEXT));
  });

  it('installs and updates with modes only the user can write, whatever the umask', async () => {
    const target = await binary();
    publish(VERSION, { [ADDON_FILE]: app(VERSION) });
    publish(NEXT, { [ARCHIVE]: await archive(NEXT), [ADDON_FILE]: app(NEXT) });
    const modes = (version: string) =>
      Promise.all([path.join(global, 'interactive'), path.dirname(addonPath(version)), addonPath(version)].map(async (file) => (await fs.stat(file)).mode & 0o777));
    const umask = process.umask(0);
    try {
      await installAddon(await lookupAddon(VERSION));
      assert.deepEqual(await modes(VERSION), [0o700, 0o700, 0o600]);
      assert.equal(readAddon()?.code, app(VERSION));
      await updateBinary(target, NEXT, () => undefined);
      assert.deepEqual(await modes(NEXT), [0o700, 0o700, 0o600]);
      assert.equal(readAddon(NEXT)?.code, app(NEXT));
    } finally {
      process.umask(umask);
    }
  });

  it('asks for no app when none is installed', async () => {
    const target = await binary();
    publish(NEXT, { [ARCHIVE]: await archive(NEXT) });
    await updateBinary(target, NEXT, () => undefined);
    assert.equal(printed(target), NEXT);
    assert.ok(!requests.some((url) => url.endsWith(ADDON_FILE)));
  });
});
