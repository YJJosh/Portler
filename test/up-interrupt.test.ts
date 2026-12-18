/** Startup cancellation must roll back under the lifecycle lock, not just exit. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';
import { isPidAlive, readPids } from '../src/process/pids.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// SIGINT and SIGTERM share one cancel path, so each scenario takes one; both reach a setup step.
const signalFor = {
  http: 'SIGINT',
  'hanging-http': 'SIGTERM',
  interval: 'SIGINT',
  command: 'SIGTERM',
  'project-setup': 'SIGINT',
  'service-setup': 'SIGTERM',
} as const;

for (const [scenario, signal] of Object.entries(signalFor) as Array<[keyof typeof signalFor, 'SIGINT' | 'SIGTERM']>) {
  it(`foreground up rolls back ${scenario} startup on ${signal}`, { timeout: 30_000 }, async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-interrupt-')));
    const globalDir = path.join(dir, 'global');
    const env = { ...process.env, PORTLER_GLOBAL_DIR: globalDir };
    const tracked = new Set<number>();
    const setup = scenario.endsWith('setup');
    const node = `exec "${process.execPath}"`;
    let output = '';
    let child: ReturnType<typeof spawn> | undefined;
    try {
      await fs.writeFile(path.join(dir, 'server.cjs'), `
        require('node:http').createServer((req, res) => {
          require('node:fs').writeFileSync('probed', 'yes');
          ${scenario === 'hanging-http' ? '' : 'res.writeHead(401); res.end();'}
        }).listen(Number(process.env.PORT), '127.0.0.1', () => require('node:fs').writeFileSync('listening', 'yes'));
      `);
      await fs.writeFile(path.join(dir, 'step.cjs'), `
        const fs = require('node:fs');
        // A setup command ignoring cancellation must not hang rollback forever.
        for (const signal of ['SIGINT', 'SIGTERM']) {
          process.on(signal, () => fs.appendFileSync('signals', signal + '\\n'));
        }
        fs.writeFileSync('step.pid', String(process.pid));
        setInterval(() => {}, 1000);
      `);
      const step = `\n    setup:\n      - ${node} step.cjs\n      - touch should-not-run`;
      await fs.writeFile(path.join(dir, 'portler.yml'), `
${scenario === 'project-setup' ? `setup:\n  - ${node} step.cjs\n  - touch should-not-run` : ''}
services:
  unrelated:
    command: ${node} -e 'setInterval(() => {}, 1000)'
  first:
    command: ${node} -e 'setInterval(() => {}, 1000)'
    port: 18371
    healthcheck: {type: none}
  backend:
    command: ${node} server.cjs
    port: 18372
    port_env: PORT
    depends_on: [first]
${scenario === 'service-setup' ? step : ''}
    healthcheck:
      type: ${scenario === 'command' ? 'command' : 'http'}
      ${scenario === 'command' ? `command: ${node} step.cjs` : 'url: "${backend.url}"'}
      timeout_ms: 60000
      interval_ms: ${scenario === 'interval' ? 60000 : 100}
`);
      // A separate run is not part of the interrupted stack.
      const prior = spawn(process.execPath, ['--experimental-strip-types', cli, 'up', 'unrelated', '-d', '--no-setup'], { cwd: dir, env, stdio: 'pipe' });
      assert.equal((await once(prior, 'exit'))[0], 0);
      const unrelated = (await readPids(dir))!.services.unrelated!;
      tracked.add(unrelated.pid);

      child = spawn(process.execPath, ['--experimental-strip-types', cli, 'up', 'backend'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout!.on('data', (chunk) => { output += chunk; });
      child.stderr!.on('data', (chunk) => { output += chunk; });
      const exited = once(child, 'exit');
      const marker = setup || scenario === 'command' ? 'step.pid' : scenario === 'interval' ? 'listening' : 'probed';
      let reached = false;
      // Up to 15 s: a busy machine can take more than 5 s to reach the marker.
      for (let i = 0; i < 600; i++) {
        reached = await fs.access(path.join(dir, marker)).then(() => true, () => false);
        if (reached) break;
        await sleep(25);
      }
      assert.ok(reached, output);
      if (marker === 'step.pid') tracked.add(Number(await fs.readFile(path.join(dir, marker), 'utf8')));
      const before = (await readPids(dir))!;
      for (const info of Object.values(before.services)) tracked.add(info.pid);
      if (scenario === 'interval') await sleep(100);
      child.kill(signal);
      let timer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        exited,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`cancellation hung: ${output}`)), 8000); }),
      ]).finally(() => clearTimeout(timer));
      assert.deepEqual(result, [signal === 'SIGINT' ? 130 : 143, null], output);
      assert.match(output, /startup failed.*releasing allocated ports/);
      const after = await readPids(dir);
      assert.deepEqual(Object.keys(after?.services ?? {}), ['unrelated'], output);
      assert.ok(isPidAlive(unrelated.pid), 'does not stop a service from another run');
      for (const pid of tracked) {
        if (pid !== unrelated.pid) assert.equal(isPidAlive(pid), false, `owned process ${pid} stopped`);
      }
      const registry = JSON.parse(await fs.readFile(path.join(globalDir, 'ports.json'), 'utf8'));
      assert.deepEqual(registry.ports, {}, 'startup reservations released');
      await assert.rejects(fs.access(path.join(dir, 'should-not-run')));
      if (setup) {
        assert.equal(await fs.readFile(path.join(dir, 'signals'), 'utf8'), signal + '\n', 'setup receives the original signal exactly once');
        const receipts = JSON.parse(await fs.readFile(path.join(dir, '.portler/setup.json'), 'utf8'));
        const key = scenario === 'project-setup' ? 'local:dev:project' : 'local:dev:service:backend';
        assert.deepEqual(receipts.steps[key] ?? [], [], 'cancelled setup is not receipted');
      }
      await assert.rejects(fs.access(path.join(dir, '.portler/lifecycle.lock')), 'rollback released the lifecycle lock');
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
      for (const info of Object.values((await readPids(dir))?.services ?? {})) tracked.add(info.pid);
      const stepPid = await fs.readFile(path.join(dir, 'step.pid'), 'utf8').catch(() => '');
      if (stepPid) tracked.add(Number(stepPid));
      for (const pid of tracked) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* Already stopped. */ }
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}

// The lifecycle lock is the first wait; the global port registry, which another
// project's command can hold, is the one startup takes inside it.
for (const held of ['lifecycle', 'registry'] as const) {
  it(`foreground up stops waiting for a held ${held} lock on SIGINT`, { timeout: 20_000 }, async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-interrupt-lock-')));
    const env = { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global') };
    let output = '';
    let child: ReturnType<typeof spawn> | undefined;
    try {
      await fs.writeFile(path.join(dir, 'portler.yml'), `
  services:
    api:
      command: exec "${process.execPath}" -e 'setInterval(() => {}, 1000)'
      healthcheck: {type: none}
  `);
      // Another live command (this test process) holds the lock.
      const lockDir = held === 'lifecycle' ? path.join(dir, '.portler', 'lifecycle.lock') : path.join(dir, 'global', 'ports.lock');
      await fs.mkdir(lockDir, { recursive: true });
      const owner = { pid: process.pid, host: os.hostname(), at: new Date().toISOString(), token: 'held-by-test' };
      await fs.writeFile(path.join(lockDir, 'owner'), JSON.stringify(owner));

      child = spawn(process.execPath, ['--experimental-strip-types', cli, 'up', 'api'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout!.on('data', (chunk) => { output += chunk; });
      child.stderr!.on('data', (chunk) => { output += chunk; });
      const exited = once(child, 'exit');
      // Long enough for the CLI to install its handlers and start waiting.
      await sleep(2_000);
      assert.equal(child.exitCode, null, output);
      const sentAt = Date.now();
      child.kill('SIGINT');
      let timer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        exited,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`still waiting for the lock: ${output}`)), 5_000); }),
      ]).finally(() => clearTimeout(timer));
      assert.deepEqual(result, [130, null], output);
      assert.ok(Date.now() - sentAt < 3_000, 'exits promptly');
      assert.deepEqual(Object.keys((await readPids(dir))?.services ?? {}), [], 'nothing was started');
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(lockDir, 'owner'), 'utf8')), owner, 'the holder keeps its lock');
      if (held === 'registry') {
        await assert.rejects(fs.access(path.join(dir, '.portler', 'lifecycle.lock')), 'the lifecycle lock was released');
      }
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
      for (const info of Object.values((await readPids(dir))?.services ?? {})) {
        try { process.kill(-info.pid, 'SIGKILL'); } catch { /* Already stopped. */ }
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  it(`detached up rolls back its startup on ${signal}`, { timeout: 30_000 }, async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-interrupt-detach-')));
    const globalDir = path.join(dir, 'global');
    const env = { ...process.env, PORTLER_GLOBAL_DIR: globalDir };
    let output = '';
    let child: ReturnType<typeof spawn> | undefined;
    let servicePid: number | undefined;
    try {
      // Listens on nothing, so its TCP check never passes.
      await fs.writeFile(path.join(dir, 'portler.yml'), `
services:
  slow:
    command: exec "${process.execPath}" -e 'setInterval(() => {}, 1000)'
    port: 18373
    healthcheck: {timeout_ms: 60000}
`);
      child = spawn(process.execPath, ['--experimental-strip-types', cli, 'up', '-d'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout!.on('data', (chunk) => { output += chunk; });
      child.stderr!.on('data', (chunk) => { output += chunk; });
      const exited = once(child, 'exit');
      for (let i = 0; i < 600 && servicePid === undefined; i++) {
        servicePid = (await readPids(dir).catch(() => null))?.services.slow?.pid;
        if (servicePid === undefined) await sleep(25);
      }
      assert.ok(servicePid !== undefined, output);
      const holder = JSON.parse(await fs.readFile(path.join(dir, '.portler/lifecycle.lock/owner'), 'utf8'));
      assert.equal(holder.purpose, 'portler up is starting services', 'a command waiting for the lock is told what holds it');
      child.kill(signal);
      let timer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        exited,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`cancellation hung: ${output}`)), 8000); }),
      ]).finally(() => clearTimeout(timer));
      assert.deepEqual(result, [signal === 'SIGINT' ? 130 : 143, null], output);
      assert.match(output, /startup failed.*releasing allocated ports/);
      assert.deepEqual(Object.keys((await readPids(dir))?.services ?? {}), [], output);
      assert.equal(isPidAlive(servicePid), false, 'the started service was stopped');
      const registry = JSON.parse(await fs.readFile(path.join(globalDir, 'ports.json'), 'utf8'));
      assert.deepEqual(registry.ports, {}, 'its port was released');
      await assert.rejects(fs.access(path.join(dir, '.portler/lifecycle.lock')), 'the lifecycle lock was released');
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
      for (const pid of [servicePid, ...Object.values((await readPids(dir))?.services ?? {}).map((info) => info.pid)]) {
        if (pid === undefined) continue;
        try { process.kill(-pid, 'SIGKILL'); } catch { /* Already stopped. */ }
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}
