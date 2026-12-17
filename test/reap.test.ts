/** The watcher of a foreground `up` (`portler __reap`), and a foreground teardown with `.portler` gone. */
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { readWatchedRun, runReaper, startWatcher } from '../src/cli/reap.ts';
import { startIdentity } from '../src/process/identity.ts';
import { isPidAlive, readPids } from '../src/process/pids.ts';
import { stopOwnChildren } from '../src/process/supervise.ts';
import type { PidServiceInfo } from '../src/types/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const info = (pid: number): PidServiceInfo => ({ pid, command: 'x', cwd: '/', startedAt: 'now', startToken: `t${pid}` });

async function until(check: () => Promise<boolean> | boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(50);
  }
  return check();
}

describe('watcher messages', () => {
  it('reads the plan and the entries across chunks, skips what it cannot read, and notes done', async () => {
    const input = new PassThrough();
    const reading = readWatchedRun(input);
    input.write('{"plan":{"selected":["web"],"reserve":["web","proxy"]}}\n{"record":{"name":"web","in');
    input.write(`fo":${JSON.stringify(info(4242))}}}\nnot json\n{"record":{"name":"bad","info":{"pid":1}}}\n`);
    input.end('{"done":true}\n');
    const run = await reading;
    assert.equal(run.done, true);
    assert.deepEqual(run.selected, ['web']);
    assert.deepEqual(run.reserve, ['web', 'proxy']);
    assert.deepEqual([...run.started.keys()], ['web'], 'an entry with pid 1 is no entry');
    assert.equal(run.started.get('web')!.startToken, 't4242');
  });

  it('without done, the pipe closing means the run died', async () => {
    const input = new PassThrough();
    const reading = readWatchedRun(input);
    input.end(`{"record":{"name":"web","info":${JSON.stringify(info(4242))}}}\n`);
    assert.equal((await reading).done, false);
  });

  it('startWatcher sends what it is told and ends the pipe with done; a failed spawn never fails up', async () => {
    const pipe = new PassThrough();
    const watcher = startWatcher('/project', () => pipe);
    const reading = readWatchedRun(pipe);
    watcher.plan(['web'], ['web']);
    watcher.record('web', info(4242));
    await watcher.done();
    const run = await reading;
    assert.equal(run.done, true);
    assert.deepEqual([...run.started.keys()], ['web']);
    await watcher.done();

    const broken = startWatcher('/project', () => {
      throw new Error('spawn failed');
    });
    broken.record('web', info(4242));
    await broken.done();
  });
});

describe('stopOwnChildren', () => {
  it('stops the groups of children still held, with SIGKILL for one that ignores SIGTERM', { timeout: 20_000 }, async () => {
    const polite = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    // Says so once it ignores SIGTERM.
    const stubborn = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const done = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
    try {
      await once(done, 'exit');
      await once(stubborn.stdout!, 'data');
      stubborn.stdout!.resume();
      const children = new Map<string, ChildProcess>([['polite', polite], ['stubborn', stubborn], ['done', done]]);
      assert.deepEqual(await stopOwnChildren(children, 500), []);
      assert.ok(polite.exitCode !== null || polite.signalCode !== null);
      assert.equal(stubborn.signalCode, 'SIGKILL');
      assert.deepEqual(await stopOwnChildren(children, 500), [], 'nothing left to stop');
    } finally {
      for (const child of [polite, stubborn]) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });
});

describe('runReaper', () => {
  it('touches nothing through a .portler that became a link', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-reap-link-')));
    const previous = process.env.PORTLER_GLOBAL_DIR;
    process.env.PORTLER_GLOBAL_DIR = path.join(root, 'global');
    try {
      const dir = path.join(root, 'project');
      const target = path.join(root, 'elsewhere');
      await fs.mkdir(dir);
      await fs.mkdir(target);
      await fs.symlink(target, path.join(dir, '.portler'));
      const input = new PassThrough();
      const reaping = runReaper(dir, input);
      input.end(`{"record":{"name":"web","info":${JSON.stringify(info(4242))}}}\n`);
      await reaping;
      assert.deepEqual(await fs.readdir(target), [], 'no lock or state written through the link');
    } finally {
      if (previous === undefined) delete process.env.PORTLER_GLOBAL_DIR;
      else process.env.PORTLER_GLOBAL_DIR = previous;
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('runReaper and a .portler made again', () => {
  it('stops and releases nothing when none of the run\'s entries is listed', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-reap-remade-')));
    const previous = process.env.PORTLER_GLOBAL_DIR;
    process.env.PORTLER_GLOBAL_DIR = path.join(root, 'global');
    try {
      const dir = path.join(root, 'project');
      await fs.mkdir(path.join(dir, '.portler'), { recursive: true });
      await fs.mkdir(process.env.PORTLER_GLOBAL_DIR, { recursive: true });
      const registry = { version: 1, ports: { '45998': { project: dir, service: 'web', port: 45998, host: '127.0.0.1', assignedAt: new Date().toISOString() } } };
      const registryFile = path.join(process.env.PORTLER_GLOBAL_DIR, 'ports.json');
      await fs.writeFile(registryFile, JSON.stringify(registry));
      const input = new PassThrough();
      const reaping = runReaper(dir, input);
      input.end(`{"plan":{"selected":["web"],"reserve":["web"]}}\n{"record":{"name":"web","info":${JSON.stringify(info(4242))}}}\n`);
      await reaping;
      assert.deepEqual(JSON.parse(await fs.readFile(registryFile, 'utf8')), registry, 'its reservation stays');
    } finally {
      if (previous === undefined) delete process.env.PORTLER_GLOBAL_DIR;
      else process.env.PORTLER_GLOBAL_DIR = previous;
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('watcher pipe', () => {
  it('record waits until the message is written, and a stuck watcher costs at most a second', { timeout: 10_000 }, async () => {
    const pipe = new PassThrough({ highWaterMark: 1 });
    const watcher = startWatcher('/project', () => pipe);
    // Nobody reads: the write stays pending, so record and done give up after their bound.
    const started = Date.now();
    await watcher.record('web', info(4242));
    await watcher.done();
    assert.ok(Date.now() - started < 3_000);
    assert.equal(pipe.destroyed, true, 'a done that could not be written does not keep the process alive');
  });
});

describe('stopOwnChildren groups', () => {
  it('follows a group signalled while its leader lived: a member that ignores SIGTERM gets SIGKILL after it', { timeout: 20_000 }, async () => {
    // The shell leader dies on SIGTERM; node, in the same group, ignores it and prints its pid once it does.
    const member = `"${process.execPath}" -e "process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000)"`;
    const leader = spawn(`${member}; true`, { shell: true, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const memberPid = Number(String((await once(leader.stdout!, 'data'))[0]).trim());
      leader.stdout!.resume();
      await stopOwnChildren(new Map([['leader', leader]]), 1_000);
      assert.equal(isPidAlive(memberPid), false, 'the member that outlived its leader was stopped');
    } finally {
      if (leader.exitCode === null && leader.signalCode === null) process.kill(-leader.pid!, 'SIGKILL');
    }
  });
});

describe('stopOwnChildren output', () => {
  // The leader exits on SIGTERM, or at once; a background member ignores SIGTERM, keeps the output open, says it is
  // ready, and leaves by itself after 4 s. Nothing signals it after its leader exited.
  for (const leaderExits of ['on SIGTERM', 'before the stop'] as const) {
    it(`closes the output a leftover still holds after its leader exited ${leaderExits}`, { timeout: 20_000 }, async () => {
      const member = `"${process.execPath}" -e "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => {}, 4000)"`;
      const leaderPart = leaderExits === 'on SIGTERM' ? `exec "${process.execPath}" -e "setInterval(() => {}, 1000)"` : 'wait_ready=1';
      const leader = spawn(`${member} & ${leaderPart}`, { shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      try {
        leader.stderr!.resume();
        await once(leader.stdout!, 'data');
        leader.stdout!.resume();
        if (leaderExits === 'before the stop' && leader.exitCode === null) await once(leader, 'exit');
        const began = Date.now();
        await stopOwnChildren(new Map([['leader', leader]]), 1_000);
        assert.ok(Date.now() - began < 6_000);
        assert.equal(leader.stdout!.destroyed, true);
        assert.equal(leader.stderr!.destroyed, true);
      } finally {
        if (leader.exitCode === null && leader.signalCode === null) process.kill(-leader.pid!, 'SIGKILL');
      }
    });
  }
});

describe('foreground up and its watcher', () => {
  async function project(): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-reap-')));
    const dir = path.join(root, 'project');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'server.cjs'), `
      require('node:http').createServer((req, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');
    `);
    await fs.writeFile(path.join(dir, 'portler.yml'), `services:\n  web:\n    command: exec "${process.execPath}" server.cjs\n    port: 4000\n    port_env: PORT\n`);
    const env = { ...process.env, HOME: path.join(root, 'home'), PORTLER_GLOBAL_DIR: path.join(root, 'global'), PORTLER_NO_UPDATE_CHECK: '1' };
    return { dir, env };
  }

  // Only the service this test's own `up` started, and only while its start identity still matches.
  async function stopLeftover(web: PidServiceInfo | undefined): Promise<void> {
    if (!web || web.pid <= 1 || !isPidAlive(web.pid)) return;
    const now = await startIdentity(web.pid);
    const same = web.startToken ? now.startToken === web.startToken : web.startTime !== undefined && now.startTime === web.startTime;
    if (!same) return;
    try {
      process.kill(-web.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }

  function watchers(dir: string): string[] {
    const listing = execFileSync('ps', ['-axwwo', 'pid=,command='], { encoding: 'utf8' });
    return listing.split('\n').filter((line) => line.includes('__reap') && line.includes(dir));
  }

  // `spawned` gets the child at once, so a failed wait below still leaves it to the caller's cleanup.
  async function startForeground(dir: string, env: NodeJS.ProcessEnv, spawned: (up: ChildProcess) => void): Promise<{ up: ChildProcess; web: PidServiceInfo; output: () => string }> {
    let output = '';
    const up = spawn(process.execPath, ['--experimental-strip-types', cli, 'up'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    spawned(up);
    up.stdout!.on('data', (chunk) => (output += chunk));
    up.stderr!.on('data', (chunk) => (output += chunk));
    assert.ok(await until(() => output.includes('web is ready'), 20_000), output);
    // Startup ends when up lets go of the lifecycle lock. A kill before that leaves the lock to the watcher only once
    // it is stale (30 s), which is not what these tests are about.
    const lock = path.join(dir, '.portler', 'lifecycle.lock');
    assert.ok(await until(() => fs.access(lock).then(() => false, () => true), 20_000), 'up released the lifecycle lock');
    const web = (await readPids(dir))!.services.web!;
    return { up, web, output: () => output };
  }

  it('a killed foreground up has its services stopped by its watcher', { timeout: 60_000 }, async () => {
    const { dir, env } = await project();
    let up: ChildProcess | undefined;
    let web: PidServiceInfo | undefined;
    try {
      const started = await startForeground(dir, env, (child) => (up = child));
      ({ web } = started);
      up = started.up;
      assert.equal(watchers(dir).length, 1, 'one watcher runs');
      up.kill('SIGKILL');
      await once(up, 'exit');
      // The watcher exits once its teardown is over.
      assert.ok(await until(() => watchers(dir).length === 0, 30_000), 'the watcher exited');
      assert.equal(isPidAlive(started.web.pid), false, 'after stopping web');
      assert.equal((await readPids(dir))?.services.web, undefined, 'removing its entry');
      const registry = JSON.parse(await fs.readFile(path.join(env.PORTLER_GLOBAL_DIR!, 'ports.json'), 'utf8'));
      assert.deepEqual(registry.ports, {}, 'and releasing its port');
    } finally {
      if (up && up.exitCode === null && up.signalCode === null) up.kill('SIGKILL');
      await stopLeftover(web);
      await fs.rm(path.dirname(dir), { recursive: true, force: true });
    }
  });

  it('after its own teardown, up tells the watcher, which exits without acting', { timeout: 60_000 }, async () => {
    const { dir, env } = await project();
    let up: ChildProcess | undefined;
    let web: PidServiceInfo | undefined;
    try {
      const started = await startForeground(dir, env, (child) => (up = child));
      ({ web } = started);
      up = started.up;
      up.kill('SIGINT');
      assert.deepEqual(await once(up, 'exit'), [130, null], started.output());
      assert.equal(isPidAlive(started.web.pid), false);
      assert.ok(await until(() => watchers(dir).length === 0, 5_000), 'the watcher exited');
    } finally {
      if (up && up.exitCode === null && up.signalCode === null) up.kill('SIGKILL');
      await stopLeftover(web);
      await fs.rm(path.dirname(dir), { recursive: true, force: true });
    }
  });

  for (const loss of ['the folder deleted', '.portler deleted and made again'] as const) {
    it(`with ${loss}, Ctrl-C stops what up holds, releases its ports and exits`, { timeout: 60_000 }, async () => {
      const { dir, env } = await project();
      let up: ChildProcess | undefined;
      let web: PidServiceInfo | undefined;
      try {
        const started = await startForeground(dir, env, (child) => (up = child));
        ({ web } = started);
        up = started.up;
        if (loss === 'the folder deleted') {
          await fs.rm(dir, { recursive: true });
        } else {
          // As a `portler down` run after the removal would make it again.
          await fs.rm(path.join(dir, '.portler'), { recursive: true });
          await fs.mkdir(path.join(dir, '.portler'));
        }
        up.kill('SIGINT');
        let timer: NodeJS.Timeout | undefined;
        const exited = await Promise.race([once(up, 'exit'), new Promise((resolve) => (timer = setTimeout(() => resolve('hung'), 20_000)))]);
        clearTimeout(timer);
        assert.deepEqual(exited, [130, null], started.output());
        assert.match(started.output(), /pids\.json no longer records this run; stopping web directly/);
        assert.equal(isPidAlive(started.web.pid), false, 'web stopped');
        const registry = JSON.parse(await fs.readFile(path.join(env.PORTLER_GLOBAL_DIR!, 'ports.json'), 'utf8'));
        assert.deepEqual(registry.ports, {}, 'its port released');
        if (loss === 'the folder deleted') await assert.rejects(fs.access(dir), 'the folder stays deleted');
        assert.ok(await until(() => watchers(dir).length === 0, 5_000), 'the watcher exited');
      } finally {
        if (up && up.exitCode === null && up.signalCode === null) up.kill('SIGKILL');
        await stopLeftover(web);
        await fs.rm(path.dirname(dir), { recursive: true, force: true });
      }
    });
  }

  it('with pids.json unreadable, Ctrl-C still stops what up holds and exits', { timeout: 60_000 }, async () => {
    const { dir, env } = await project();
    let up: ChildProcess | undefined;
    let web: PidServiceInfo | undefined;
    try {
      const started = await startForeground(dir, env, (child) => (up = child));
      ({ web } = started);
      up = started.up;
      await fs.writeFile(path.join(dir, '.portler', 'pids.json'), '{ truncated');
      up.kill('SIGINT');
      let timer: NodeJS.Timeout | undefined;
      const exited = await Promise.race([once(up, 'exit'), new Promise((resolve) => (timer = setTimeout(() => resolve('hung'), 20_000)))]);
      clearTimeout(timer);
      assert.deepEqual(exited, [130, null], started.output());
      assert.equal(isPidAlive(started.web.pid), false, 'web stopped');
    } finally {
      if (up && up.exitCode === null && up.signalCode === null) up.kill('SIGKILL');
      await stopLeftover(web);
      await fs.rm(path.dirname(dir), { recursive: true, force: true });
    }
  });

  it('a folder deleted right after up was killed is not created again by the watcher', { timeout: 60_000 }, async () => {
    const { dir, env } = await project();
    let up: ChildProcess | undefined;
    let web: PidServiceInfo | undefined;
    try {
      const started = await startForeground(dir, env, (child) => (up = child));
      ({ web } = started);
      up = started.up;
      up.kill('SIGKILL');
      await once(up, 'exit');
      await fs.rm(dir, { recursive: true });
      assert.ok(await until(() => watchers(dir).length === 0, 30_000), 'the watcher exited');
      await assert.rejects(fs.access(dir), 'the folder stays deleted');
    } finally {
      if (up && up.exitCode === null && up.signalCode === null) up.kill('SIGKILL');
      await stopLeftover(web);
      await fs.rm(path.dirname(dir), { recursive: true, force: true });
    }
  });

  it('with the folder deleted, a killed up leaves its services to an explicit command: the watcher does nothing', { timeout: 60_000 }, async () => {
    const { dir, env } = await project();
    let up: ChildProcess | undefined;
    let web: PidServiceInfo | undefined;
    try {
      const started = await startForeground(dir, env, (child) => (up = child));
      ({ web } = started);
      up = started.up;
      await fs.rm(dir, { recursive: true });
      up.kill('SIGKILL');
      await once(up, 'exit');
      assert.ok(await until(() => watchers(dir).length === 0, 5_000), 'the watcher exited');
      assert.equal(isPidAlive(started.web.pid), true, 'web left running');
      await assert.rejects(fs.access(dir), 'the folder stays deleted');
    } finally {
      if (up && up.exitCode === null && up.signalCode === null) up.kill('SIGKILL');
      await stopLeftover(web);
      await fs.rm(path.dirname(dir), { recursive: true, force: true });
    }
  });
});
