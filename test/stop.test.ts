/**
 * Stop-path tests with real processes and no Docker or Kubernetes: each service is a
 * plain `node` process in its own group, as spawnService makes them.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readProcessStartToken } from '../src/process/identity.ts';
import { isPidAlive, isPidRunning, processGroupAliveAfterKill, readPids, writePids } from '../src/process/pids.ts';
import { signalDecision, stopOrder, stopServices } from '../src/process/stop.ts';
import type { StopHooks, StopOptions } from '../src/process/stop.ts';
import type { PidsFile, PidServiceInfo } from '../src/types/index.ts';
import { startZombieGroup } from './zombie-group.ts';
import './own-global-dir.ts';

let projectDir: string;

const spawned: ChildProcess[] = [];

beforeEach(async () => {
  projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-stop-'));
});

const savedPath = process.env.PATH;
const savedWrite = process.stderr.write;

/** Puts a fake `docker` first on PATH until the test ends. */
function useFakeDocker(bin: string): void {
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
}

afterEach(async () => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  process.stderr.write = savedWrite;
  for (const child of spawned) {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  spawned.length = 0;
  await fs.rm(projectDir, { recursive: true, force: true });
});

async function startSleeper(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], {
    detached: true,
    stdio: 'ignore',
  });
  spawned.push(child);
  await new Promise((resolve) => child.once('spawn', resolve));
  return child;
}

async function writePidsFile(services: Record<string, PidServiceInfo>): Promise<void> {
  const pids: PidsFile = {
    version: 1,
    project: projectDir,
    startedAt: new Date().toISOString(),
    services,
  };
  await writePids(projectDir, pids);
}

function pidInfo(pid: number, startToken: string | undefined): PidServiceInfo {
  return {
    pid,
    command: 'node -e ...',
    cwd: projectDir,
    startToken,
    startedAt: new Date().toISOString(),
  };
}

// Counts a zombie as exited: under a PID 1 that never reaps, it stays one.
async function waitForExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

describe('signalDecision', () => {
  const rows: Array<[string, Array<[Parameters<typeof signalDecision>, ReturnType<typeof signalDecision>]>]> = [
    ['signals the group of a pid whose token matches', [[['match', 'alive', false], 'group']]],
    ['never signals a pid the OS handed to someone else, even one proven ours earlier in the stop', [[['reused', 'alive', false], 'none'], [['reused', 'alive', true], 'none']]],
    ['never signals a live pid it cannot identify', [[['unverifiable', 'alive', false], 'none'], [['unverifiable', 'alive', true], 'none']]],
    // While the group has members the kernel cannot recycle the pid, so not the pgid either.
    ['keeps signalling our group after the leader exits (kernel pgid reservation)', [[['gone', 'alive', true], 'group']]],
    ['does NOT signal a live group whose leader is gone if ownership was never proven', [[['gone', 'alive', false], 'none']]],
    ['does nothing when the pid and its group are both gone', [[['gone', 'gone', true], 'none'], [['gone', 'gone', false], 'none']]],
  ];
  for (const [name, cases] of rows) {
    it(name, () => {
      for (const [args, expected] of cases) assert.equal(signalDecision(...args), expected, `signalDecision(${args.join(', ')})`);
    });
  }
});

describe('stopOrder', () => {
  const entry = (dependsOn?: string[]): PidServiceInfo => ({
    pid: 1,
    command: 'x',
    cwd: '/',
    startedAt: '2026-01-01T00:00:00.000Z',
    ...(dependsOn ? { dependsOn } : {}),
  });

  it('stops dependents first and what they depend on last, among the selected services only', () => {
    const services = {
      redis: entry([]),
      api: entry(['redis']),
      worker: entry(['redis']),
      web: entry(['api']),
      proxy: entry([]),
    };
    assert.deepEqual(stopOrder(services, ['redis', 'api', 'worker', 'web', 'proxy']), [
      ['worker', 'web', 'proxy'],
      ['api'],
      ['redis'],
    ]);
    assert.deepEqual(stopOrder(services, ['api', 'web']), [['web'], ['api']], 'a selection');
    assert.deepEqual(stopOrder(services, ['redis']), [['redis']], 'a single dependency');
    assert.deepEqual(stopOrder({ redis: entry(), api: entry() }, ['redis', 'api']), [['redis', 'api']], 'entries without a recorded dependsOn share one level');
  });

  it('puts names on a cycle into the last level instead of looping', () => {
    const services = { a: entry(['b']), b: entry(['a']), c: entry(['a']) };
    assert.deepEqual(stopOrder(services, ['a', 'b', 'c']), [['c'], ['a', 'b']]);
  });
});

describe('stopServices', () => {
  it('stops only the named service, then the rest, and removes the PID file once empty', async () => {
    const keep = await startSleeper();
    const drop = await startSleeper();
    // A pid that died before down started: its entry is pruned, not reported stopped.
    const dead = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 200)'], { stdio: 'ignore' });
    await once(dead, 'spawn');
    const deadToken = (await readProcessStartToken(dead.pid!)) ?? undefined;
    assert.ok(deadToken, 'this test needs a real start token');
    // Wait for Node to reap it: an unreaped zombie still answers to its pid and start token.
    await once(dead, 'exit');
    await writePidsFile({
      keep: pidInfo(keep.pid!, (await readProcessStartToken(keep.pid!)) ?? undefined),
      drop: pidInfo(drop.pid!, (await readProcessStartToken(drop.pid!)) ?? undefined),
      dead: pidInfo(dead.pid!, deadToken),
    });

    const named = await stopServices(projectDir, ['drop']);

    assert.deepEqual(named.stopped, ['drop']);
    assert.ok(await waitForExit(drop.pid!), 'the named service was killed');
    assert.ok(isPidRunning(keep.pid!), 'unselected services must keep running');
    assert.deepEqual(Object.keys((await readPids(projectDir))?.services ?? {}).sort(), ['dead', 'keep']);

    const rest = await stopServices(projectDir);

    assert.deepEqual(rest.stopped, ['keep'], 'a pid that died before the signal is not "stopped"');
    assert.deepEqual(rest.unverified, []);
    assert.deepEqual(rest.failures, []);
    assert.ok(await waitForExit(keep.pid!), 'the remaining service was killed');
    assert.equal(await readPids(projectDir), null, 'the PID file should be removed once empty');
  });

  it('does NOT signal a pid recycled onto another process, even with --force', async () => {
    const survivor = await startSleeper();
    const pid = survivor.pid!;
    const entry = { api: pidInfo(pid, 'definitely-not-this-processes-start-time') };
    await writePidsFile(entry);

    const plain = await stopServices(projectDir);

    assert.deepEqual(plain.stopped, [], 'a reused pid must not be reported as stopped');
    assert.equal(await readPids(projectDir), null, 'the stale entry is pruned');

    await writePidsFile(entry);
    const forced = await stopServices(projectDir, undefined, { force: true });

    assert.deepEqual(forced.stopped, [], '--force must not stop a reused pid');
    // Give a wrong signal time to land before asserting survival.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(isPidRunning(pid), 'the unrelated process holding the pid must survive both');
  });

  it('does NOT signal a legacy entry that has no start token, unless --force is given', async () => {
    // A pids.json from Portler < 0.2.0 has a pid and no token, as does an entry whose token capture failed.
    const bystander = await startSleeper();
    const pid = bystander.pid!;
    await writePidsFile({ api: pidInfo(pid, undefined) });

    const plain = await stopServices(projectDir);

    assert.deepEqual(plain.stopped, [], 'a pid with no recorded token must never be signalled');
    assert.deepEqual(plain.unverified, ['api'], 'it is reported as not stopped');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(isPidRunning(pid), 'the process must survive an ordinary down');
    assert.deepEqual(Object.keys((await readPids(projectDir))?.services ?? {}), ['api'], 'the entry is kept');

    const forced = await stopServices(projectDir, undefined, { force: true });

    assert.deepEqual(forced.stopped, ['api']);
    assert.ok(await waitForExit(pid), '--force should stop a legacy entry');
    assert.equal(await readPids(projectDir), null);
  });

  it('stops a dependency only after the services that depend on it have exited', async () => {
    // The dependent drains for 300 ms on SIGTERM; the dependency notes when its
    // own SIGTERM arrives. pids.json lists the dependency first, as start order does.
    const marks = path.join(projectDir, 'marks');
    await fs.mkdir(marks);
    const script = (name: string, drainMs: number) =>
      `const fs = require('fs'); process.on('SIGTERM', () => {` +
      ` fs.writeFileSync(${JSON.stringify(path.join(marks, `${name}.term`))}, String(Date.now()));` +
      ` setTimeout(() => { fs.writeFileSync(${JSON.stringify(path.join(marks, `${name}.exit`))}, String(Date.now())); process.exit(0); }, ${drainMs}); });` +
      ` fs.writeFileSync(${JSON.stringify(path.join(marks, `${name}.ready`))}, ''); setInterval(() => {}, 1000);`;
    const start = async (name: string, drainMs: number) => {
      const child = spawn(process.execPath, ['-e', script(name, drainMs)], { detached: true, stdio: 'ignore' });
      spawned.push(child);
      // Wait until the SIGTERM handler is installed, or the signal would kill it outright.
      const ready = path.join(marks, `${name}.ready`);
      for (let i = 0; i < 200; i += 1) {
        if (await fs.stat(ready).then(() => true, () => false)) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return child;
    };
    const db = await start('db', 0);
    const api = await start('api', 300);
    await writePidsFile({
      db: pidInfo(db.pid!, (await readProcessStartToken(db.pid!)) ?? undefined),
      api: { ...pidInfo(api.pid!, (await readProcessStartToken(api.pid!)) ?? undefined), dependsOn: ['db'] },
    });

    const result = await stopServices(projectDir);

    assert.deepEqual(result.stopped, ['api', 'db']);
    assert.deepEqual(result.failures, []);
    const apiExit = Number(await fs.readFile(path.join(marks, 'api.exit'), 'utf8'));
    const dbTerm = Number(await fs.readFile(path.join(marks, 'db.term'), 'utf8'));
    assert.ok(dbTerm >= apiExit, `db got SIGTERM ${apiExit - dbTerm} ms before api finished draining`);
    assert.equal(await readPids(projectDir), null);
  });

  it('leaves what a dependent needs running when that dependent could not be stopped', async () => {
    // cache <- db <- api, and web on its own; api has no start token.
    const entry = (pid: number, token: string | undefined, dependsOn: string[]): PidServiceInfo => ({
      ...pidInfo(pid, token),
      dependsOn,
    });
    await writePidsFile({
      cache: entry(9104, 'cache-token', []),
      db: entry(9103, 'db-token', ['cache']),
      api: entry(9101, undefined, ['db']),
      web: entry(9102, 'web-token', []),
    });
    const tokens: Record<number, string> = { 9102: 'web-token', 9103: 'db-token', 9104: 'cache-token' };
    const signalled = new Set<number>();
    const signals: string[] = [];
    const result = await stopServices(projectDir, undefined, {}, {
      graceMs: 20,
      confirmMs: 50,
      pidRunning: (pid) => !signalled.has(pid),
      pidAlive: (pid) => !signalled.has(pid),
      readStartToken: async (pid) => (signalled.has(pid) ? null : tokens[pid] ?? null),
      groupState: (pid) => (signalled.has(pid) ? 'gone' : 'alive'),
      sendSignal: (pid, signal) => {
        signals.push(`${pid}:${signal}`);
        signalled.add(pid);
        return { status: 'sent' };
      },
    });

    assert.deepEqual(signals, ['9102:SIGTERM'], 'only web may be signalled; db and cache stay up under api');
    assert.deepEqual(result.stopped, ['web']);
    assert.deepEqual(result.unverified, ['api']);
    assert.deepEqual([...result.remaining].sort(), ['api', 'cache', 'db']);
    assert.ok(result.failures.some((f) => f.includes('did not stop service "db"') && f.includes('"api" depends on it')));
    assert.ok(result.failures.some((f) => f.includes('did not stop service "cache"') && f.includes('"db" depends on it')));
    const pids = await readPids(projectDir);
    assert.deepEqual(Object.keys(pids?.services ?? {}).sort(), ['api', 'cache', 'db']);
  });

  it('kills a service whose group leader exits but whose children live on', { timeout: 10_000 }, async (t) => {
    // The leader exits only after stopServices reads its token (a timed exit races CI),
    // and IPC proves the grandchild is up before that.
    const grandchildScript = `
      process.on('SIGTERM', () => {});
      setTimeout(() => {}, 60_000);
      process.send('ready');
    `;
    const child = spawn(
      process.execPath,
      ['-e', `
        const { spawn } = require('node:child_process');
        const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], {
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        grandchild.once('message', () => process.send(grandchild.pid));
        process.once('message', () => process.exit(0));
      `],
      { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    spawned.push(child);
    const [grandchildPid] = await once(child, 'message', { signal: t.signal });
    assert.equal(typeof grandchildPid, 'number');

    const pid = child.pid!;
    const token = await readProcessStartToken(pid);
    assert.ok(token, 'this test needs a real start token');
    await writePidsFile({ api: pidInfo(pid, token) });

    const signals: NodeJS.Signals[] = [];
    const result = await stopServices(projectDir, undefined, {}, {
      // The grandchild ignores SIGTERM, so no long grace period is needed.
      graceMs: 20,
      readStartToken: async (leaderPid) => {
        assert.equal(leaderPid, pid);
        const current = await readProcessStartToken(leaderPid);
        assert.equal(current, token, 'ownership must be verified while the leader is alive');

        // Hold the first verification open until the leader has really exited
        // and been reaped. Return the real token just read, not a mocked one.
        const exited = once(child, 'exit', { signal: t.signal });
        child.send('exit');
        assert.deepEqual(await exited, [0, null]);
        return current;
      },
      sendSignal: (groupPid, signal) => {
        assert.equal(groupPid, pid);
        assert.equal(isPidRunning(pid), false, 'the leader must already be gone');
        assert.ok(isPidRunning(grandchildPid), 'the grandchild must survive until SIGKILL');
        signals.push(signal);
        process.kill(-groupPid, signal);
        return { status: 'sent' };
      },
    });

    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    assert.deepEqual(result.stopped, ['api']);
    assert.deepEqual(result.unverified, []);
    assert.deepEqual(result.failures, []);
    // Under a PID 1 that does not reap, killed members stay zombies and kill(-pid, 0)
    // still succeeds, so ask whether anything in the group can still run.
    assert.equal(processGroupAliveAfterKill(pid), false, 'nothing in the group may still run');
    assert.equal(await readPids(projectDir), null, 'the confirmed teardown must remove the PID file');
  });

  it('refuses a PID file copied from another project instead of killing the original project process', async () => {
    const original = await startSleeper();
    const pid = original.pid!;
    const token = (await readProcessStartToken(pid)) ?? undefined;

    await writePids(projectDir, {
      version: 1,
      project: '/the/original/checkout',
      startedAt: new Date().toISOString(),
      services: { api: pidInfo(pid, token) },
    });

    await assert.rejects(stopServices(projectDir), /invalid Portler PID file/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(isPidRunning(pid), true, 'the original checkout process must not be signalled from a copied PID file');
  });

});

describe('stopServices: a PID 1 that does not reap', () => {
  it('reports a service as stopped once its group holds only zombies, and drops its entry', { skip: process.platform !== 'linux' }, async () => {
    // In a container whose PID 1 never reaps orphans (tail -f /dev/null, a shell), a
    // service that exits on SIGTERM stays a zombie, and its group still answers kill(-pgid, 0).
    const group = await startZombieGroup(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)']);
    try {
      const token = await readProcessStartToken(group.pgid);
      assert.ok(token, 'the leader has a start token');
      await writePidsFile({ api: pidInfo(group.pgid, token) });

      const result = await stopServices(projectDir);

      assert.deepEqual(result.failures, []);
      assert.deepEqual(result.stopped, ['api']);
      assert.deepEqual(result.remaining, []);
      assert.equal(await readPids(projectDir), null, 'the entry is dropped');
      assert.equal(isPidRunning(group.pgid), true, 'the leader is a zombie, so kill(pid, 0) still sees it');
    } finally {
      await group.release();
    }
  });
});

// `down` prunes an entry reported `stopped`. The OS will not recycle a pid on cue, so
// these tests inject the syscalls as hooks.
describe('stopServices: the SIGKILL round', () => {
  const PID = 424_242;
  const TOKEN = 'start-token-of-our-service';

  // The group survives SIGTERM, so the SIGKILL round always runs.
  function stubbornHooks(overrides: Partial<StopHooks> = {}): StopHooks {
    return {
      graceMs: 20,
      confirmMs: 40,
      pidRunning: () => true,
      groupState: () => 'alive',
      readStartToken: async () => TOKEN,
      sendSignal: () => ({ status: 'sent' }),
      ...overrides,
    };
  }

  beforeEach(async () => {
    await writePidsFile({ api: pidInfo(PID, TOKEN) });
  });

  it('signals a group whose leader is gone only for a service this process started, and never a reused pid', async () => {
    const run = async (options: StopOptions, leader: 'gone' | 'reused') => {
      await writePidsFile({ api: pidInfo(PID, TOKEN) });
      const signals: NodeJS.Signals[] = [];
      let alive = true;
      const result = await stopServices(projectDir, undefined, options, stubbornHooks({
        pidRunning: () => leader === 'reused',
        readStartToken: async () => (leader === 'reused' ? 'a-stranger-took-this-pid' : null),
        groupState: () => (alive ? 'alive' : 'gone'),
        sendSignal: (_pid, signal) => {
          signals.push(signal);
          alive = false;
          return { status: 'sent' };
        },
      }));
      return { signals, result };
    };
    const watched = (name: string, pid: number) => (asked: string, info: PidServiceInfo) => asked === name && info.pid === pid;
    const own = await run({ startedHere: watched('api', PID) }, 'gone');
    assert.deepEqual(own.signals, ['SIGTERM']);
    assert.deepEqual(own.result.stopped, ['api']);
    const other = await run({ startedHere: watched('web', PID) }, 'gone');
    assert.deepEqual(other.signals, [], 'another service\'s start proves nothing');
    assert.deepEqual(other.result.unverified, ['api']);
    const lost = await run({ startedHere: () => false }, 'gone');
    assert.deepEqual(lost.signals, [], 'a watch that saw the group empty proves nothing');
    const reused = await run({ startedHere: watched('api', PID) }, 'reused');
    assert.deepEqual(reused.signals, [], 'a pid another process holds is never signalled');
  });

  it('keeps the entry and never SIGKILLs when the token is RECYCLED or UNREADABLE before SIGKILL', async () => {
    // UNREADABLE: the /proc entry vanished mid-read, or ps failed.
    for (const laterToken of ['a-stranger-took-this-pid', null]) {
      const signals: NodeJS.Signals[] = [];
      let round = 0;

      const result = await stopServices(
        projectDir,
        undefined,
        {},
        stubbornHooks({
          readStartToken: async () => {
            round += 1;
            return round === 1 ? TOKEN : laterToken;
          },
          sendSignal: (_pid, signal) => {
            signals.push(signal);
            return { status: 'sent' };
          },
        }),
      );

      assert.deepEqual(signals, ['SIGTERM'], `token ${laterToken}: the stranger's process group must never be SIGKILLed`);
      assert.deepEqual(result.stopped, [], `token ${laterToken}: a group we could not finish killing is not "stopped"`);
      assert.deepEqual(result.unverified, ['api'], `token ${laterToken}`);
      assert.deepEqual(Object.keys((await readPids(projectDir))?.services ?? {}), ['api'], `token ${laterToken}: the PID entry must be kept, not pruned`);
    }
  });

  it('keeps the entry when the group survives SIGKILL or the kernel REFUSES the signal', async () => {
    const cases: Array<[string, Partial<StopHooks>, RegExp]> = [
      // As with a process wedged in uninterruptible sleep.
      ['survives SIGKILL', {}, /still alive/],
      // EPERM: the group exists and is not ours to signal.
      ['EPERM', { sendSignal: () => ({ status: 'error', message: 'could not send SIGTERM to process group 424242: EPERM' }) }, /EPERM/],
    ];
    for (const [name, overrides, failure] of cases) {
      const result = await stopServices(projectDir, undefined, {}, stubbornHooks(overrides));

      assert.deepEqual(result.stopped, [], name);
      assert.equal(result.failures.length, 1, name);
      assert.match(result.failures[0]!, failure, name);
      assert.ok((await readPids(projectDir))?.services.api, `${name}: the PID entry must be kept`);
    }
  });

  // macOS answers EPERM to kill(-pgid) while every member of the group is exiting or a zombie.
  it('reports "stopped" when the kernel refuses a signal and the group is gone right after', async () => {
    for (const refused of ['SIGTERM', 'SIGKILL'] as const) {
      await writePidsFile({ api: pidInfo(PID, TOKEN) });
      let goneAt = Number.POSITIVE_INFINITY;
      const alive = () => Date.now() < goneAt;
      const signals: NodeJS.Signals[] = [];
      const result = await stopServices(
        projectDir,
        undefined,
        {},
        stubbornHooks({
          pidRunning: alive,
          groupState: () => (alive() ? 'alive' : 'gone'),
          sendSignal: (_pid, signal) => {
            signals.push(signal);
            if (signal !== refused) return { status: 'sent' };
            goneAt = Date.now() + 15;
            return { status: 'error', message: `could not send ${signal} to process group ${PID}: EPERM` };
          },
        }),
      );

      assert.deepEqual(signals, refused === 'SIGTERM' ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL'], refused);
      assert.deepEqual(result.failures, [], refused);
      assert.deepEqual(result.stopped, ['api'], refused);
      assert.equal(await readPids(projectDir), null, `${refused}: the entry is pruned`);
    }
  });

  it('reports "stopped" and prunes the entry when the SIGKILL round confirms the group gone, or it vanished on its own (ESRCH)', async () => {
    for (const vanishes of [false, true]) {
      const name = vanishes ? 'ESRCH' : 'SIGKILL confirmed';
      await writePidsFile({ api: pidInfo(PID, TOKEN) });
      let alive = true;

      const result = await stopServices(
        projectDir,
        undefined,
        {},
        stubbornHooks({
          pidRunning: () => alive,
          groupState: () => (alive ? 'alive' : 'gone'),
          sendSignal: (_pid, signal) => {
            if (vanishes) {
              alive = false;
              return { status: 'gone' };
            }
            if (signal === 'SIGKILL') alive = false;
            return { status: 'sent' };
          },
        }),
      );

      assert.deepEqual(result.stopped, ['api'], name);
      assert.deepEqual(result.unverified, [], name);
      assert.deepEqual(result.failures, [], name);
      assert.equal(await readPids(projectDir), null, `${name}: a confirmed teardown prunes the entry`);
    }
  });

  it('confirms a zombie-only group after its own SIGKILL even when the check before it never settles', async () => {
    // Under a non-reaping PID 1 on a busy host, processes exiting mid-scan can hold the
    // strict check at "alive" all grace period; after our SIGKILL the after-kill check decides.
    const signals: NodeJS.Signals[] = [];
    const result = await stopServices(
      projectDir,
      undefined,
      {},
      stubbornHooks({
        pidRunning: () => true, // a zombie leader still answers kill(pid, 0)
        pidAlive: () => false, // ...but it is a zombie
        groupState: () => 'alive', // the check before SIGKILL never settles
        groupStateAfterKill: () => 'gone',
        sendSignal: (_pid, signal) => {
          signals.push(signal);
          return { status: 'sent' };
        },
      }),
    );

    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'], 'the after-kill check is only used once SIGKILL went out');
    assert.deepEqual(result.stopped, ['api']);
    assert.deepEqual(result.failures, []);
    assert.equal(await readPids(projectDir), null, 'the entry is dropped');
  });
});

// The `docker run` shell is gone and its client stays in the group until the container
// goes; the fake docker's `rm` drops a marker that makes that member exit, as the real one does.
describe('stopServices: a container whose docker run shell is gone', () => {
  const removedMarker = () => path.join(projectDir, 'removed');
  const inDocker = (pid: number, token: string | undefined, container = 'c-db'): PidServiceInfo => ({ ...pidInfo(pid, token), dockerContainer: container });

  async function fakeDocker(running = true): Promise<string> {
    const bin = path.join(projectDir, 'fake-bin');
    await fs.mkdir(bin, { recursive: true });
    // Labelled as Portler labels it: container c-<service> carries that service.
    const inspected = (service: string) => JSON.stringify({ id: 'sha256:c', labels: { 'portler.project': projectDir, 'portler.service': service }, running });
    await fs.writeFile(
      path.join(bin, 'docker'),
      [
        '#!/bin/sh',
        'for last; do :; done',
        'case "$1" in',
        `  rm) : > '${removedMarker()}'; exit 0 ;;`,
        `  network) [ "$2" = rm ] && : > '${removedMarker()}-network'; printf '%s\\n' '${JSON.stringify({ id: 'net-id', labels: { 'portler.project': projectDir } })}' ;;`,
        `  inspect) case "$last" in c-gone) echo "Error: No such object: c-gone" >&2; exit 1 ;; c-cache) printf '%s\\n' '${inspected('cache')}' ;; *) printf '%s\\n' '${inspected('db')}' ;; esac ;;`,
        '  *) echo "Error: No such object" >&2; exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    return bin;
  }

  /**
   * Records `entries`, puts the fake docker on PATH and stops them by name. With `hooks`, signals are
   * recorded and not sent unless `hooks.sendSignal` says otherwise. Returns the result, signals and warning lines.
   */
  async function stopRemoved(entries: Record<string, PidServiceInfo>, hooks?: StopHooks, { running = true } = {}) {
    useFakeDocker(await fakeDocker(running));
    await writePidsFile(entries);
    const signals: NodeJS.Signals[] = [];
    const stderr: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const result = await stopServices(projectDir, Object.keys(entries), {}, hooks && {
      graceMs: 20,
      sendSignal: (_pid, signal) => {
        signals.push(signal);
        return { status: 'sent' };
      },
      ...hooks,
    });
    process.stderr.write = savedWrite;
    return { result, signals, warnings: stderr.filter((line) => line.includes('warning')) };
  }

  async function assertPrunedAsStopped(result: Awaited<ReturnType<typeof stopServices>>, name: string): Promise<void> {
    assert.deepEqual(result.stopped, [name]);
    assert.deepEqual(result.unverified, []);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.completed, [name]);
    assert.equal((await readPids(projectDir))?.services[name], undefined, 'the entry is pruned');
  }

  /** A group whose leader has exited, leaving one member that runs until the container is removed (or forever). */
  async function orphanedGroup(exitOnRemoval: boolean): Promise<{ leader: number; member: number }> {
    const memberFile = path.join(projectDir, `member-${Date.now()}`);
    const body = exitOnRemoval
      ? `const fs=require('fs');setInterval(()=>{if(fs.existsSync(${JSON.stringify(removedMarker())}))process.exit(0)},25)`
      : 'setInterval(()=>{},1000)';
    const leaderScript =
      `const c=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(body)}],{stdio:'ignore'});` +
      `c.unref();require('fs').writeFileSync(${JSON.stringify(memberFile)},String(c.pid));process.exit(0)`;
    const leader = spawn(process.execPath, ['-e', leaderScript], { detached: true, stdio: 'ignore' });
    spawned.push(leader);
    await once(leader, 'exit');
    const member = Number(await fs.readFile(memberFile, 'utf8'));
    return { leader: leader.pid!, member };
  }

  it('reports it stopped and prunes the entry once removing the container ends the group', { timeout: 15_000 }, async () => {
    const { leader, member } = await orphanedGroup(true);
    assert.ok(isPidRunning(member), 'the left-behind member runs before down');

    const { result } = await stopRemoved({ db: inDocker(leader, undefined) });

    await assertPrunedAsStopped(result, 'db');
    assert.deepEqual(result.containersRemoved, ['db']);
    assert.ok(await waitForExit(member), 'the member exited when its container was removed');
  });

  it('counts a removed container stopped when its tokenless leader is left a zombie', { timeout: 15_000 }, async () => {
    // Under a PID 1 that does not reap, the exited shell stays a zombie, so a tokenless
    // entry verifies as unverifiable.
    const { result, signals, warnings } = await stopRemoved({ db: inDocker(4242, undefined) }, {
      confirmMs: 200,
      pidRunning: () => true, // a zombie leader still answers kill(pid, 0)
      pidAlive: () => false, // ...but it is a zombie
      groupState: () => 'gone', // and nothing runnable is left in its group
      readStartToken: async () => 'Mon Oct 12 20:48:05 2026 4242',
    });

    await assertPrunedAsStopped(result, 'db');
    assert.deepEqual(signals, [], 'nothing is signalled');
    assert.deepEqual(warnings, [], 'and nothing is warned about');
  });

  it('counts a removed container stopped when its leader pid now belongs to a stranger', { timeout: 15_000 }, async () => {
    // The shell's pid now leads a stranger's live group; the token proves it is not ours.
    const { result, signals } = await stopRemoved({ db: inDocker(4242, 'Mon Oct 12 20:48:05 2026 4242') }, {
      confirmMs: 200,
      pidRunning: () => true, // the stranger answers kill(pid, 0)
      pidAlive: () => true, // and is runnable
      groupState: () => 'alive', // and leads its own group under that number
      readStartToken: async () => 'Tue Oct 13 09:00:00 2026 4242',
    });

    await assertPrunedAsStopped(result, 'db');
    assert.deepEqual(signals, [], 'the stranger is never signalled');
  });

  for (const outlives of [false, true]) {
    const title = outlives
      ? 'keeps the entry when the group of a leader that exited just before the round outlives the wait'
      : 'counts a removed container stopped when its leader exits just before the signal round';
    it(title, { timeout: 15_000 }, async () => {
      // The shell lives through the removal and settle checks, then exits just before the
      // signal round, leaving its client in the group for a moment.
      const token = 'Mon Oct 12 20:48:05 2026 4242';
      let verifies = 0;
      let exited = false;
      let groupChecksAfterExit = 0;
      const { result, signals } = await stopRemoved({ db: inDocker(4242, token) }, {
        confirmMs: 300,
        // first verify: the reuse check before the round (leader still ours);
        // second: the signal round (the leader has just exited)
        pidRunning: () => {
          verifies += 1;
          if (verifies >= 2) exited = true;
          return !exited;
        },
        pidAlive: () => !exited,
        readStartToken: async () => (exited ? null : token),
        groupState: () => {
          if (!exited) return 'alive';
          groupChecksAfterExit += 1;
          return outlives || groupChecksAfterExit < 3 ? 'alive' : 'gone';
        },
      });

      assert.deepEqual(signals, [], 'nothing is signalled');
      if (outlives) {
        assert.deepEqual(result.stopped, []);
        assert.deepEqual(result.unverified, ['db']);
        assert.ok((await readPids(projectDir))?.services.db, 'the entry is kept');
      } else {
        await assertPrunedAsStopped(result, 'db');
      }
    });
  }

  it('keeps a group seen gone during the settle wait counted as gone while another group holds the wait', { timeout: 15_000 }, async () => {
    // db (no start token) and cache lost their shells before down. db's group is seen gone
    // mid-wait, then a stranger leads a group under its pid; cache's group never goes.
    let dbProbes = 0;
    let stranger = false;
    const { result, signals, warnings } = await stopRemoved({
      db: inDocker(4646, undefined),
      cache: inDocker(4747, 'Mon Oct 12 20:48:05 2026 4747', 'c-cache'),
    }, {
      confirmMs: 300,
      // db's pid is free until its group is seen gone, then a stranger holds it
      pidRunning: (pid) => (pid === 4646 ? stranger : false),
      pidAlive: (pid) => (pid === 4646 ? stranger : false),
      readStartToken: async (pid) => (pid === 4646 && stranger ? 'Mon Oct 12 21:00:00 2026 4646' : null),
      groupState: (pid) => {
        if (pid !== 4646) return 'alive'; // cache's group never goes
        dbProbes += 1;
        if (dbProbes === 2) {
          stranger = true;
          return 'gone';
        }
        return 'alive'; // before: the old group; after: the stranger's own
      },
    });

    assert.deepEqual(signals, [], 'nothing is signalled');
    assert.deepEqual(result.stopped, ['db']);
    assert.deepEqual(result.unverified, ['cache']);
    assert.equal((await readPids(projectDir))?.services.db, undefined, "db's entry is pruned");
    assert.ok((await readPids(projectDir))?.services.cache, "cache's entry is kept");
    assert.deepEqual(warnings.filter((line) => line.includes('"db"')), [], 'db, seen gone, is not warned about');
  });

  it('does not call an already-exited container stopped, only prunes its entry', { timeout: 15_000 }, async () => {
    const leader = spawn(process.execPath, ['-e', 'process.exit(0)'], { detached: true, stdio: 'ignore' });
    spawned.push(leader);
    await once(leader, 'exit');

    const { result } = await stopRemoved({ db: inDocker(leader.pid!, undefined) }, undefined, { running: false });

    assert.deepEqual(result.stopped, []);
    assert.deepEqual(result.unverified, []);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.containersRemoved, [], 'an exited container was not running, so removing it took nothing away');
    assert.equal((await readPids(projectDir))?.services.db, undefined, 'the stale entry is pruned');
  });

  it('judges each held-back container at its own deadline within one confirm window, with one warning each', { timeout: 15_000 }, async () => {
    // db's shell exited before down, so db spends the settle wait; cache's exits just
    // before the signal round and gets its own window after it. Neither group ever goes.
    const token = 'Mon Oct 12 20:48:05 2026 5252';
    let cacheVerifies = 0;
    let cacheExited = false;
    const dbProbes: number[] = [];
    const confirmMs = 500;
    const { result, warnings } = await stopRemoved({
      db: inDocker(4242, 'Mon Oct 12 20:48:05 2026 4242'),
      cache: inDocker(5252, token, 'c-cache'),
    }, {
      confirmMs,
      pidRunning: (pid) => {
        if (pid === 4242) return false; // db's leader exited before down started
        cacheVerifies += 1; // first: the reuse check before the round; second: the round
        if (cacheVerifies >= 2) cacheExited = true;
        return !cacheExited;
      },
      pidAlive: (pid) => (pid === 4242 ? false : !cacheExited),
      readStartToken: async (pid) => (pid === 5252 && !cacheExited ? token : null),
      groupState: (pid) => {
        if (pid === 4242) dbProbes.push(Date.now());
        return 'alive'; // neither group ever goes
      },
    });

    assert.deepEqual(result.stopped, []);
    assert.deepEqual([...result.unverified].sort(), ['cache', 'db']);
    assert.ok((await readPids(projectDir))?.services.db, 'the entry is kept');
    for (const name of ['db', 'cache']) assert.equal(warnings.filter((line) => line.includes(`"${name}"`)).length, 1, `one warning for ${name}`);
    const span = dbProbes[dbProbes.length - 1]! - dbProbes[0]!;
    assert.ok(span < confirmMs * 1.6, `db's group was watched for ${span} ms, about one ${confirmMs} ms window, not two`);
  });

  it('removes the network of a kept entry whose container is gone already', { timeout: 15_000 }, async () => {
    // A live pid without a start token is kept unsignalled; its container no longer exists.
    const live = await startSleeper();
    const { result } = await stopRemoved({ db: { ...inDocker(live.pid!, undefined, 'c-gone'), dockerNetwork: 'net-x' } }, { confirmMs: 300 });
    assert.deepEqual(result.unverified, ['db']);
    assert.deepEqual(result.containersKept, []);
    await fs.access(`${removedMarker()}-network`).catch(() => assert.fail('no container of db is left on the network: it is removed'));
  });

  it('still keeps the entry when the group outlives its removed container', { timeout: 15_000 }, async () => {
    const { leader, member } = await orphanedGroup(false);
    try {
      const { result, signals } = await stopRemoved({ db: { ...inDocker(leader, undefined), dockerNetwork: 'net-x' } }, { confirmMs: 300 });
      assert.deepEqual(signals, [], 'nothing is signalled');
      assert.deepEqual(result.stopped, []);
      assert.deepEqual(result.unverified, ['db']);
      assert.deepEqual(result.completed, []);
      assert.deepEqual(result.containersRemoved, ['db'], 'the container is gone even though the entry is kept');
      await fs.access(`${removedMarker()}-network`).catch(() => assert.fail('with its container gone, nothing holds the network: it is removed'));
      assert.ok((await readPids(projectDir))?.services.db, 'the entry is kept');
      assert.ok(isPidRunning(member), 'the member still runs');
    } finally {
      try {
        process.kill(member, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });
});

describe('stopServices in dependency levels with a Docker network', () => {
  /** A fake docker on PATH that logs every call; `network rm` fails when `networkRmFails`. */
  async function networkDocker(networkRmFails: boolean, service = 'api'): Promise<{ bin: string; log: string }> {
    const bin = path.join(projectDir, 'fake-bin');
    const log = path.join(projectDir, 'docker.log');
    await fs.mkdir(bin, { recursive: true });
    const container = JSON.stringify({ id: `sha256:c-${service}`, labels: { 'portler.project': projectDir, 'portler.service': service }, running: true });
    const network = JSON.stringify({ id: 'net-id', labels: { 'portler.project': projectDir } });
    const rm = networkRmFails
      ? `echo "Error response from daemon: error while removing network: network net-x has active endpoints" >&2; exit 1`
      : 'exit 0';
    await fs.writeFile(
      path.join(bin, 'docker'),
      [
        '#!/bin/sh',
        `echo "$*" >> '${log}'`,
        'case "$1 $2" in',
        `  "network inspect") printf '%s\\n' '${network}' ;;`,
        `  "network rm") ${rm} ;;`,
        `  inspect*) printf '%s\\n' '${container}' ;;`,
        '  rm*) exit 0 ;;',
        '  *) echo "Error: No such object" >&2; exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    return { bin, log };
  }

  /** api runs in Docker and is the only entry naming the network; it depends on a local db. */
  async function mixedStack(): Promise<Record<string, PidServiceInfo>> {
    const api = await startSleeper();
    const db = await startSleeper();
    const services: Record<string, PidServiceInfo> = {
      api: {
        ...pidInfo(api.pid!, (await readProcessStartToken(api.pid!)) ?? undefined),
        dockerContainer: 'c-api',
        dockerNetwork: 'net-x',
        dependsOn: ['db'],
      },
      db: { ...pidInfo(db.pid!, (await readProcessStartToken(db.pid!)) ?? undefined), dependsOn: [] },
    };
    await writePidsFile(services);
    return services;
  }

  it('removes the network after the last level, though the entry naming it was pruned in the first', { timeout: 15_000 }, async () => {
    await mixedStack();
    const { bin, log } = await networkDocker(false);
    useFakeDocker(bin);
    const result = await stopServices(projectDir);
    assert.deepEqual(result.failures, []);
    assert.deepEqual([...result.completed].sort(), ['api', 'db']);
    assert.deepEqual(result.remaining, []);
    assert.deepEqual(result.containersRemoved, ['api'], 'the staged stop reports the container its first level removed');
    assert.equal(await readPids(projectDir), null);
    const calls = (await fs.readFile(log, 'utf8')).split('\n');
    assert.ok(calls.includes('network rm net-id'), `the network was removed; docker calls:\n${calls.join('\n')}`);
  });

  it('keeps the entry that names a network it could not remove', { timeout: 15_000 }, async () => {
    const services = await mixedStack();
    const { bin } = await networkDocker(true);
    useFakeDocker(bin);
    let stderr = '';
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    const result = await stopServices(projectDir);
    process.stderr.write = savedWrite;
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0]!, /could not remove Docker network "net-x"/);
    assert.deepEqual(result.completed, ['db']);
    assert.deepEqual(result.remaining, ['api']);
    assert.deepEqual((await readPids(projectDir))?.services, { api: services.api });
    assert.doesNotMatch(stderr, /once Docker is reachable/, 'Docker answered, so it is reachable');
    assert.match(stderr, /re-run "portler down" once the cause is fixed/);
  });

  it('leaves the network alone while a service on it is kept running for a dependent', { timeout: 15_000 }, async () => {
    // db runs in Docker on the network; app depends on it and cannot be proven Portler's.
    const db = await startSleeper();
    const app = await startSleeper();
    await writePidsFile({
      db: { ...pidInfo(db.pid!, (await readProcessStartToken(db.pid!)) ?? undefined), dockerContainer: 'c-db', dockerNetwork: 'net-x', dependsOn: [] },
      app: { ...pidInfo(app.pid!, undefined), dependsOn: ['db'] },
    });
    const { bin, log } = await networkDocker(true, 'db');
    useFakeDocker(bin);
    const result = await stopServices(projectDir);
    assert.deepEqual([...result.remaining].sort(), ['app', 'db']);
    assert.deepEqual(result.failures, ['did not stop service "db": "app" depends on it and could not be stopped']);
    const calls = await fs.readFile(log, 'utf8').catch(() => '');
    assert.doesNotMatch(calls, /network rm/, `the network stays while db runs on it; docker calls:\n${calls}`);
  });
});
