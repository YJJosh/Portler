import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, it, type TestContext } from 'node:test';
import { parseArgs } from '../src/cli/args.ts';
import { commandLogs } from '../src/cli/commands/logs.ts';
import { startPhase } from '../src/cli/commands/up.ts';
import { loadConfig } from '../src/config/index.ts';
import { PROXY_SERVICE_NAME } from '../src/constants.ts';
import { releasePorts } from '../src/ports/index.ts';
import { lastLogLines } from '../src/readiness/index.ts';
import { limitServiceLog, olderLogPath, openServiceLog, serviceLogPath } from '../src/process/logs.ts';
import { stopServices } from '../src/process/index.ts';
import { spawnService } from '../src/process/spawn.ts';
import { withLifecycleLock } from '../src/state/lock.ts';

let projectDir: string;
let previousCwd: string;
let previousGlobalDir: string | undefined;

beforeEach(async () => {
  previousCwd = process.cwd();
  previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
  projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-logs-')));
  process.env.PORTLER_GLOBAL_DIR = path.join(projectDir, 'global');
  process.chdir(projectDir);
  await fs.writeFile('portler.yml', 'services:\n  api:\n    command: printf "$MARK"\n  db:\n    image: alpine:3.20\n');
  await fs.mkdir(path.dirname(serviceLogPath(projectDir, 'api')), { recursive: true });
});

afterEach(async () => {
  process.chdir(previousCwd);
  if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
  await fs.rm(projectDir, { recursive: true, force: true });
});

it('gives each detached service start a new log generation', async () => {
  const config = await loadConfig(projectDir);
  const logPath = serviceLogPath(projectDir, 'api');
  const start = async (mark: string) => {
    const child = spawnService(config, config.services.api!, { PATH: process.env.PATH ?? '', MARK: mark }, new Set(), undefined, {}, false, logPath);
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
  };
  await start('AAA\n');
  const first = await fs.stat(logPath);
  // A writer still holding the old inode must not append to the new run's log.
  const old = await fs.open(logPath, 'a');
  try {
    await start('BBB\n');
    const second = await fs.stat(logPath);
    assert.notEqual(second.ino, first.ino);
    assert.equal(second.size, first.size);
    await old.write('old run\n');
    assert.equal(await fs.readFile(logPath, 'utf8'), 'BBB\n');
    assert.deepEqual((await fs.readdir(path.dirname(logPath))).filter((name) => name.endsWith('.tmp')), []);
  } finally {
    await old.close();
  }
});

it('follows equal-length and larger replacements made entirely between polls, and in-place shrink', async (t) => {
  const logPath = serviceLogPath(projectDir, 'api');
  await fs.writeFile(logPath, 'AAA\n');
  let output = '';
  t.mock.method(process.stdout, 'write', (chunk: string | Buffer) => {
    output += chunk.toString();
    return true;
  });

  // Each setTimeout call means that poll's file I/O is done. The test replaces
  // the log while the sleep is held, then runs the next poll itself: no clock race.
  let release: () => void;
  let polled: () => void;
  let pollFinished = new Promise<void>((resolve) => { polled = resolve; });
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
    assert.equal(ms, 250);
    release = callback;
    polled();
    return {};
  });
  const errors: unknown[] = [];
  const oldListeners = [...process.stdout.rawListeners('error'), ...process.stderr.rawListeners('error')];
  void commandLogs(parseArgs(['api', '--follow'], 'logs')).catch((error) => {
    errors.push(error);
    polled();
  });
  const nextPoll = async () => {
    pollFinished = new Promise<void>((resolve) => { polled = resolve; });
    release();
    await pollFinished;
    assert.deepEqual(errors, []);
  };
  try {
    await pollFinished;
    assert.equal(String(output), '[api] AAA\n');
    await fs.writeFile(`${logPath}.new`, 'BBB\n');
    await fs.rename(`${logPath}.new`, logPath);
    await nextPoll();
    assert.equal(String(output), '[api] AAA\n[api] BBB\n');

    await fs.writeFile(`${logPath}.new`, 'CCC\nextra\n');
    await fs.rename(`${logPath}.new`, logPath);
    await nextPoll();
    assert.equal(String(output), '[api] AAA\n[api] BBB\n[api] CCC\n[api] extra\n');

    await fs.appendFile(logPath, 'not read yet\n');
    await fs.copyFile(logPath, olderLogPath(logPath));
    await fs.writeFile(logPath, 'D\n');
    await nextPoll();
    assert.ok(output.endsWith('[api] extra\n[api] not read yet\n[api] D\n'), output);
    // Moved, and longer again than what was printed of it, all between two looks.
    await fs.appendFile(logPath, 'more\n'.repeat(20));
    await fs.copyFile(logPath, `${logPath}.copy`);
    await fs.rename(`${logPath}.copy`, olderLogPath(logPath));
    await fs.writeFile(logPath, 'E\n'.repeat(10));
    await nextPoll();
    assert.ok(output.endsWith(`[api] D\n${'[api] more\n'.repeat(20)}${'[api] E\n'.repeat(10)}`), output);
    output = '';
    await fs.writeFile(logPath, 'D\n');
    await nextPoll();
    assert.equal(String(output), '[api] D\n', 'emptied by hand: nothing is printed twice');
    await fs.appendFile(logPath, 'tail');
    await nextPoll();
    await fs.rm(olderLogPath(logPath));
    await fs.writeFile(`${logPath}.new`, 'EEE\n');
    await fs.rename(`${logPath}.new`, logPath);
    await nextPoll();
    assert.ok(output.endsWith('[api] D\n[api] tail\n[api] EEE\n'));
  } finally {
    // The follower is suspended in a mocked sleep, with no timer or open fd.
    for (const stream of [process.stdout, process.stderr]) {
      for (const listener of stream.rawListeners('error')) {
        if (!oldListeners.includes(listener)) stream.removeListener('error', listener as (error: Error) => void);
      }
    }
  }
});

it("streams only a Docker container labelled for this project and this service, never another one's", async (t) => {
  const pidsDir = path.join(projectDir, '.portler');
  await fs.mkdir(pidsDir, { recursive: true });
  await fs.writeFile(
    path.join(pidsDir, 'pids.json'),
    JSON.stringify({
      version: 1,
      project: projectDir,
      startedAt: new Date().toISOString(),
      services: { db: { pid: 999999, command: 'docker', cwd: projectDir, startedAt: new Date().toISOString(), dockerContainer: 'shared-db' } },
    }),
  );
  const oldPath = process.env.PATH;
  process.env.PATH = `${projectDir}:${oldPath ?? ''}`;
  let output = '';
  t.mock.method(process.stdout, 'write', (chunk: string | Buffer) => {
    output += chunk.toString();
    return true;
  });
  const oldListeners = process.stdout.rawListeners('error');
  try {
    for (const [label, labels, streamed] of [
      ['another project', { 'portler.project': '/other/project', 'portler.service': 'db' }, false],
      ['another service of this project', { 'portler.project': projectDir, 'portler.service': 'api' }, false],
      ['this project, no service label', { 'portler.project': projectDir }, false],
      ['this service', { 'portler.project': projectDir, 'portler.service': 'db' }, true],
    ] as const) {
      await fs.writeFile(
        'docker',
        `#!/bin/sh
if [ "$1" = "inspect" ]; then
  printf '%s\\n' '${JSON.stringify({ id: 'container-id', labels, running: true })}'
  exit 0
fi
if [ "$1" = "logs" ]; then
  printf 'CONTAINER-OUTPUT\\n'
  exit 0
fi
exit 1
`,
        { mode: 0o755 },
      );
      output = '';
      assert.equal(await commandLogs(parseArgs(['db'], 'logs')), streamed ? 0 : 1, label);
      assert.equal(output.includes('CONTAINER-OUTPUT'), streamed, label);
    }
  } finally {
    process.env.PATH = oldPath;
    for (const listener of process.stdout.rawListeners('error')) {
      if (!oldListeners.includes(listener)) process.stdout.removeListener('error', listener as (error: Error) => void);
    }
  }
});

const proxyConfig = (command: string) =>
  ['services:', '  api:', `    command: ${command}`, '    port: 3000', '    port_env: PORT', 'proxy:', '  routes:', '    /: api', ''].join('\n');

async function runLogs(t: TestContext, argv: string[]): Promise<{ code: number; output: string }> {
  let output = '';
  const write = t.mock.method(process.stdout, 'write', (chunk: string | Buffer) => {
    output += chunk.toString();
    return true;
  });
  const oldListeners = process.stdout.rawListeners('error');
  try {
    return { code: await commandLogs(parseArgs(argv, 'logs')), output };
  } finally {
    write.mock.restore();
    for (const listener of process.stdout.rawListeners('error')) {
      if (!oldListeners.includes(listener)) process.stdout.removeListener('error', listener as (error: Error) => void);
    }
  }
}

it('writes the detached proxy output to a private proxy.log that "logs proxy" prints', { timeout: 15_000 }, async (t) => {
  await fs.writeFile('server.cjs', "require('node:net').createServer((s) => s.on('error', () => {})).listen(Number(process.env.PORT), '127.0.0.1');\n");
  await fs.writeFile('portler.yml', proxyConfig(`exec "${process.execPath}" server.cjs`));
  const config = await loadConfig(projectDir);
  const logPath = serviceLogPath(projectDir, PROXY_SERVICE_NAME);
  try {
    await withLifecycleLock(projectDir, () => startPhase(config, 'local', [], { detach: true }));
    // Readiness passes once the proxy listens, which can be just before it prints its routes.
    let content = await fs.readFile(logPath, 'utf8');
    for (let tries = 0; tries < 40 && !content.includes('route / -> api'); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      content = await fs.readFile(logPath, 'utf8');
    }
    assert.match(content, /^listening on http:\/\/127\.0\.0\.1:\d+\nroute \/ -> api /);
    assert.equal((await fs.stat(logPath)).mode & 0o777, 0o600);

    const { code, output } = await runLogs(t, ['proxy']);
    assert.equal(code, 0);
    assert.match(output, /^\[proxy\] listening on http:\/\/127\.0\.0\.1:\d+\n\[proxy\] route \/ -> api /);
  } finally {
    await stopServices(projectDir, undefined, { force: true });
    await releasePorts(projectDir);
  }
});

it('includes proxy.log in "logs" without names', async (t) => {
  await fs.writeFile('portler.yml', proxyConfig('sleep 1'));
  await fs.writeFile(serviceLogPath(projectDir, 'api'), 'api line\n');
  await fs.writeFile(serviceLogPath(projectDir, PROXY_SERVICE_NAME), 'proxy line\n');
  const { code, output } = await runLogs(t, []);
  assert.equal(code, 0);
  assert.equal(output, '[api] api line\n[proxy] proxy line\n');
});

it('rejects "proxy" without a proxy block and other unknown names', async (t) => {
  await fs.writeFile(serviceLogPath(projectDir, PROXY_SERVICE_NAME), 'stale\n');
  await assert.rejects(runLogs(t, ['proxy']), /unknown service "proxy"/);
  await fs.writeFile('portler.yml', proxyConfig('sleep 1'));
  await assert.rejects(runLogs(t, ['proxi']), /unknown service "proxi"/);
});

it('prints only the last --tail lines, also when they start in an earlier read', async (t) => {
  const lines = Array.from({ length: 30_000 }, (_, index) => `line ${index}`);
  await fs.writeFile(serviceLogPath(projectDir, 'api'), `${lines.join('\n')}\n`);
  const last = await runLogs(t, ['api', '--tail', '20000']);
  assert.equal(last.code, 0);
  assert.equal(last.output, lines.slice(-20_000).map((line) => `[api] ${line}\n`).join(''));
  assert.equal((await runLogs(t, ['api', '--tail=0'])).output, '');
  assert.equal((await runLogs(t, ['api', '--tail', '99999'])).output.split('\n').length - 1, 30_000);
  await fs.writeFile(serviceLogPath(projectDir, 'api'), 'a\nb\npartial');
  assert.equal((await runLogs(t, ['api', '--tail', '2'])).output, '[api] b\n[api] partial\n');
});

it('prints the lines moved out of a full log before those in it, also for --tail', async (t) => {
  const logPath = serviceLogPath(projectDir, 'api');
  await fs.writeFile(olderLogPath(logPath), 'a\nb\ncut in ');
  await fs.writeFile(logPath, 'two\nd\n');
  assert.equal((await runLogs(t, ['api'])).output, '[api] a\n[api] b\n[api] cut in two\n[api] d\n');
  assert.equal((await runLogs(t, ['api', '--tail', '1'])).output, '[api] d\n');
  assert.equal((await runLogs(t, ['api', '--tail', '2'])).output, '[api] cut in two\n[api] d\n');
  assert.equal((await runLogs(t, ['api', '--tail=0'])).output, '');
  assert.equal((await runLogs(t, ['api', '--tail', '3'])).output, '[api] b\n[api] cut in two\n[api] d\n');
  await fs.writeFile(logPath, '');
  await fs.writeFile(olderLogPath(logPath), 'a\nb\nc\n');
  assert.equal((await runLogs(t, ['api', '--tail', '2'])).output, '[api] b\n[api] c\n');
  await fs.writeFile(logPath, 'd\n');
  assert.deepEqual(lastLogLines(logPath, 3), ['b', 'c', 'd'], 'as a failed start shows them');
});

it('keeps the log of a running service at its limit, and stops with the service', async () => {
  const logPath = serviceLogPath(projectDir, 'api');
  await fs.writeFile(olderLogPath(logPath), 'an earlier run\n');
  const logFd = openServiceLog(logPath);
  await assert.rejects(fs.stat(olderLogPath(logPath)), { code: 'ENOENT' });
  const writer = spawn('i=0; while :; do i=$((i + 1)); echo "line $i"; [ $((i % 200)) -ne 0 ] || sleep 0.02; done', { shell: true, detached: true, stdio: ['ignore', logFd, logFd] });
  const limiters = async (): Promise<string> => {
    const ps = spawn('ps', ['-A', '-ww', '-o', 'args='], { stdio: ['ignore', 'pipe', 'inherit'] });
    let text = '';
    for await (const chunk of ps.stdout) text += String(chunk);
    return text.split('\n').filter((line) => line.includes('portler-log-limit') && line.includes(logPath)).join('\n');
  };
  try {
    // A link where the older part goes is replaced, not written through.
    await fs.mkdir(path.join(projectDir, 'elsewhere'));
    await fs.symlink(path.join(projectDir, 'elsewhere'), olderLogPath(logPath));
    limitServiceLog(writer.pid!, logPath, logFd, 64 * 1024, 0.05);
    closeSync(logFd);
    let turns = 0;
    let inode: number | undefined;
    for (let last = 0, until = Date.now() + 20_000; turns < 3 && Date.now() < until; ) {
      const { size, ino } = await fs.stat(logPath);
      if (size < last) turns += 1;
      last = size;
      assert.equal(ino, (inode ??= ino), 'the service keeps writing to the same file');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(turns, 3);
    assert.equal((await fs.stat(olderLogPath(logPath))).mode & 0o777, 0o600);
    assert.match(await fs.readFile(olderLogPath(logPath), 'utf8'), /line \d+\nline \d+\n/);
    assert.deepEqual(await fs.readdir(path.join(projectDir, 'elsewhere')), []);
    assert.notEqual(await limiters(), '');
  } finally {
    process.kill(-writer.pid!, 'SIGKILL');
  }
  for (let until = Date.now() + 10_000; (await limiters()) !== '' && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await limiters(), '');
});

it('leaves the log of a new run alone that starts while the old one is moved', async (t) => {
  const logPath = serviceLogPath(projectDir, 'api');
  const logFd = openServiceLog(logPath);
  await fs.writeFile(logPath, 'old\n'.repeat(1000));
  // The new run takes over the name in the middle of the move: right after the copy.
  const bin = path.join(projectDir, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'cp'), `#!/bin/sh\n/bin/cp "$@"\nprintf 'new run\\n' > '${logPath}.next'\nmv '${logPath}.next' '${logPath}'\n`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  t.after(() => (process.env.PATH = previousPath));
  process.env.PATH = `${bin}:${previousPath}`;
  const old = spawn('sleep 30', { shell: true, detached: true, stdio: 'ignore' });
  try {
    limitServiceLog(old.pid!, logPath, logFd, 1024, 0.05);
    closeSync(logFd);
    const names = async (): Promise<string> => (await fs.readdir(path.dirname(logPath))).join();
    for (let until = Date.now() + 10_000; Date.now() < until && !((await fs.readFile(logPath, 'utf8')) === 'new run\n' && (await names()) === 'api.log'); ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(await fs.readFile(logPath, 'utf8'), 'new run\n');
    assert.equal(await names(), 'api.log', 'no copy, link or older part of the old run stays');
  } finally {
    process.kill(-old.pid!, 'SIGKILL');
  }
});

it('prints a log larger than one read and reads no further until a slow reader drains', async (t) => {
  const line = `${'x'.repeat(99)}\n`;
  await fs.writeFile(serviceLogPath(projectDir, 'api'), line.repeat(5_000));
  let output = '';
  const write = t.mock.method(process.stdout, 'write', (chunk: string | Buffer) => {
    output += chunk.toString();
    return false;
  });
  const oldListeners = process.stdout.rawListeners('error');
  try {
    let done = false;
    const finished = commandLogs(parseArgs(['api'], 'logs')).finally(() => (done = true));
    let drains = 0;
    while (!done) {
      const before = output.length;
      await new Promise((resolve) => setTimeout(resolve, 20));
      // One 64 KiB read at most (printed with a 6-byte prefix per 100-byte line), then it waits.
      assert.ok(output.length - before <= 70 * 1024, `read on without a drain: ${output.length - before} bytes`);
      process.stdout.emit('drain');
      drains += 1;
    }
    assert.equal(await finished, 0);
    assert.ok(drains >= 7, `waited ${drains} times`);
  } finally {
    write.mock.restore();
    for (const listener of process.stdout.rawListeners('error')) {
      if (!oldListeners.includes(listener)) process.stdout.removeListener('error', listener as (error: Error) => void);
    }
  }
  assert.equal(output, `[api] ${'x'.repeat(99)}\n`.repeat(5_000));
});

it('counts --tail lines as they are printed: a lone carriage return ends one, an empty redraw does not', async (t) => {
  await fs.writeFile(serviceLogPath(projectDir, 'api'), 'start\n\r10%\r50%\r\r100%\r\ndone\r\n');
  assert.equal((await runLogs(t, ['api', '--tail', '3'])).output, '[api] 50%\n[api] 100%\n[api] done\n');
  assert.equal((await runLogs(t, ['api', '--tail', '9'])).output, '[api] start\n[api] 10%\n[api] 50%\n[api] 100%\n[api] done\n');
  await fs.writeFile(serviceLogPath(projectDir, 'api'), 'a\n\nb\r');
  assert.equal((await runLogs(t, ['api', '--tail', '2'])).output, '[api] \n[api] b\n');
  await fs.writeFile(serviceLogPath(projectDir, 'api'), 'foo\r\r\nbar\r\r\nbaz\r\rqux\r\r');
  assert.equal((await runLogs(t, ['api', '--tail', '3'])).output, '[api] bar\n[api] baz\n[api] qux\n');
});

it('fails and names the log it cannot read, instead of printing nothing', async (t) => {
  await fs.mkdir(serviceLogPath(projectDir, 'api'));
  let errors = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Buffer) => ((errors += chunk.toString()), true));
  const { code, output } = await runLogs(t, ['api']);
  assert.equal(code, 1);
  assert.equal(output, '');
  assert.match(errors, /could not read the log of "api": .*EISDIR/);
  assert.equal(process.exitCode, 1);
  process.exitCode = undefined;
  errors = '';
  assert.equal((await runLogs(t, ['api', '--tail', '0'])).code, 1);
  assert.match(errors, /could not read the log of "api": .*EISDIR/);
  process.exitCode = undefined;
});

it('fails for a log folder it cannot read, instead of saying there are no logs', { skip: process.getuid?.() === 0 && 'root reads any folder' }, async (t) => {
  await fs.writeFile(serviceLogPath(projectDir, 'api'), 'hidden\n');
  const logsFolder = path.dirname(serviceLogPath(projectDir, 'api'));
  let errors = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Buffer) => ((errors += chunk.toString()), true));
  await fs.chmod(logsFolder, 0o000);
  let code: number;
  try {
    ({ code } = await runLogs(t, ['api']));
  } finally {
    await fs.chmod(logsFolder, 0o700);
  }
  assert.equal(code, 1);
  assert.match(errors, /could not read the log of "api": cannot use the project state folder .*\(permission denied for logs\/api\.log\)/);
  process.exitCode = undefined;
});

it('ends a file follow with 1 and names the service when its log cannot be read', async (t) => {
  await fs.mkdir(serviceLogPath(projectDir, 'api'));
  let errors = '';
  t.mock.method(process.stderr, 'write', (chunk: string | Buffer) => ((errors += chunk.toString()), true));
  const { code } = await runLogs(t, ['api', '-f', '--tail', '0']);
  assert.equal(code, 1);
  assert.match(errors, /could not read the log of "api": .*EISDIR/);
  process.exitCode = undefined;
});

it('starts a follow at the last --tail lines, and prints a later run from its start', async (t) => {
  const logPath = serviceLogPath(projectDir, 'api');
  await fs.writeFile(logPath, 'A\nB\nC\n');
  let output = '';
  t.mock.method(process.stdout, 'write', (chunk: string | Buffer) => ((output += chunk.toString()), true));
  // As above: each mocked sleep marks a finished poll, and the test runs the next one.
  let release: () => void;
  let polled: () => void;
  let pollFinished = new Promise<void>((resolve) => { polled = resolve; });
  t.mock.method(globalThis, 'setTimeout', (callback: () => void) => {
    release = callback;
    polled();
    return {};
  });
  const oldListeners = [...process.stdout.rawListeners('error'), ...process.stderr.rawListeners('error')];
  void commandLogs(parseArgs(['api', '-f', '--tail', '1'], 'logs'));
  try {
    await pollFinished;
    assert.equal(output, '[api] C\n');
    await fs.writeFile(`${logPath}.new`, 'X\nY\n');
    await fs.rename(`${logPath}.new`, logPath);
    pollFinished = new Promise<void>((resolve) => { polled = resolve; });
    release!();
    await pollFinished;
    assert.equal(output, '[api] C\n[api] X\n[api] Y\n');
  } finally {
    for (const stream of [process.stdout, process.stderr]) {
      for (const listener of stream.rawListeners('error')) {
        if (!oldListeners.includes(listener)) stream.removeListener('error', listener as (error: Error) => void);
      }
    }
  }
});

// A fake `docker`: `inspect` answers from files in the project (container-id, container-running, container-service;
// docker-down makes it fail as an unreachable daemon), `logs` prints OUT-<id> (+since with --since) and exits with logs-exit.
async function fakeFollowDocker(projectDir: string): Promise<{ set: (name: string, value: string) => Promise<void> }> {
  await fs.writeFile(
    'docker',
    `#!/bin/sh
d="${projectDir}"
if [ "$1" = "inspect" ]; then
  [ -f "$d/docker-down" ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
  case "$*" in *StartedAt*) cat "$d/container-started"; exit 0 ;; esac
  [ -f "$d/next-log" ] && mv "$d/next-log" "$d/.portler/logs/db.log"
  id=$(cat "$d/container-id" 2>/dev/null) || { echo "Error: No such container: $6" >&2; exit 1; }
  printf '{"id":"%s","labels":{"portler.project":"%s","portler.service":"%s"},"running":%s}\\n' "$id" "$d" "$(cat "$d/container-service")" "$(cat "$d/container-running")"
  exit 0
fi
if [ "$1" = "logs" ]; then
  eval "last=\\\${$#}"
  [ -f "$d/fail-silently" ] && { rm "$d/fail-silently"; exit 1; }
  case "$*" in *--since*) printf 'OUT-%s+since=%s\\n' "$last" "$4" ;; *--tail*) printf 'OUT-%s+tail=%s\\n' "$last" "$4" ;; *) printf 'OUT-%s\\n' "$last" ;; esac
  exit "$(cat "$d/logs-exit" 2>/dev/null || echo 0)"
fi
exit 1
`,
    { mode: 0o755 },
  );
  const set = (name: string, value: string) => fs.writeFile(path.join(projectDir, name), value);
  await set('container-service', 'db');
  await set('container-running', 'true');
  await set('container-id', 'id1');
  await set('container-started', 'start-1');
  await fs.writeFile(
    path.join(projectDir, '.portler', 'pids.json'),
    JSON.stringify({
      version: 1,
      project: projectDir,
      startedAt: new Date().toISOString(),
      services: { db: { pid: 999999, command: 'docker', cwd: projectDir, startedAt: new Date().toISOString(), dockerContainer: 'portler-db', runMode: 'docker' } },
    }),
  );
  return { set };
}

// Runs `logs <argv>` with each one-second sleep of the follower held until the test lets it go.
function followPolls(t: TestContext, argv: string[]): { output: () => string; errors: () => string; started: Promise<unknown>; nextPoll: () => Promise<unknown>; ended: Promise<number> } {
  let output = '';
  let errors = '';
  t.mock.method(process.stdout, 'write', (chunk: string | Buffer) => ((output += chunk.toString()), true));
  t.mock.method(process.stderr, 'write', (chunk: string | Buffer) => ((errors += chunk.toString()), true));
  let release: () => void;
  let polled: () => void;
  let pollFinished = new Promise<void>((resolve) => { polled = resolve; });
  t.mock.method(globalThis, 'setTimeout', (callback: () => void) => {
    release = callback;
    polled();
    return {};
  });
  const oldListeners = [...process.stdout.rawListeners('error'), ...process.stderr.rawListeners('error')];
  t.after(() => {
    for (const stream of [process.stdout, process.stderr]) {
      for (const listener of stream.rawListeners('error')) {
        if (!oldListeners.includes(listener)) stream.removeListener('error', listener as (error: Error) => void);
      }
    }
  });
  const ended = commandLogs(parseArgs(argv, 'logs'));
  const failOnEnd = ended.then((code) => {
    throw new Error(`logs -f ended with exit code ${code}`);
  });
  failOnEnd.catch(() => {});
  return {
    output: () => output,
    errors: () => errors,
    started: Promise.race([pollFinished, failOnEnd]),
    nextPoll: () => {
      pollFinished = new Promise<void>((resolve) => { polled = resolve; });
      release!();
      return Promise.race([pollFinished, failOnEnd]);
    },
    ended,
  };
}

it('follows a Docker service into its next container once it runs, the same one again since it stopped, and its next log file', async (t) => {
  const logPath = serviceLogPath(projectDir, 'db');
  await fs.writeFile(logPath, 'DOCKER-RUN\n');
  const { set } = await fakeFollowDocker(projectDir);
  const oldPath = process.env.PATH;
  process.env.PATH = `${projectDir}:${oldPath ?? ''}`;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  const follow = followPolls(t, ['db', '-f']);
  await follow.started;
  assert.equal(follow.output(), '[db] OUT-id1\n');
  await set('container-running', 'false');
  await follow.nextPoll();
  assert.equal(follow.output(), '[db] OUT-id1\n', 'a stopped container is not followed again');
  await set('container-id', 'id2');
  await follow.nextPoll();
  assert.equal(follow.output(), '[db] OUT-id1\n', 'a new container is followed only once it runs');
  await set('container-service', 'api');
  await set('container-running', 'true');
  await follow.nextPoll();
  assert.equal(follow.output(), '[db] OUT-id1\n', "another service's container is never followed");
  await set('container-service', 'db');
  await follow.nextPoll();
  assert.equal(follow.output(), '[db] OUT-id1\n[db] OUT-id2\n');
  await follow.nextPoll();
  assert.match(follow.output(), /^\[db\] OUT-id1\n\[db\] OUT-id2\n\[db\] OUT-id2\+since=\d{4}-\d\d-\d\dT[^\n]+\n$/, 'a container that kept running: only what it printed since');
  await set('container-started', 'start-2');
  await follow.nextPoll();
  assert.match(follow.output(), /\[db\] OUT-id2\+since=start-2\n$/, 'a container started again: its new run, by the daemon clock');
  await set('docker-down', '');
  await follow.nextPoll();
  assert.match(follow.errors(), /warning: could not ask Docker about the container of "db": Cannot connect to the Docker daemon; still waiting for it/);
  await fs.rm(path.join(projectDir, 'docker-down'));
  await set('container-running', 'false');
  // A detached run writes its own file, also when its container exits between two looks.
  await fs.writeFile(`${logPath}.new`, 'NEXT-RUN\n');
  await fs.rename(`${logPath}.new`, logPath);
  await follow.nextPoll();
  assert.match(follow.output(), /\[db\] OUT-id2\+since=start-2\n\[db\] NEXT-RUN\n$/);
});

it('shows the log file of a run that replaced the container while logs -f looked it up', async (t) => {
  await fs.writeFile(serviceLogPath(projectDir, 'db'), 'OLD-RUN\n');
  const { set } = await fakeFollowDocker(projectDir);
  await set('next-log', 'NEXT-RUN\n');
  const oldPath = process.env.PATH;
  process.env.PATH = `${projectDir}:${oldPath ?? ''}`;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  const follow = followPolls(t, ['db', '-f']);
  await follow.started;
  await set('container-running', 'false');
  await follow.nextPoll();
  assert.equal(follow.output(), '[db] OUT-id1\n[db] NEXT-RUN\n');
});

it('asks for the same lines again when docker logs failed before it printed any', async (t) => {
  const { set } = await fakeFollowDocker(projectDir);
  await set('fail-silently', '');
  const oldPath = process.env.PATH;
  process.env.PATH = `${projectDir}:${oldPath ?? ''}`;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  const follow = followPolls(t, ['db', '-f', '--tail', '5']);
  await follow.started;
  assert.equal(follow.output(), '');
  await follow.nextPoll();
  assert.equal(follow.output(), '[db] OUT-id1+tail=5\n');
});

it('ends a Docker follow with 1 when docker logs fails twice on a container that still runs, and waits when it stopped', async (t) => {
  const { set } = await fakeFollowDocker(projectDir);
  await set('logs-exit', '1');
  await set('container-running', 'false');
  const oldPath = process.env.PATH;
  process.env.PATH = `${projectDir}:${oldPath ?? ''}`;
  t.after(() => {
    process.env.PATH = oldPath;
    process.exitCode = undefined;
  });
  const follow = followPolls(t, ['db', '-f']);
  await follow.started;
  assert.equal(follow.output(), '[db] OUT-id1\n', 'a container being removed: keep waiting');
  await set('container-running', 'true');
  await follow.nextPoll();
  assert.match(follow.output(), /^\[db\] OUT-id1\n\[db\] OUT-id1\+since=\d{4}-[^\n]+\n$/, 'a stream that failed once is tried again from where it stopped');
  await follow.nextPoll().catch(() => {});
  assert.equal(await follow.ended, 1);
});
