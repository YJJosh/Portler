import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import './own-global-dir.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function portler(cwd: string, args: string[]): { stdout: string; stderr: string; status: number | null } {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });
  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

it('ps says starting while up waits for a service, and down says at once that it waits for that up', { timeout: 90_000 }, async () => {
  const projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-starting-')));
  cleanup.push(() => fs.rm(projectDir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(projectDir, 'portler.yml'),
    [
      'setup: "while [ ! -f go ]; do sleep 0.1; done"',
      'services:',
      '  slow:',
      '    command: sleep 60',
      '    healthcheck: {command: "test -f ready", interval_ms: 100, timeout_ms: 60000}',
      '  quick:',
      '    command: sleep 60',
      '  late:',
      '    command: sleep 60',
      '    depends_on: [slow]',
      '    healthcheck: {command: "test -f ready2", interval_ms: 100, timeout_ms: 60000}',
      '',
    ].join('\n'),
  );
  const up = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, 'up', '-d'], { cwd: projectDir, stdio: 'ignore' });
  cleanup.push(async () => {
    if (up.exitCode === null && up.signalCode === null) {
      up.kill('SIGTERM');
      await once(up, 'exit');
    }
    portler(projectDir, ['down']);
  });

  // During the setup step nothing runs yet.
  await until('up holds the lifecycle lock', () => fs.access(path.join(projectDir, '.portler', 'lifecycle.lock', 'owner')).then(() => true, () => false));
  const before = portler(projectDir, ['ps']);
  assert.match(before.stdout, new RegExp(`no services are running yet: portler up is starting services \\(pid ${up.pid}\\)\\. Run "portler ps" again`));
  assert.match(portler(projectDir, ['ps', '--all']).stdout, new RegExp(`\\(portler up is starting services, pid ${up.pid}\\)`));
  const listed = (JSON.parse(portler(projectDir, ['ps', '--all', '--json']).stdout) as { projects: Array<{ dir: string; status: string; starting: boolean }> }).projects;
  assert.deepEqual(listed.filter((project) => project.dir === projectDir).map((project) => [project.status, project.starting]), [['stopped', true]]);
  assert.deepEqual(JSON.parse(portler(projectDir, ['ps', '--json']).stdout), { services: [] });

  await fs.writeFile(path.join(projectDir, 'go'), '');
  type Row = { name: string; status: string; starting: boolean };
  let rows: Row[] = [];
  await until('both services are recorded', () => {
    rows = (JSON.parse(portler(projectDir, ['ps', '--json']).stdout) as { services: Row[] }).services;
    return rows.length === 2;
  });
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
  assert.deepEqual([byName.slow?.status, byName.slow?.starting], ['running', true], 'the JSON status stays running');
  assert.deepEqual([byName.quick?.status, byName.quick?.starting], ['running', false], 'a service without a check runs at once');
  assert.match(portler(projectDir, ['ps']).stdout, /^slow\s+local\s+\d+\s+starting\s/m);

  // Ready: the mark goes while up still holds the lock for the next level.
  await fs.writeFile(path.join(projectDir, 'ready'), '');
  await until('slow is ready and late starts', () => {
    const now = portler(projectDir, ['ps']).stdout;
    return /^slow\s+local\s+\d+\s+running\s/m.test(now) && /^late\s+local\s+\d+\s+starting\s/m.test(now);
  });

  const down = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, 'down'], { cwd: projectDir, stdio: ['ignore', 'pipe', 'pipe'] });
  let downErr = '';
  down.stderr!.on('data', (chunk: Buffer) => (downErr += chunk.toString()));
  down.stdout!.resume();
  const started = Date.now();
  await until('down says what it waits for', () => downErr.includes(`waiting for pid ${up.pid}, portler up is starting services, for up to 120 s`), 10_000);
  assert.ok(Date.now() - started < 8_000, 'it says so within seconds');
  assert.doesNotMatch(downErr, /kill/);

  await fs.writeFile(path.join(projectDir, 'ready2'), '');
  const [upCode] = await once(up, 'exit');
  assert.equal(upCode, 0);
  const [downCode] = await once(down, 'exit');
  assert.equal(downCode, 0, downErr);
  assert.match(portler(projectDir, ['ps']).stdout, /no services are running\. Start some/);
});

async function recordedSleeper(projectDir: string, startingBy: number): Promise<number> {
  const sleeper = spawn('sleep', ['60'], { stdio: 'ignore' });
  cleanup.push(async () => {
    sleeper.kill('SIGKILL');
  });
  const { readProcessStartToken } = await import('../src/process/identity.ts');
  const { writePids } = await import('../src/process/pids.ts');
  const startToken = await readProcessStartToken(sleeper.pid!);
  await writePids(projectDir, {
    version: 1,
    project: projectDir,
    startedAt: new Date().toISOString(),
    services: {
      slow: { pid: sleeper.pid!, command: 'sleep 60', cwd: projectDir, startingBy, startedAt: new Date().toISOString(), ...(startToken ? { startToken } : {}) },
    },
  });
  return sleeper.pid!;
}

// A lifecycle lock held by a live stand-in process, as that command would write it.
async function holdLock(projectDir: string, purpose: string, withStart = true): Promise<number> {
  const holder = spawn('sleep', ['60'], { stdio: 'ignore' });
  cleanup.push(async () => {
    holder.kill('SIGKILL');
  });
  const { startIdentitySync } = await import('../src/process/start-time.ts');
  const started = startIdentitySync(holder.pid!);
  const lockDir = path.join(projectDir, '.portler', 'lifecycle.lock');
  await fs.mkdir(lockDir, { recursive: true });
  const owner = { pid: holder.pid, host: os.hostname(), at: new Date().toISOString(), token: 't', ...(withStart && started ? { started } : {}), purpose };
  await fs.writeFile(path.join(lockDir, 'owner'), JSON.stringify(owner));
  return holder.pid!;
}

type JsonRow = { name: string; status: string; starting: boolean };
const psRows = (projectDir: string): JsonRow[] =>
  (JSON.parse(portler(projectDir, ['ps', '--json']).stdout) as { services: JsonRow[] }).services;

it('ps shows an entry as starting only while the run that wrote it holds the lock', { timeout: 30_000 }, async () => {
  const projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-starting-')));
  cleanup.push(() => fs.rm(path.join(projectDir, '.portler', 'lifecycle.lock'), { recursive: true, force: true }));
  cleanup.push(() => fs.rm(projectDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  slow:\n    command: sleep 60\n');
  const holder = await holdLock(projectDir, 'portler up is starting services');
  await recordedSleeper(projectDir, holder);
  assert.deepEqual(psRows(projectDir).map((row) => [row.status, row.starting]), [['running', true]]);
  const all = (JSON.parse(portler(projectDir, ['ps', '--all', '--json']).stdout) as { projects: Array<{ dir: string; services: JsonRow[] }> }).projects;
  assert.deepEqual(all.find((project) => project.dir === projectDir)?.services.map((row) => [row.name, row.starting]), [['slow', true]]);

  // An entry a killed up left behind, while another command holds the lock.
  await recordedSleeper(projectDir, holder + 100_000);
  assert.deepEqual(psRows(projectDir).map((row) => [row.status, row.starting]), [['running', false]]);
  assert.match(portler(projectDir, ['ps']).stdout, /^slow\s+local\s+\d+\s+running\s/m);
});

it('ps trusts no lock holder it cannot prove, and never reads a lock owner that is not a file', { timeout: 30_000 }, async () => {
  const projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-starting-')));
  cleanup.push(() => fs.rm(projectDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  slow:\n    command: sleep 60\n');
  const holder = await holdLock(projectDir, 'portler up is starting services', false);
  assert.match(portler(projectDir, ['ps']).stdout, /no services are running\. Start some/, 'an owner without a start time proves nothing');
  await recordedSleeper(projectDir, holder);
  assert.deepEqual(psRows(projectDir).map((row) => row.starting), [false]);

  const owner = path.join(projectDir, '.portler', 'lifecycle.lock', 'owner');
  await fs.rm(owner);
  assert.equal(spawnSync('mkfifo', [owner]).status, 0);
  assert.deepEqual(psRows(projectDir).map((row) => row.starting), [false]);
  assert.equal(portler(projectDir, ['ps', '--all', '--json']).status, 0, 'ps --all does not hang on it either');
});

it('ps says "not running yet" only while a command starts services', { timeout: 30_000 }, async () => {
  const projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-starting-')));
  cleanup.push(() => fs.rm(projectDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  slow:\n    command: sleep 60\n');
  await holdLock(projectDir, 'portler down is stopping services');
  assert.match(portler(projectDir, ['ps']).stdout, /^\[portler\] no services are running\. Start some/m);
});

it('down --all stops a service that became ready while it waited for the up that started it', { timeout: 90_000 }, async () => {
  const projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-starting-')));
  cleanup.push(() => fs.rm(projectDir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(projectDir, 'portler.yml'),
    ['services:', '  slow:', '    command: sleep 60', '    healthcheck: {command: "test -f ready", interval_ms: 100, timeout_ms: 60000}', ''].join('\n'),
  );
  const up = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, 'up', '-d'], { cwd: projectDir, stdio: 'ignore' });
  cleanup.push(async () => {
    if (up.exitCode === null && up.signalCode === null) {
      up.kill('SIGTERM');
      await once(up, 'exit');
    }
    portler(projectDir, ['down']);
  });
  await until('slow is starting', () => psRows(projectDir).some((row) => row.starting));
  const down = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, 'down', '--all', '--yes'], { cwd: projectDir, stdio: ['ignore', 'pipe', 'pipe'] });
  let downOut = '';
  down.stdout!.on('data', (chunk: Buffer) => (downOut += chunk.toString()));
  down.stderr!.on('data', (chunk: Buffer) => (downOut += chunk.toString()));
  await until('down --all waits for up', () => downOut.includes('waiting for pid'), 15_000);
  await fs.writeFile(path.join(projectDir, 'ready'), '');
  assert.equal((await once(up, 'exit'))[0], 0);
  assert.equal((await once(down, 'exit'))[0], 0, downOut);
  assert.doesNotMatch(downOut, /changed since it was listed/);
  assert.deepEqual(psRows(projectDir), []);
});

it('clearing the mark never makes a moved .portler/ again, and gives up soon on a held lock', { timeout: 30_000 }, async () => {
  const projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-starting-')));
  cleanup.push(() => fs.rm(projectDir, { recursive: true, force: true }));
  const { clearStarting, readPids } = await import('../src/process/pids.ts');
  const { withProjectLock } = await import('../src/state/lock.ts');
  await recordedSleeper(projectDir, process.pid);
  const started = Date.now();
  await withProjectLock(projectDir, () => assert.rejects(clearStarting(projectDir, 'slow', () => true), /timed out/));
  assert.ok(Date.now() - started < 5_000, 'a short wait');
  await clearStarting(projectDir, 'slow', () => true);
  assert.equal((await readPids(projectDir))?.services.slow?.startingBy, undefined);

  // Moved right after pids.json was read.
  await recordedSleeper(projectDir, process.pid);
  const { renameSync } = await import('node:fs');
  await assert.rejects(clearStarting(projectDir, 'slow', () => (renameSync(path.join(projectDir, '.portler'), path.join(projectDir, 'moved')), true)));
  assert.equal(await fs.access(path.join(projectDir, '.portler')).then(() => true, () => false), false);
});
