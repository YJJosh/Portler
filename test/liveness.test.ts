import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readProcessStartToken } from '../src/process/identity.ts';
import { serviceLiveness } from '../src/process/liveness.ts';
import { isPidAlive, isPidRunning, processGroupAlive, readPids } from '../src/process/pids.ts';
import { startZombieGroup, waitFor } from './zombie-group.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));

it('up refuses to overwrite an orphan group retained by down', { timeout: 20_000 }, async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-orphan-live-')));
  const groups = new Set<number>();
  const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
  });
  try {
    await fs.writeFile(path.join(dir, 'portler.yml'), 'services: {worker: {command: "sleep 600 & echo $! > member; wait"}}\n');
    const started = run('up', '-d');
    assert.equal(started.status, 0, started.stderr);
    const info = (await readPids(dir))!.services.worker!;
    groups.add(info.pid);
    let member = 0;
    for (let attempt = 0; attempt < 100 && !member; attempt++) {
      member = Number(await fs.readFile(path.join(dir, 'member'), 'utf8').catch(() => ''));
      if (!member) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(member > 0, 'the service spawned a member before killing its leader');
    process.kill(info.pid, 'SIGKILL');
    // The leader must be reaped: a zombie still holds its PID and start token, so
    // down could prove the group ours. A PID 1 without --init never reaps it.
    if (await waitFor(() => isPidRunning(info.pid), false)) {
      t.skip('the killed leader was never reaped; run under a process that reaps orphans (docker run --init)');
      return;
    }
    assert.equal(isPidAlive(info.pid), false);
    assert.ok(processGroupAlive(info.pid));
    const down = run('down');
    assert.equal(down.status, 1, down.stderr);
    const pidsPath = path.join(dir, '.portler', 'pids.json');
    const retained = await fs.readFile(pidsPath, 'utf8');
    assert.equal((await readPids(dir))!.services.worker!.pid, info.pid);

    const up = run('up', '-d');
    // Track even a buggy replacement so fail-before never leaks a process.
    const replacement = (await readPids(dir))?.services.worker;
    if (replacement) groups.add(replacement.pid);
    assert.equal(up.status, 1, `up must not start a replacement: ${up.stdout} ${up.stderr}`);
    assert.match(up.stderr, /leader PID \d+ is gone.*ownership cannot be verified/);
    assert.match(up.stderr, /already running: worker/);
    assert.equal(await fs.readFile(pidsPath, 'utf8'), retained);
    const ps = run('ps');
    assert.match(ps.stdout, /running \(group\)/);
    assert.match(ps.stderr, /ownership cannot be verified/);
    const restart = run('restart', 'worker');
    assert.equal(restart.status, 1, restart.stderr);
    assert.match(restart.stderr, /restart could not stop: worker .*Stop them yourself: list each group with "ps -eo pid,pgid,command \| awk '\$2 == <pid>'" \(its first process is gone\)/);
    assert.doesNotMatch(restart.stderr, /ps -o pid,ppid,lstart,command -p/, 'that pid is gone');
    assert.equal(await fs.readFile(pidsPath, 'utf8'), retained);
    const clean = run('clean');
    assert.equal(clean.status, 1, clean.stderr);
    assert.equal(await fs.readFile(pidsPath, 'utf8'), retained);
    assert.ok(isPidAlive(member), 'no unverified member was signalled');

    const liveness = await serviceLiveness(dir, 'api', { ...info, dockerContainer: 'old-container' }, async () => {
      throw new Error('a live group already establishes conservative liveness');
    });
    assert.equal(liveness.status, 'running');
    if (liveness.status === 'running') assert.equal(liveness.via, 'group');
  } finally {
    // These groups were all started by this test, including any buggy replacement.
    for (const pid of groups) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    for (const pid of groups) await waitFor(() => processGroupAlive(pid), false);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('the rollback of a failed startup stops the group its exited service left behind', { timeout: 30_000 }, async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-orphan-rollback-')));
  const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
  });
  // Only the member this test saw, and only while its start token still matches.
  let member: { pid: number; token: string | null } | undefined;
  const readMember = async () => {
    const pid = Number(await fs.readFile(path.join(dir, 'member'), 'utf8').catch(() => '0'));
    return pid > 0 ? { pid, token: await readProcessStartToken(pid) } : undefined;
  };
  try {
    // The leader exits during startup; the member it started stays in its group, as a build server does.
    await fs.writeFile(path.join(dir, 'portler.yml'), 'services: {api: {command: "sleep 60 & echo $! > member; exit 1", port: 8080, port_env: PORT}}\n');
    const first = run('up', '-d');
    member = await readMember();
    assert.equal(first.status, 1, first.stderr);
    assert.ok(member, first.stderr);
    assert.match(first.stderr, /service "api" exited before it became ready/);
    assert.doesNotMatch(first.stderr, /did not verify that group|rollback was incomplete/);
    assert.equal(await waitFor(() => isPidAlive(member!.pid), false), false, 'the member was stopped with its group');
    member = undefined;
    assert.equal((await readPids(dir))?.services.api, undefined);
    // Nothing is left that would make the next up refuse.
    const again = run('up', '-d');
    assert.doesNotMatch(again.stderr, /already running/);
    assert.match(again.stderr, /service "api" exited before it became ready/);
    member = await readMember();
  } finally {
    if (member?.token && await readProcessStartToken(member.pid) === member.token) {
      try { process.kill(member.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('a proven reused leader does not retain an unrelated live group', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  try {
    await once(child, 'spawn');
    assert.ok(processGroupAlive(child.pid!));
    assert.deepEqual(await serviceLiveness('/unused', 'api', {
      pid: child.pid!, command: 'x', cwd: '/unused', startedAt: new Date().toISOString(), startToken: 'definitely-not-the-current-token',
    }), { status: 'dead' });
  } finally {
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
});

it('a Linux zombie-only group does not block a replacement', { skip: process.platform !== 'linux' }, async () => {
  const group = await startZombieGroup(process.execPath, ['-e', 'setTimeout(() => {}, 200)']);
  try {
    assert.equal(await waitFor(() => isPidAlive(group.pgid), false), false);
    const check = () => serviceLiveness('/unused', 'api', { pid: group.pgid, command: 'x', cwd: '/unused', startedAt: new Date().toISOString() });
    // A /proc scan that races an exit elsewhere on the host is unsettled and counts as alive; retry.
    let liveness = await check();
    for (const deadline = Date.now() + 10_000; liveness.status !== 'dead' && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      liveness = await check();
    }
    assert.deepEqual(liveness, { status: 'dead' });
  } finally {
    await group.release();
  }
});
