import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readPids, updatePids, writePids } from '../src/process/pids.ts';
import { waitForForegroundServices } from '../src/process/supervise.ts';
import { portlerDir } from '../src/state/index.ts';
import { withLifecycleLock, withLifecycleLockForTeardown, withProjectLock } from '../src/state/lock.ts';
import { CorruptStateFileError } from '../src/util/json-file.ts';
import { isTakeoverAllowed, LockTimeoutError, withDirLock } from '../src/util/lock.ts';

const OPTIONS = { staleMs: 30_000, waitMs: 5_000, description: 'test' };

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-lock-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('isTakeoverAllowed', () => {
  const host = os.hostname();

  it('never takes over a lock that is not yet stale', () => {
    assert.equal(isTakeoverAllowed({ pid: process.pid, host, at: '' }, 1_000, 30_000, host), false);
  });

  it('does NOT take over a stale-looking lock whose owner is still alive', () => {
    // A slow holder is still a holder; age alone would let two writers in.
    assert.equal(isTakeoverAllowed({ pid: process.pid, host, at: '' }, 60_000, 30_000, host), false);
  });

  it('takes over a stale lock whose owner is provably dead', () => {
    // pid 2^22 is above the default pid_max and cannot be running.
    assert.equal(isTakeoverAllowed({ pid: 4_194_303, host, at: '' }, 60_000, 30_000, host), true);
  });

  it('takes over a stale lock with an unreadable owner file', () => {
    // The holder crashed between mkdir and writing the owner file.
    assert.equal(isTakeoverAllowed(null, 60_000, 30_000, host), true);
  });

  it('NEVER steals a lock held by another host, however stale it looks', () => {
    // On a shared checkout (NFS, a devcontainer with its own hostname) that owner may be
    // mid-write, and its pid cannot be probed from here.
    assert.equal(isTakeoverAllowed({ pid: 1, host: 'other-host', at: '' }, 60_000, 30_000, host), false);
    assert.equal(isTakeoverAllowed({ pid: 1, host: 'other-host', at: '' }, 999_999_999, 30_000, host), false);
  });
});

describe('lock release', () => {
  it('does NOT delete a lock that was taken over while we held it', async () => {
    // Deleting a lock someone took over would let a third process in.
    const lockDir = path.join(dir, 'test.lock');
    let ownerDuringSection: string | undefined;

    await withDirLock(lockDir, OPTIONS, async () => {
      ownerDuringSection = await fs.readFile(path.join(lockDir, 'owner'), 'utf8');
      // Simulate a takeover: the lock is now held by someone else entirely.
      await fs.writeFile(
        path.join(lockDir, 'owner'),
        JSON.stringify({ pid: 999_999, host: os.hostname(), at: new Date().toISOString(), token: 'someone-elses-token' }),
        'utf8',
      );
    });

    assert.ok(ownerDuringSection?.includes('token'), 'the lock records a per-acquisition token');
    const stillHeld = await fs.readFile(path.join(lockDir, 'owner'), 'utf8');
    assert.match(stillHeld, /someone-elses-token/, "the late releaser must not delete the new holder's lock");
  });

  it('releases a lock that is still ours', async () => {
    const lockDir = path.join(dir, 'test.lock');
    await withDirLock(lockDir, OPTIONS, async () => undefined);

    assert.equal(await fs.access(lockDir).then(() => true, () => false), false);
  });
});

describe('the lifecycle lock and the project lock do not deadlock', () => {
  it('nests project-lock work inside the lifecycle lock', async () => {
    // Lock order: lifecycle outer, project inner, never the reverse. Otherwise (or as
    // one lock) this hangs.
    await withLifecycleLock(dir, async () => {
      await updatePids(dir, (pids) => {
        pids.services.api = { pid: 1, command: 'x', cwd: dir, startedAt: new Date().toISOString() };
      });
      await withProjectLock(dir, async () => undefined);
    });

    const pids = await readPids(dir);
    assert.deepEqual(Object.keys(pids?.services ?? {}), ['api']);
  });

  it('serializes two lifecycle sections', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;

    await Promise.all(
      Array.from({ length: 4 }, () =>
        withLifecycleLock(dir, async () => {
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          await new Promise((resolve) => setTimeout(resolve, 10));
          concurrent -= 1;
        }),
      ),
    );

    assert.equal(maxConcurrent, 1, 'up/down/restart decisions must not overlap');
  });
});

describe('withDirLock', () => {
  it('serializes concurrent critical sections', async () => {
    const lockDir = path.join(dir, 'test.lock');
    let concurrent = 0;
    let maxConcurrent = 0;

    await Promise.all(
      Array.from({ length: 8 }, () =>
        withDirLock(lockDir, OPTIONS, async () => {
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          await new Promise((resolve) => setTimeout(resolve, 10));
          concurrent -= 1;
        }),
      ),
    );

    assert.equal(maxConcurrent, 1, 'the lock must admit exactly one holder at a time');
  });

  it('a waiter that judged the old lock stale never moves the lock another waiter just took over', async () => {
    const lockDir = path.join(dir, 'stale.lock');
    const dead = await new Promise<number>((resolve) => {
      const child = spawn(process.execPath, ['-e', '0']);
      child.on('exit', () => resolve(child.pid!));
    });
    await fs.mkdir(lockDir);
    await fs.writeFile(path.join(lockDir, 'owner'), JSON.stringify({ pid: dead, host: os.hostname(), at: '', token: 'old' }));
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockDir, old, old);

    let firstHolds!: () => void;
    const firstHolding = new Promise<void>((resolve) => { firstHolds = resolve; });
    let holders = 0;
    let maxHolders = 0;
    const critical = async (): Promise<void> => {
      holders += 1;
      maxHolders = Math.max(maxHolders, holders);
      firstHolds();
      await new Promise((resolve) => setTimeout(resolve, 200));
      holders -= 1;
    };
    // The second waiter's first look sees the stale lock, then stalls until the first waiter holds a new one.
    let calls = 0;
    const stalledStat = async (target: string) => {
      const result = await fs.stat(target);
      calls += 1;
      if (calls === 2) await firstHolding;
      return result;
    };

    const first = withDirLock(lockDir, { ...OPTIONS, staleMs: 1_000 }, critical);
    const second = withDirLock(lockDir, { ...OPTIONS, staleMs: 1_000, stat: stalledStat }, critical);
    await Promise.all([first, second]);
    assert.equal(maxHolders, 1, 'the stalled waiter moved the new holder\'s lock and entered too');
  });

  it('stops waiting for a held lock as soon as its signal is aborted', async () => {
    const lockDir = path.join(dir, 'test.lock');
    let release!: () => void;
    const holder = withDirLock(lockDir, OPTIONS, () => new Promise<void>((resolve) => { release = resolve; }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const controller = new AbortController();
    let entered = false;
    const waiter = withDirLock(lockDir, { ...OPTIONS, signal: controller.signal }, async () => { entered = true; });
    setTimeout(() => controller.abort(), 150);
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      await assert.rejects(
        Promise.race([
          waiter,
          new Promise((resolve) => { timer = setTimeout(resolve, 2_000, 'still waiting'); }),
        ]),
        { name: 'AbortError' },
      );
      assert.ok(Date.now() - startedAt < 1_500, 'the wait ends promptly');
      assert.equal(entered, false, 'an aborted wait never enters the critical section');
    } finally {
      clearTimeout(timer);
      release();
      await holder;
      await waiter.catch(() => undefined);
    }
  });

  it('does not take a free lock with an already aborted signal', async () => {
    const lockDir = path.join(dir, 'test.lock');
    const controller = new AbortController();
    controller.abort();
    let entered = false;
    await assert.rejects(withDirLock(lockDir, { ...OPTIONS, signal: controller.signal }, async () => { entered = true; }), { name: 'AbortError' });
    assert.equal(entered, false);
    assert.equal(await fs.access(lockDir).then(() => true, () => false), false);
  });

  it('releases the lock when the critical section throws', async () => {
    const lockDir = path.join(dir, 'test.lock');

    await assert.rejects(
      withDirLock(lockDir, OPTIONS, async () => {
        throw new Error('boom');
      }),
      /boom/,
    );

    assert.equal(await fs.access(lockDir).then(() => true, () => false), false);
    await withDirLock(lockDir, OPTIONS, async () => undefined);
  });

  it('waits out a lock whose owner on this host died, instead of giving up before it can be taken', async () => {
    // A command killed in its critical section leaves the lock, taken over once staleMs old.
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    const lockDir = path.join(dir, 'crashed.lock');
    await fs.mkdir(lockDir);
    await fs.writeFile(
      path.join(lockDir, 'owner'),
      JSON.stringify({ pid: dead.pid, host: os.hostname(), at: new Date().toISOString(), token: 'crashed' }),
    );

    const options = { staleMs: 600, waitMs: 200, description: 'test' };
    const started = Date.now();
    let ran = false;
    await withDirLock(lockDir, options, async () => {
      ran = true;
    });

    assert.equal(ran, true);
    assert.ok(Date.now() - started >= options.staleMs - 50, 'the lock is only taken once it is stale');
  });

  it("waits for another waiter clearing a dead taker's guard, and clears a claim left by one that died", async () => {
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    const owner = JSON.stringify({ pid: dead.pid, host: os.hostname(), at: '', token: 'crashed' });
    const lockDir = path.join(dir, 'claimed.lock');
    const guard = `${lockDir}.takeover`;
    const old = new Date(Date.now() - 60_000);
    await fs.mkdir(lockDir);
    await fs.writeFile(path.join(lockDir, 'owner'), owner);
    await fs.utimes(lockDir, old, old);
    await fs.mkdir(path.join(guard, 'clearing'), { recursive: true });
    await fs.writeFile(path.join(guard, 'owner'), owner);
    const options = { staleMs: 1_000, waitMs: 300, description: 'test' };

    await assert.rejects(withDirLock(lockDir, options, async () => {}), LockTimeoutError);
    await fs.stat(guard);

    await fs.utimes(path.join(guard, 'clearing'), old, old);
    let ran = false;
    await withDirLock(lockDir, options, async () => {
      ran = true;
    });
    assert.equal(ran, true);
  });

  it('times out on a takeover guard it cannot read, instead of retrying forever', async () => {
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    const lockDir = path.join(dir, 'dangling.lock');
    await fs.mkdir(lockDir);
    await fs.writeFile(path.join(lockDir, 'owner'), JSON.stringify({ pid: dead.pid, host: os.hostname(), at: '', token: 'crashed' }));
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockDir, old, old);
    await fs.symlink(path.join(dir, 'missing'), `${lockDir}.takeover`);

    await assert.rejects(withDirLock(lockDir, { staleMs: 1_000, waitMs: 300, description: 'test' }, async () => {}), LockTimeoutError);
  });

  it('leaves a takeover guard to a live owner however old, and clears one whose owner died', async () => {
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    const owner = (pid: number, token: string) => JSON.stringify({ pid, host: os.hostname(), at: new Date().toISOString(), token });
    const lockDir = path.join(dir, 'guarded.lock');
    const guard = `${lockDir}.takeover`;
    await fs.mkdir(lockDir);
    await fs.writeFile(path.join(lockDir, 'owner'), owner(dead.pid!, 'crashed'));
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockDir, old, old);
    // A taker that is only suspended: alive, its guard long past the age limit.
    await fs.mkdir(guard);
    await fs.writeFile(path.join(guard, 'owner'), owner(process.pid, 'suspended'));
    await fs.utimes(guard, old, old);

    const options = { staleMs: 1_000, waitMs: 300, description: 'test' };
    await assert.rejects(withDirLock(lockDir, options, async () => {}), (error: Error) => {
      assert.ok(error instanceof LockTimeoutError);
      assert.doesNotMatch(error.message, /could not be moved/, 'a busy guard is no stuck takeover');
      return true;
    });
    assert.equal(JSON.parse(await fs.readFile(path.join(guard, 'owner'), 'utf8')).token, 'suspended');

    await fs.writeFile(path.join(guard, 'owner'), owner(dead.pid!, 'crashed-taker'));
    await fs.utimes(guard, old, old);
    let ran = false;
    await withDirLock(lockDir, options, async () => {
      ran = true;
    });
    assert.equal(ran, true);
    await assert.rejects(fs.stat(guard), 'the guard is released');
  });

  it('keeps waiting when another waiter takes over the dead owner\'s lock first', async () => {
    // One waiter takes the dead owner's lock over; the others then see a live owner.
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    const lockDir = path.join(dir, 'contended.lock');
    await fs.mkdir(lockDir);
    await fs.writeFile(
      path.join(lockDir, 'owner'),
      JSON.stringify({ pid: dead.pid, host: os.hostname(), at: new Date().toISOString(), token: 'crashed' }),
    );

    // Each holder keeps the lock longer than waitMs and several poll intervals,
    // but well inside the extended deadline (staleMs plus its margin).
    const options = { staleMs: 600, waitMs: 200, description: 'test' };
    const ran: string[] = [];
    const hold = (name: string) =>
      withDirLock(lockDir, options, async () => {
        ran.push(name);
        await new Promise((resolve) => setTimeout(resolve, 400));
      });

    await Promise.all([hold('a'), hold('b')]);
    assert.deepEqual([...ran].sort(), ['a', 'b']);
  });

  it('gives the waiter that took over a dead owner\'s lock its own waitMs, not just the stale margin', async () => {
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    const lockDir = path.join(dir, 'replacement.lock');
    await fs.mkdir(lockDir);
    await fs.writeFile(
      path.join(lockDir, 'owner'),
      JSON.stringify({ pid: dead.pid, host: os.hostname(), at: new Date().toISOString(), token: 'crashed' }),
    );

    // Stale after 1 s; the margin ends at about 2 s. The winner takes over at
    // about 1 s and holds 1.4 s, inside its own 2 s waitMs but past the margin.
    const options = { staleMs: 1_000, waitMs: 2_000, description: 'test' };
    const ran: string[] = [];
    const hold = (name: string) =>
      withDirLock(lockDir, options, async () => {
        ran.push(name);
        await new Promise((resolve) => setTimeout(resolve, 1_400));
      });

    await Promise.all([hold('a'), hold('b')]);
    assert.deepEqual([...ran].sort(), ['a', 'b']);
  });

  it('reads the lock\'s age and its owner from the same lock when a takeover lands between them', async () => {
    // Another waiter takes the dead owner's lock over right after this waiter read the
    // old directory's mtime.
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    const lockDir = path.join(dir, 'midread.lock');
    await fs.mkdir(lockDir);
    await fs.writeFile(
      path.join(lockDir, 'owner'),
      JSON.stringify({ pid: dead.pid, host: os.hostname(), at: new Date().toISOString(), token: 'crashed' }),
    );
    const deadMtime = (await fs.stat(lockDir)).mtimeMs;
    const replacement = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });

    // Stale at 1.5 s, margin until 2.5 s. The takeover lands at 1.3 s and the
    // replacement holds 1.6 s (until about 2.9 s), inside its own 2 s waitMs.
    let swapped = false;
    let released: Promise<void> | undefined;
    const stat = async (target: string) => {
      const before = await fs.stat(target);
      if (!swapped && Date.now() - deadMtime >= 1_300) {
        swapped = true;
        await fs.rename(lockDir, `${lockDir}.taken`);
        await fs.rm(`${lockDir}.taken`, { recursive: true, force: true });
        await fs.mkdir(lockDir);
        await fs.writeFile(
          path.join(lockDir, 'owner'),
          JSON.stringify({ pid: replacement.pid, host: os.hostname(), at: new Date().toISOString(), token: 'replacement' }),
        );
        released = new Promise((resolve) => setTimeout(resolve, 1_600)).then(() =>
          fs.rm(lockDir, { recursive: true, force: true }),
        );
      }
      return before;
    };

    try {
      let ran = false;
      await withDirLock(lockDir, { staleMs: 1_500, waitMs: 2_000, description: 'test', stat }, async () => {
        ran = true;
      });
      assert.equal(swapped, true, 'the takeover was injected');
      assert.equal(ran, true);
    } finally {
      replacement.kill('SIGKILL');
      await released;
    }
  });

  it('does not let a dead owner\'s lock dated in the future stretch the wait', async () => {
    // The lock directory sits on a filesystem whose clock runs ahead of ours.
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    const lockDir = path.join(dir, 'future.lock');
    await fs.mkdir(lockDir);
    await fs.writeFile(
      path.join(lockDir, 'owner'),
      JSON.stringify({ pid: dead.pid, host: os.hostname(), at: new Date().toISOString(), token: 'crashed' }),
    );
    const future = new Date(Date.now() + 5 * 60_000);
    await fs.utimes(lockDir, future, future);

    const started = Date.now();
    await assert.rejects(
      withDirLock(lockDir, { staleMs: 300, waitMs: 200, description: 'test' }, async () => undefined),
      LockTimeoutError,
    );
    assert.ok(Date.now() - started < 5_000, `waited ${Date.now() - started} ms for a lock dated five minutes ahead`);
    await fs.rm(lockDir, { recursive: true, force: true });
  });

  it('still gives up at waitMs on a lock whose owner is alive', async () => {
    const lockDir = path.join(dir, 'busy.lock');
    await fs.mkdir(lockDir);
    await fs.writeFile(
      path.join(lockDir, 'owner'),
      JSON.stringify({ pid: process.pid, host: os.hostname(), at: new Date().toISOString(), token: 'busy' }),
    );

    const started = Date.now();
    await assert.rejects(
      withDirLock(lockDir, { staleMs: 600, waitMs: 200, description: 'test' }, async () => undefined),
      LockTimeoutError,
    );
    assert.ok(Date.now() - started < 600, 'a live owner is not waited for past waitMs');
    await fs.rm(lockDir, { recursive: true, force: true });
  });

  it('times out instead of spinning when a stale lock cannot be moved out of the way', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    // A dead owner's stale lock in a directory we may not write to: the takeover's
    // rename fails with EACCES every time.
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    const parent = path.join(dir, 'read-only');
    const lockDir = path.join(parent, 'stuck.lock');
    await fs.mkdir(lockDir, { recursive: true });
    await fs.writeFile(
      path.join(lockDir, 'owner'),
      JSON.stringify({ pid: dead.pid, host: os.hostname(), at: new Date().toISOString(), token: 'crashed' }),
    );
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(lockDir, past, past);
    await fs.chmod(parent, 0o555);
    try {
      const started = Date.now();
      await assert.rejects(
        withDirLock(lockDir, { staleMs: 300, waitMs: 400, description: 'test' }, async () => undefined),
        (error: unknown) => error instanceof LockTimeoutError && /could not be moved out of the way \(EACCES\)/.test(error.message),
      );
      assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started} ms to give up on a lock that cannot be taken over`);
    } finally {
      await fs.chmod(parent, 0o755);
    }
  });
});

describe('updatePids under the project lock', () => {
  it('does not lose entries when services are recorded concurrently', async () => {
    // Each write reads pids.json, adds a service and writes it back; unlocked, one drops another.
    const names = Array.from({ length: 10 }, (_unused, index) => `svc-${index}`);

    await Promise.all(
      names.map((name) =>
        updatePids(dir, (pids) => {
          pids.services[name] = {
            pid: 1_000 + Number(name.split('-')[1]),
            command: 'x',
            cwd: dir,
            startedAt: new Date().toISOString(),
          };
        }),
      ),
    );

    const pids = await readPids(dir);
    assert.deepEqual(Object.keys(pids?.services ?? {}).sort(), [...names].sort());
  });

  it('removes the PID file once the last service is dropped', async () => {
    await updatePids(dir, (pids) => {
      pids.services.api = { pid: 1, command: 'x', cwd: dir, startedAt: new Date().toISOString() };
    });
    await updatePids(dir, (pids) => {
      delete pids.services.api;
    });

    assert.equal(await readPids(dir), null);
  });

  it('REFUSES to overwrite a corrupt PID file instead of treating it as empty', async () => {
    // pids.json is the only record of those pids; recovery is an explicit `clean --force`.
    await fs.mkdir(portlerDir(dir), { recursive: true });
    await fs.writeFile(path.join(portlerDir(dir), 'pids.json'), '{"version":1,"services":{ truncated', 'utf8');

    await assert.rejects(
      updatePids(dir, (pids) => {
        pids.services.api = { pid: 1, command: 'x', cwd: dir, startedAt: new Date().toISOString() };
      }),
      CorruptStateFileError,
    );

    const raw = await fs.readFile(path.join(portlerDir(dir), 'pids.json'), 'utf8');
    assert.match(raw, /truncated/);
  });

  it('still writes normally after a valid file is restored', async () => {
    await writePids(dir, { version: 1, project: dir, startedAt: new Date().toISOString(), services: {} });
    await updatePids(dir, (pids) => {
      pids.services.api = { pid: 1, command: 'x', cwd: dir, startedAt: new Date().toISOString() };
    });

    assert.deepEqual(Object.keys((await readPids(dir))?.services ?? {}), ['api']);
  });
});

// The foreground wait of `portler up` is unlocked (it lasts until Ctrl-C); its teardown
// takes the lifecycle lock.
describe('withLifecycleLockForTeardown', () => {
  it('waits for a concurrent lifecycle command before tearing down', async () => {
    const order: string[] = [];
    let teardownDone: Promise<void>;

    await withLifecycleLock(dir, async () => {
      order.push('other-command:start');

      // A foreground `up` catching Ctrl-C while the other command holds the lock.
      teardownDone = withLifecycleLockForTeardown(dir, async () => {
        order.push('teardown');
      });

      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.deepEqual(order, ['other-command:start'], 'teardown must not run inside the other command');
      order.push('other-command:end');
    });

    await teardownDone!;
    assert.deepEqual(order, ['other-command:start', 'other-command:end', 'teardown']);
  });

  it('is not held during the foreground wait itself', async () => {
    let taken = false;
    await withLifecycleLock(dir, async () => {
      taken = true;
    });
    assert.ok(taken);
  });

  it('fails closed when the lifecycle lock cannot be acquired', async () => {
    // Unserialized, an old teardown can stop a newer `up` it read from pids.json.
    const lifecycleLock = path.join(portlerDir(dir), 'lifecycle.lock');
    let torn = false;

    await assert.rejects(
      withLifecycleLockForTeardown(
        dir,
        async () => {
          torn = true;
        },
        () => Promise.reject(new LockTimeoutError('timed out waiting for the lifecycle lock', lifecycleLock)),
      ),
      /lifecycle lock/,
    );

    assert.equal(torn, false, 'teardown must not run outside the lifecycle lock');
  });

  it('does NOT re-run a teardown that timed out on one of its OWN locks', async () => {
    // The teardown's own locks throw LockTimeoutError too; a retry would repeat signals
    // and Docker removals already done.
    const registryLock = path.join(dir, 'registry.lock');
    let runs = 0;

    await assert.rejects(
      withLifecycleLockForTeardown(dir, async () => {
        runs += 1;
        throw new LockTimeoutError('timed out waiting for the global port registry lock', registryLock);
      }),
      /global port registry/,
    );

    assert.equal(runs, 1, 'the teardown must run once, not twice');
  });

  it('does NOT retry a teardown that failed on its own terms', async () => {
    let runs = 0;

    await assert.rejects(
      withLifecycleLockForTeardown(dir, async () => {
        runs += 1;
        throw new Error('docker daemon is not running');
      }),
      /docker daemon is not running/,
    );

    assert.equal(runs, 1);
  });
});

describe('waitForForegroundServices', () => {
  async function exitedChild(): Promise<ChildProcess> {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => child.once('exit', resolve));
    return child;
  }

  it('resolves (non-zero) instead of hanging when teardown fails', async () => {
    const children = new Map([['api', await exitedChild()]]);

    const code = await waitForForegroundServices(children, async () => {
      throw new Error('teardown blew up');
    });

    assert.equal(code, 1);
  });

  it('runs teardown exactly once and keeps the child\'s exit code', async () => {
    const children = new Map([['api', await exitedChild()]]);
    let runs = 0;

    const code = await waitForForegroundServices(children, async () => {
      runs += 1;
    });

    assert.equal(code, 0);
    assert.equal(runs, 1);
  });

  function runningChild(): ChildProcess {
    return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  }

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(check(), 'condition never became true');
  }

  it('stays attached to a service the teardown kept for another run, and resolves when it exits', async (t) => {
    // `restart api` from another terminal ends the wait; the teardown keeps db for the
    // replacement. db's output is piped through this process, so the run waits for it.
    const db = runningChild();
    t.after(() => { db.kill('SIGKILL'); });
    const children = new Map([['api', await exitedChild()], ['db', db]]);
    const calls: Array<boolean | undefined> = [];
    const output: string[] = [];
    t.mock.method(process.stderr, 'write', (text: string) => { output.push(text); return true; });
    const listeners = process.listenerCount('SIGINT');

    const pending = waitForForegroundServices(children, async (options) => {
      calls.push(options?.keepAdopted);
      return calls.length === 1 ? ['db'] : [];
    });
    await until(() => output.some((text) => text.includes('still attached to db')));
    db.kill('SIGTERM');
    const code = await pending;
    t.mock.restoreAll();

    assert.equal(code, 0, "the exit code is still the one that ended the wait");
    assert.deepEqual(
      calls,
      [true, true],
      'once db exits, a second teardown prunes its entry and releases its port; it still keeps what another run depends on',
    );
    assert.ok(output.some((text) => text.includes('portler down db') && text.includes('Ctrl+C')));
    assert.equal(process.listenerCount('SIGINT'), listeners, 'no signal handler is left behind');
  });

  it('a Ctrl-C while attached stops the kept services too', async (t) => {
    const db = runningChild();
    t.after(() => { db.kill('SIGKILL'); });
    const children = new Map([['api', await exitedChild()], ['db', db]]);
    const calls: Array<boolean | undefined> = [];
    const output: string[] = [];
    t.mock.method(process.stderr, 'write', (text: string) => { output.push(text); return true; });
    const listeners = process.listenerCount('SIGINT');

    const pending = waitForForegroundServices(children, async (options) => {
      calls.push(options?.keepAdopted);
      if (options?.keepAdopted === false) {
        db.kill('SIGTERM');
        return [];
      }
      return ['db'];
    });
    await until(() => output.some((text) => text.includes('still attached to db')));
    process.emit('SIGINT');
    const code = await pending;
    t.mock.restoreAll();

    assert.equal(code, 130);
    assert.deepEqual(calls, [true, false], 'the second teardown no longer keeps adopted services');
    assert.ok(output.some((text) => text.includes('received SIGINT, stopping db')));
    assert.equal(process.listenerCount('SIGINT'), listeners, 'no signal handler is left behind');
  });

  it('prunes each kept service as it exits and stays attached to the rest', async (t) => {
    // The teardown kept db and the proxy; db dies while the proxy runs on.
    const db = runningChild();
    const proxy = runningChild();
    t.after(() => { db.kill('SIGKILL'); proxy.kill('SIGKILL'); });
    const children = new Map([['api', await exitedChild()], ['db', db], ['proxy', proxy]]);
    const calls: Array<boolean | undefined> = [];
    const output: string[] = [];
    t.mock.method(process.stderr, 'write', (text: string) => { output.push(text); return true; });
    const listeners = process.listenerCount('SIGINT');
    let resolved = false;

    const pending = waitForForegroundServices(children, async (options) => {
      calls.push(options?.keepAdopted);
      return calls.length === 1 ? ['db', 'proxy'] : calls.length === 2 ? ['proxy'] : [];
    }).then((code) => { resolved = true; return code; });
    await until(() => output.some((text) => text.includes('still attached to db, proxy')));
    db.kill('SIGTERM');
    await until(() => output.some((text) => text.includes('still attached to proxy:')));
    assert.deepEqual(calls, [true, true], "db's exit alone runs the teardown again");
    assert.equal(resolved, false, 'the run stays attached to the proxy');
    proxy.kill('SIGTERM');
    const code = await pending;
    t.mock.restoreAll();

    assert.equal(code, 0);
    assert.deepEqual(calls, [true, true, true], 'one more teardown once the proxy exits as well');
    assert.equal(process.listenerCount('SIGINT'), listeners, 'no signal handler is left behind');
  });

  it('runs the teardown again for a kept service that exits while a pass is running', async (t) => {
    const db = runningChild();
    const proxy = runningChild();
    t.after(() => { db.kill('SIGKILL'); proxy.kill('SIGKILL'); });
    const children = new Map([['api', await exitedChild()], ['db', db], ['proxy', proxy]]);
    const calls: Array<boolean | undefined> = [];
    const output: string[] = [];
    t.mock.method(process.stderr, 'write', (text: string) => { output.push(text); return true; });

    const pending = waitForForegroundServices(children, async (options) => {
      calls.push(options?.keepAdopted);
      if (calls.length === 1) return ['db', 'proxy'];
      if (calls.length === 2) {
        // This pass saw the proxy alive; it exits before the pass returns.
        await new Promise((resolve) => { proxy.once('exit', resolve); proxy.kill('SIGTERM'); });
        return ['proxy'];
      }
      return [];
    });
    await until(() => output.some((text) => text.includes('still attached to db, proxy')));
    db.kill('SIGTERM');
    const code = await pending;
    t.mock.restoreAll();

    assert.equal(code, 0);
    assert.deepEqual(calls, [true, true, true], 'a third pass prunes the proxy the second one still saw running');
  });

  it('runs the teardown again once the services it kept something for are gone', async (t) => {
    // The restarted api that db was kept for is another run's: not a child, so no exit event.
    const db = runningChild();
    t.after(() => { db.kill('SIGKILL'); });
    const children = new Map([['api', await exitedChild()], ['db', db]]);
    const calls: Array<boolean | undefined> = [];
    const output: string[] = [];
    t.mock.method(process.stderr, 'write', (text: string) => { output.push(text); return true; });
    const listeners = process.listenerCount('SIGINT');
    let replacementAlive = true;
    let asked = 0;

    const pending = waitForForegroundServices(
      children,
      async (options) => {
        calls.push(options?.keepAdopted);
        if (calls.length === 1) return ['db'];
        db.kill('SIGTERM');
        return [];
      },
      { dependentsAlive: async () => { asked += 1; return replacementAlive; }, recheckMs: 10 },
    );
    await until(() => output.some((text) => text.includes('still attached to db')));
    await until(() => asked >= 3);
    assert.deepEqual(calls, [true], 'no new pass while the replacement lives');
    replacementAlive = false;
    const code = await pending;
    t.mock.restoreAll();

    assert.equal(code, 0);
    assert.deepEqual(calls, [true, true], 'its death runs the teardown again, which no longer keeps db');
    assert.equal(process.listenerCount('SIGINT'), listeners, 'no signal handler is left behind');
  });
});
