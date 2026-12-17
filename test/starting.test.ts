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

  const down = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, 'down'], { cwd: projectDir, stdio: ['ignore', 'pipe', 'pipe'] });
  let downErr = '';
  down.stderr!.on('data', (chunk: Buffer) => (downErr += chunk.toString()));
  down.stdout!.resume();
  const started = Date.now();
  await until('down says what it waits for', () => downErr.includes(`waiting for pid ${up.pid}, portler up is starting services, for up to 120 s`), 10_000);
  assert.ok(Date.now() - started < 8_000, 'it says so within seconds');
  assert.match(downErr, new RegExp(`run "kill ${up.pid}"`));

  await fs.writeFile(path.join(projectDir, 'ready'), '');
  const [upCode] = await once(up, 'exit');
  assert.equal(upCode, 0);
  const [downCode] = await once(down, 'exit');
  assert.equal(downCode, 0, downErr);
  assert.match(portler(projectDir, ['ps']).stdout, /no services are running\. Start some/);
});

it('ps shows an entry an up left as starting as running once no command holds the lock', { timeout: 30_000 }, async () => {
  const projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-starting-')));
  cleanup.push(() => fs.rm(projectDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  slow:\n    command: sleep 60\n');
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
      slow: { pid: sleeper.pid!, command: 'sleep 60', cwd: projectDir, starting: true, startedAt: new Date().toISOString(), ...(startToken ? { startToken } : {}) },
    },
  });
  const rows = (JSON.parse(portler(projectDir, ['ps', '--json']).stdout) as { services: Array<{ status: string; starting: boolean }> }).services;
  assert.deepEqual(rows.map((row) => [row.status, row.starting]), [['running', false]]);
  assert.match(portler(projectDir, ['ps']).stdout, /^slow\s+local\s+\d+\s+running\s/m);
});
