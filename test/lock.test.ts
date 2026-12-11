import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, type TestContext } from 'node:test';
import { readPids, updatePids } from '../src/process/pids.ts';
import { waitForForegroundServices } from '../src/process/supervise.ts';
import { portlerDir } from '../src/state/index.ts';
import { withLifecycleLock, withLifecycleLockForTeardown, withProjectLock } from '../src/state/lock.ts';
import { CorruptStateFileError } from '../src/util/json-file.ts';
import { startIdentitySync } from '../src/process/identity.ts';
import { isTakeoverAllowed, LockTimeoutError, withDirLock } from '../src/util/lock.ts';

const OPTIONS = { staleMs: 30_000, waitMs: 5_000, description: 'test' };

let dir: string;

// Its own global folder: these tests write pids.json, and with it the copy in the global folder.
const savedGlobal = process.env.PORTLER_GLOBAL_DIR;
let globalDir: string;
before(async () => {
  globalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-global-'));
  process.env.PORTLER_GLOBAL_DIR = globalDir;
});
after(async () => {
  if (savedGlobal === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = savedGlobal;
  await fs.rm(globalDir, { recursive: true, force: true });
});

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-lock-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('isTakeoverAllowed', () => {
  it('takes over only a stale lock on this host whose owner is provably dead or never recorded', () => {
    const host = os.hostname();
    const rows: Array<[string, Parameters<typeof isTakeoverAllowed>[0], number, boolean]> = [
      ['not yet stale', { pid: process.pid, host, at: '' }, 1_000, false],
      // A slow holder is still a holder; age alone would let two writers in.
      ['stale-looking, owner alive', { pid: process.pid, host, at: '' }, 60_000, false],
      ['stale-looking, owner alive and started then', { pid: process.pid, host, at: '', started: startIdentitySync(process.pid) ?? undefined }, 60_000, false],
      // After a crash and a restart its pid went to another program, which started at another time.
      ['stale, pid taken by another program', { pid: process.pid, host, at: '', started: 'another start' }, 60_000, startIdentitySync(process.pid) !== null],
      // pid 2^22 is above the default pid_max and cannot be running.
      ['stale, owner dead', { pid: 4_194_303, host, at: '' }, 60_000, true],
      // The holder crashed between mkdir and writing the owner file.
      ['stale, owner file unreadable', null, 60_000, true],
      // On a shared checkout (NFS, a devcontainer with its own hostname) that owner may be
      // mid-write, and its pid cannot be probed from here.
      ['stale, other host', { pid: 1, host: 'other-host', at: '' }, 60_000, false],
      ['very stale, other host', { pid: 1, host: 'other-host', at: '' }, 999_999_999, false],
    ];
    for (const [name, owner, ageMs, allowed] of rows) {
      assert.equal(isTakeoverAllowed(owner, ageMs, 30_000, host), allowed, name);
    }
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

});

describe('the lifecycle lock and the project lock do not deadlock', () => {
  it('nests project-lock work inside the lifecycle lock', async () => {
    // Lock order: lifecycle outer, project inner, never the reverse. Otherwise (or as
    // one lock) this hangs.
    await withLifecycleLock(dir, async () => {
      await updatePids(dir, (pids) => {
        pids.services.api = { pid: 4_194_303, command: 'x', cwd: dir, startedAt: new Date().toISOString() };
      });
      await withProjectLock(dir, async () => undefined);
    });

    const pids = await readPids(dir);
    assert.deepEqual(Object.keys(pids?.services ?? {}), ['api']);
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

  it('never takes a free lock with an aborted signal, and stops waiting for a held one as soon as its signal is aborted', async () => {
    const lockDir = path.join(dir, 'test.lock');
    const aborted = new AbortController();
    aborted.abort();
    let enteredFree = false;
    await assert.rejects(withDirLock(lockDir, { ...OPTIONS, signal: aborted.signal }, async () => { enteredFree = true; }), { name: 'AbortError' });
    assert.equal(enteredFree, false, 'an already aborted signal never enters');
    assert.equal(await fs.access(lockDir).then(() => true, () => false), false, 'and leaves no lock behind');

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

  it('releases the lock when the critical section throws or returns', async () => {
    const lockDir = path.join(dir, 'test.lock');
    const held = () => fs.access(lockDir).then(() => true, () => false);

    await assert.rejects(
      withDirLock(lockDir, OPTIONS, async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(await held(), false, 'released after a throw');

    await withDirLock(lockDir, OPTIONS, async () => undefined);
    assert.equal(await held(), false, 'released after a return');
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

  it('waits past waitMs for a live holder that keeps working, says what it waits for, and names it on a timeout', async () => {
    const lockDir = path.join(dir, 'copy.lock');
    const options = { staleMs: 30_000, waitMs: 300, heartbeatMs: 50, description: 'test' };
    const writes: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((chunk: string) => (writes.push(String(chunk)), true)) as typeof process.stderr.write;
    try {
      let release!: () => void;
      const holder = withDirLock(lockDir, { ...options, purpose: 'copying the data of /repo for /repo-wt' }, () => new Promise<void>((resolve) => (release = resolve)));
      await new Promise((resolve) => setTimeout(resolve, 50));
      setTimeout(() => release(), 1_500);
      const order: string[] = [];
      await withDirLock(lockDir, options, async () => void order.push('waiter'));
      await holder;
      assert.deepEqual(order, ['waiter']);
      assert.ok(!writes.some((line) => line.includes('waiting for pid')), 'its own holder (another service of one up) is no news');

      // A holder that stops touching the lock (hung) is waited for only waitMs more, and the timeout names its work.
      await fs.mkdir(lockDir);
      await fs.writeFile(path.join(lockDir, 'owner'), JSON.stringify({ pid: process.pid, host: os.hostname(), at: 'then', token: 't', purpose: 'starting db of /repo-wt' }));
      await assert.rejects(withDirLock(lockDir, options, async () => undefined), /held by pid \d+ on this host \(since then, starting db of \/repo-wt\)/);
    } finally {
      process.stderr.write = write;
    }
  });

  it('follows a live holder no longer than followMaxMs, and takes no future mtime for a heartbeat', { timeout: 10_000 }, async () => {
    // A loaded CI runner can delay the in-process heartbeat timer by a few hundred ms: 3 × 200 ms covers that.
    // waitMs gives the first heartbeat time to land: a lock written within the same ms can look dated in the future.
    const options = { staleMs: 30_000, waitMs: 700, heartbeatMs: 200, description: 'test' };
    const write = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const held = path.join(dir, 'held.lock');
      let release!: () => void;
      let entered!: () => void;
      const holding = new Promise<void>((resolve) => (entered = resolve));
      const holder = withDirLock(held, options, () => new Promise<void>((resolve) => { release = resolve; entered(); }));
      await holding;
      let started = Date.now();
      await assert.rejects(withDirLock(held, { ...options, followMaxMs: 2_000 }, async () => undefined), /which is still at work\. Run the command again once it is done/);
      assert.ok(Date.now() - started < 4_500, 'a holder still at work is followed up to followMaxMs');
      release();
      await holder;

      const future = path.join(dir, 'future.lock');
      await fs.mkdir(future);
      await fs.writeFile(path.join(future, 'owner'), JSON.stringify({ pid: process.pid, host: os.hostname(), at: 'then', token: 'f' }));
      const later = new Date(Date.now() + 3_600_000);
      await fs.utimes(future, later, later);
      started = Date.now();
      await assert.rejects(withDirLock(future, options, async () => undefined), LockTimeoutError);
      assert.ok(Date.now() - started < 2_500, 'an mtime that never changes is no heartbeat');
    } finally {
      process.stderr.write = write;
    }
  });

  it('says whom it waits for, and takes over the lock of a holder that worked long and then died', { timeout: 10_000 }, async () => {
    const lockDir = path.join(dir, 'crash.lock');
    const script = path.join(dir, 'holder.ts');
    const lockModule = new URL('../src/util/lock.ts', import.meta.url).href;
    await fs.writeFile(script, `import { withDirLock } from ${JSON.stringify(lockModule)};\n` +
      `await withDirLock(${JSON.stringify(lockDir)}, { staleMs: 500, waitMs: 200, heartbeatMs: 50, description: 'test', purpose: 'copying /a for /b' }, async () => {\n` +
      `  process.stdout.write('held\\n');\n  await new Promise(() => setInterval(() => {}, 1000));\n});\n`);
    const holder = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise<void>((resolve) => holder.stdout!.once('data', () => resolve()));
      const write = process.stderr.write;
      const writes: string[] = [];
      process.stderr.write = ((chunk: string) => (writes.push(String(chunk)), true)) as typeof process.stderr.write;
      setTimeout(() => holder.kill('SIGKILL'), 1_500);
      try {
        const started = Date.now();
        await withDirLock(lockDir, { staleMs: 500, waitMs: 200, heartbeatMs: 50, description: 'test' }, async () => undefined);
        assert.ok(Date.now() - started < 4_000);
        assert.ok(writes.some((line) => line.includes(`waiting for pid ${holder.pid}, copying /a for /b (Ctrl-C stops waiting)`)), writes.join(''));
      } finally {
        process.stderr.write = write;
      }
    } finally {
      holder.kill('SIGKILL');
    }
  });

  it('tells a waiter to run again when the holder removes the folder the lock is in', async () => {
    const stateDir = path.join(dir, 'state');
    const lockDir = path.join(stateDir, 'lifecycle.lock');
    let release!: () => void;
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => (entered = resolve));
    const holder = withDirLock(lockDir, OPTIONS, () => new Promise<void>((resolve) => { release = resolve; entered(); }));
    await holding;
    let looked!: () => void;
    const waiting = new Promise<void>((resolve) => (looked = resolve));
    // The waiter has made the folder and found the lock held once it reads the lock's age.
    const stat = async (target: string) => (looked(), fs.stat(target));
    const waiter = assert.rejects(withDirLock(lockDir, { ...OPTIONS, stat }, async () => undefined), /state was removed while this command waited for the test lock\. Run the command again\./);
    await waiting;
    await fs.rm(stateDir, { recursive: true, force: true });
    release();
    await holder;
    await waiter;
  });

  it('touches only the lock it took, not a replacement at the same path', async () => {
    const lockDir = path.join(dir, 'moved.lock');
    const write = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      let release!: () => void;
      let entered!: () => void;
      const inside = new Promise<void>((resolve) => (entered = resolve));
      const holder = withDirLock(lockDir, { staleMs: 30_000, waitMs: 200, heartbeatMs: 20, description: 'test' }, () => new Promise<void>((resolve) => {
        release = resolve;
        entered();
      }));
      await inside;
      await fs.rename(lockDir, `${lockDir}.old`);
      await fs.mkdir(lockDir);
      await fs.writeFile(path.join(lockDir, 'owner'), JSON.stringify({ pid: process.pid, host: os.hostname(), at: 'then', token: 'other' }));
      const old = new Date(Date.now() - 60_000);
      await fs.utimes(lockDir, old, old);
      // As the file system stores it: it can round the milliseconds.
      const baseline = (await fs.stat(lockDir)).mtimeMs;
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal((await fs.stat(lockDir)).mtimeMs, baseline);
      release();
      await holder;
    } finally {
      process.stderr.write = write;
    }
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

  it('REFUSES to overwrite a corrupt PID file instead of treating it as empty', async () => {
    // pids.json is the only record of those pids; recovery is an explicit `clean --force`.
    await fs.mkdir(portlerDir(dir), { recursive: true });
    await fs.writeFile(path.join(portlerDir(dir), 'pids.json'), '{"version":1,"services":{ truncated', 'utf8');

    await assert.rejects(
      updatePids(dir, (pids) => {
        pids.services.api = { pid: 4_194_303, command: 'x', cwd: dir, startedAt: new Date().toISOString() };
      }),
      CorruptStateFileError,
    );

    const raw = await fs.readFile(path.join(portlerDir(dir), 'pids.json'), 'utf8');
    assert.match(raw, /truncated/);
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

  it('does NOT re-run a teardown that timed out on one of its OWN locks or failed on its own terms', async () => {
    // The teardown's own locks throw LockTimeoutError too; a retry would repeat signals
    // and Docker removals already done.
    const failures = [
      new LockTimeoutError('timed out waiting for the global port registry lock', path.join(dir, 'registry.lock')),
      new Error('docker daemon is not running'),
    ];
    for (const failure of failures) {
      let runs = 0;
      await assert.rejects(
        withLifecycleLockForTeardown(dir, async () => {
          runs += 1;
          throw failure;
        }),
        (error) => error === failure,
      );
      assert.equal(runs, 1, `${failure.message}: the teardown must run once, not twice`);
    }
  });
});

describe('waitForForegroundServices', () => {
  async function exitedChild(): Promise<ChildProcess> {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise((resolve) => child.once('exit', resolve));
    return child;
  }

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(check(), 'condition never became true');
  }

  /** api has exited; each of `kept` runs until killed. Records teardown calls and stderr. */
  async function attachedRun(t: TestContext, kept: string[]) {
    const running = Object.fromEntries(kept.map((name) => [name, spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })]));
    t.after(() => { for (const child of Object.values(running)) child.kill('SIGKILL'); });
    const children = new Map<string, ChildProcess>([['api', await exitedChild()], ...Object.entries(running)]);
    const calls: Array<boolean | undefined> = [];
    const output: string[] = [];
    t.mock.method(process.stderr, 'write', (text: string) => { output.push(text); return true; });
    const listeners = process.listenerCount('SIGINT');
    return {
      running,
      children,
      calls,
      output,
      attachedTo: (names: string) => until(() => output.some((text) => text.includes(`still attached to ${names}`))),
      assertNoHandlerLeft: () => assert.equal(process.listenerCount('SIGINT'), listeners, 'no signal handler is left behind'),
    };
  }

  it('runs teardown exactly once, keeps the child\'s exit code, and resolves 1 instead of hanging when teardown fails', async () => {
    let runs = 0;
    const code = await waitForForegroundServices(new Map([['api', await exitedChild()]]), async () => {
      runs += 1;
    });
    assert.equal(code, 0, 'exit code of a clean run');
    assert.equal(runs, 1);

    const failed = await waitForForegroundServices(new Map([['api', await exitedChild()]]), async () => {
      throw new Error('teardown blew up');
    });
    assert.equal(failed, 1, 'exit code when teardown fails');
  });

  it('a Ctrl-C while attached stops the kept services too', async (t) => {
    const run = await attachedRun(t, ['db']);

    const pending = waitForForegroundServices(run.children, async (options) => {
      run.calls.push(options?.keepAdopted);
      if (options?.keepAdopted === false) {
        run.running.db!.kill('SIGTERM');
        return [];
      }
      return ['db'];
    });
    await run.attachedTo('db');
    process.emit('SIGINT');
    const code = await pending;
    t.mock.restoreAll();

    assert.equal(code, 130);
    assert.deepEqual(run.calls, [true, false], 'the second teardown no longer keeps adopted services');
    assert.ok(run.output.some((text) => text.includes('received SIGINT, stopping db')));
    run.assertNoHandlerLeft();
  });

  it('a closed terminal (SIGHUP) while attached stops the kept services, with exit 129', async (t) => {
    const run = await attachedRun(t, ['db']);

    const pending = waitForForegroundServices(run.children, async (options) => {
      if (options?.keepAdopted === false) {
        run.running.db!.kill('SIGTERM');
        return [];
      }
      return ['db'];
    });
    await run.attachedTo('db');
    process.emit('SIGHUP');
    const code = await pending;
    t.mock.restoreAll();

    assert.equal(code, 129);
    assert.equal(process.listenerCount('SIGHUP'), 0, 'no SIGHUP handler left');
    run.assertNoHandlerLeft();
  });

  it('prunes each kept service as it exits, stays attached to the rest, and resolves when the last exits', async (t) => {
    // `restart api` from another terminal ends the wait; the teardown keeps db and the proxy
    // for the replacement. db dies while the proxy runs on.
    const run = await attachedRun(t, ['db', 'proxy']);
    let resolved = false;

    const pending = waitForForegroundServices(run.children, async (options) => {
      run.calls.push(options?.keepAdopted);
      return run.calls.length === 1 ? ['db', 'proxy'] : run.calls.length === 2 ? ['proxy'] : [];
    }).then((code) => { resolved = true; return code; });
    await run.attachedTo('db, proxy');
    assert.ok(run.output.some((text) => text.includes('portler down db proxy') && text.includes('Ctrl+C')), 'the notice says how to stop them');
    run.running.db!.kill('SIGTERM');
    await run.attachedTo('proxy:');
    assert.deepEqual(run.calls, [true, true], "db's exit alone runs the teardown again");
    assert.equal(resolved, false, 'the run stays attached to the proxy');
    run.running.proxy!.kill('SIGTERM');
    const code = await pending;
    t.mock.restoreAll();

    assert.equal(code, 0, 'the exit code is still the one that ended the wait');
    assert.deepEqual(run.calls, [true, true, true], 'one more teardown once the proxy exits as well; each still keeps what another run depends on');
    run.assertNoHandlerLeft();
  });

  it('runs the teardown again for a kept service that exits while a pass is running', async (t) => {
    const run = await attachedRun(t, ['db', 'proxy']);
    const proxy = run.running.proxy!;

    const pending = waitForForegroundServices(run.children, async (options) => {
      run.calls.push(options?.keepAdopted);
      if (run.calls.length === 1) return ['db', 'proxy'];
      if (run.calls.length === 2) {
        // This pass saw the proxy alive; it exits before the pass returns.
        await new Promise((resolve) => { proxy.once('exit', resolve); proxy.kill('SIGTERM'); });
        return ['proxy'];
      }
      return [];
    });
    await run.attachedTo('db, proxy');
    run.running.db!.kill('SIGTERM');
    const code = await pending;
    t.mock.restoreAll();

    assert.equal(code, 0);
    assert.deepEqual(run.calls, [true, true, true], 'a third pass prunes the proxy the second one still saw running');
  });

  it('runs the teardown again once the services it kept something for are gone', async (t) => {
    // The restarted api that db was kept for is another run's: not a child, so no exit event.
    const run = await attachedRun(t, ['db']);
    let replacementAlive = true;
    let asked = 0;

    const pending = waitForForegroundServices(
      run.children,
      async (options) => {
        run.calls.push(options?.keepAdopted);
        if (run.calls.length === 1) return ['db'];
        run.running.db!.kill('SIGTERM');
        return [];
      },
      { dependentsAlive: async () => { asked += 1; return replacementAlive; }, recheckMs: 10 },
    );
    await run.attachedTo('db');
    await until(() => asked >= 3);
    assert.deepEqual(run.calls, [true], 'no new pass while the replacement lives');
    replacementAlive = false;
    const code = await pending;
    t.mock.restoreAll();

    assert.equal(code, 0);
    assert.deepEqual(run.calls, [true, true], 'its death runs the teardown again, which no longer keeps db');
    run.assertNoHandlerLeft();
  });
});

describe('a lock held by a live pid on this host', () => {
  it('says how to remove it when the wait times out, since after a restart the pid may be another program', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-lockhint-'));
    try {
      const lockDir = path.join(dir, 'held.lock');
      await fs.mkdir(lockDir);
      await fs.writeFile(path.join(lockDir, 'owner'), JSON.stringify({ pid: process.pid, host: os.hostname(), at: '2026-01-01T00:00:00.000Z', token: 'other' }));
      await assert.rejects(
        withDirLock(lockDir, { staleMs: 1, waitMs: 200, description: 'test' }, async () => {}),
        (error: Error) => error instanceof LockTimeoutError && error.message.includes(`remove ${lockDir} by hand`),
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
