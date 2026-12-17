/** Cross-process lock on `mkdir`, which is atomic. Age alone never justifies a takeover (a slow live holder would then
 * share it): it needs a stale lock AND an owner provably dead on this host, so another host's lock (NFS, a container)
 * is never taken over. Release removes the lock only while its per-acquisition token matches, so a stalled holder
 * that was taken over cannot delete the new holder's lock. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startIdentitySync } from '../process/start-time.ts';
import { sleep } from './sleep.ts';

const OWNER_FILE = 'owner';
const POLL_MS = 100;
// A short wait (another command's quick state update) says nothing.
const ANNOUNCE_AFTER_MS = 2_000;
// Slack past a dead owner's stale time, for the lock's mtime and Date.now()
// coming from different clocks.
const DEAD_OWNER_MARGIN_MS = 1_000;

// Not imported from process/pids.ts, which would make the cycle util/lock -> process/pids -> state/lock -> util/lock.
// EPERM means the pid exists under another user, so it is alive.
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** An acquisition timeout, not an error from `fn`. Foreground teardown fails closed when it cannot get the lifecycle lock. */
export class LockTimeoutError extends Error {
  readonly lockDir: string;

  constructor(message: string, lockDir: string) {
    super(message);
    this.name = 'LockTimeoutError';
    this.lockDir = lockDir;
  }
}

export interface LockOptions {
  /** A lock older than this whose owner is provably dead may be taken over. */
  staleMs: number;
  /** Throw LockTimeoutError after waiting this long. */
  waitMs: number;
  /** Used in the timeout message, e.g. "global port registry". */
  description: string;
  /** Rejects with the signal's reason; checked before every attempt, so an aborted wait never takes the lock. */
  signal?: AbortSignal;
  /** Tests only. Defaults to fs.stat. */
  stat?: (target: string) => Promise<LockDirStat>;
  /** What the holder does, for the messages of those waiting, e.g. "copying the volumes of /repo for /repo-wt". */
  purpose?: string;
  /** The holder touches the lock this often; a waiter then waits as long as a holder on this host is alive and
   * touches it, not only waitMs (work that can take long, such as copying a database), up to followMaxMs. */
  heartbeatMs?: number;
  /** With heartbeatMs: the longest a waiter waits for live holders in all (a holder stuck at work still touches it). */
  followMaxMs?: number;
  /** Never create the lock's folder: a missing one is an error. */
  existingParent?: boolean;
  /** Without heartbeatMs: say after a short wait which live process holds the lock (a wait that can be long). */
  announce?: boolean;
}

export interface LockDirStat {
  dev: number;
  ino: number;
  mtimeMs: number;
}

export interface LockOwner {
  pid: number;
  host: string;
  at: string;
  /** Unique per acquisition: proves the lock is still the one we took. */
  token?: string;
  /** The holder's start time (startIdentitySync): a live pid that started otherwise is another program. */
  started?: string;
  purpose?: string;
}

function randomToken(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function parseOwner(text: string): LockOwner | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const owner = parsed as Partial<LockOwner>;
    if (typeof owner.pid !== 'number' || typeof owner.host !== 'string') return null;
    return {
      pid: owner.pid,
      host: owner.host,
      at: typeof owner.at === 'string' ? owner.at : '',
      token: typeof owner.token === 'string' ? owner.token : undefined,
      ...(typeof owner.started === 'string' ? { started: owner.started } : {}),
      ...(typeof owner.purpose === 'string' ? { purpose: owner.purpose } : {}),
    };
  } catch {
    return null;
  }
}

async function readOwner(lockDir: string): Promise<LockOwner | null> {
  try {
    // Only a plain file in a real folder: reading a FIFO put there would never return.
    const ownerPath = path.join(lockDir, OWNER_FILE);
    if (!(await fs.lstat(lockDir)).isDirectory() || !(await fs.lstat(ownerPath)).isFile()) return null;
    return parseOwner(await fs.readFile(ownerPath, 'utf8'));
  } catch {
    return null;
  }
}

/** Needs a stale lock AND an owner provably dead on this host. Another host's lock is never taken over (its holder may
 * be mid-write; the user removes it by hand). A missing or unreadable owner file (crash after mkdir) goes on age alone. */
export function isTakeoverAllowed(owner: LockOwner | null, ageMs: number, staleMs: number, thisHost: string): boolean {
  if (ageMs <= staleMs) return false;
  if (owner === null) return true;
  if (owner.host !== thisHost) return false;

  return !ownerAlive(owner);
}

/** The owner of `lockDir` when it is a process on this host proven to be the one that took the lock, else null. */
export async function liveLockHolder(lockDir: string): Promise<LockOwner | null> {
  const owner = await readOwner(lockDir);
  if (owner === null || owner.host !== os.hostname() || owner.started === undefined || !isProcessAlive(owner.pid)) return null;
  return startIdentitySync(owner.pid) === owner.started ? owner : null;
}

function ownerProvablyDead(owner: LockOwner | null, thisHost: string): boolean {
  return owner !== null && owner.host === thisHost && !ownerAlive(owner);
}

// After a crash and a restart, the pid can belong to another program: then the holder is dead too. On macOS that check
// runs `ps`, so once per owner a second, not on every poll.
const START_CHECK_MS = 1_000;
const startMatches = new Map<string, { matches: boolean; at: number }>();
function ownerAlive(owner: LockOwner): boolean {
  if (!isProcessAlive(owner.pid)) return false;
  if (owner.started === undefined) return true;
  const key = `${owner.pid} ${owner.started}`;
  const cached = startMatches.get(key);
  if (cached !== undefined && Date.now() - cached.at < START_CHECK_MS) return cached.matches;
  const started = startIdentitySync(owner.pid);
  const matches = started === null || started === owner.started;
  startMatches.set(key, { matches, at: Date.now() });
  return matches;
}

let ownStart: string | null | undefined;
function ownStarted(): { started?: string } {
  if (ownStart === undefined) ownStart = startIdentitySync(process.pid);
  return ownStart === null ? {} : { started: ownStart };
}

function sameOwner(a: LockOwner, b: LockOwner): boolean {
  return a.pid === b.pid && a.host === b.host && a.at === b.at && a.token === b.token;
}

/** A guard without a provably dead owner is only cleared after this: the work it guards takes milliseconds. */
const TAKEOVER_GUARD_STALE_MS = 10_000;

// Two waiters can judge the same abandoned guard; the one that clears it late would delete the fresh guard the other
// took since. A claim made inside the guard lets one waiter per guard directory through, and it clears only the
// directory, with the owner, it judged.
async function clearAbandonedGuard(guard: string, seen: { dev: number; ino: number; owner: LockOwner | null }): Promise<boolean> {
  const claim = path.join(guard, 'clearing');
  try {
    await fs.mkdir(claim);
  } catch (error) {
    // A waiter that died while clearing leaves its claim; after the guard limit the claim goes.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    const age = await fs.stat(claim).then((stat) => Date.now() - stat.mtimeMs, () => 0);
    if (age > TAKEOVER_GUARD_STALE_MS) await fs.rm(claim, { recursive: true, force: true });
    return false;
  }
  const now = await fs.stat(guard).catch(() => null);
  const owner = await readOwner(guard);
  const same = owner === null || seen.owner === null ? owner === seen.owner : sameOwner(owner, seen.owner);
  if (now === null || now.dev !== seen.dev || now.ino !== seen.ino || !same) {
    await fs.rmdir(claim).catch(() => {});
    return false;
  }
  await fs.rm(guard, { recursive: true, force: true });
  return true;
}

// Two waiters can judge the same lock stale; without the guard the second one's rename could move the lock the first
// just took. Under the guard, `stillStale` re-reads the lock, so a replacement is never moved. The guard names its
// owner like the lock does: a taker that is only slow (a suspended laptop) keeps it, one that died loses it.
// Returns null to retry now, else the error that kept the lock (wait, then time out).
async function takeOverStaleLock(lockDir: string, stillStale: () => Promise<boolean>): Promise<NodeJS.ErrnoException | null> {
  const guard = `${lockDir}.takeover`;
  const token = randomToken();
  try {
    await fs.mkdir(guard);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return error as NodeJS.ErrnoException;
    // Busy, not failed: the caller sleeps and keeps its deadline.
    const busy = Object.assign(new Error('another process is taking it over'), { code: 'EBUSY' });
    // Unreadable (gone since our mkdir, or a dangling link) counts as busy: one poll later, or the deadline.
    const seen = await readLockSnapshot(guard, (target) => fs.stat(target)).catch(() => 'changed' as const);
    const host = os.hostname();
    if (
      seen === 'changed' ||
      !(ownerProvablyDead(seen.owner, host) || isTakeoverAllowed(seen.owner, Date.now() - seen.mtimeMs, TAKEOVER_GUARD_STALE_MS, host))
    ) {
      return busy;
    }
    return (await clearAbandonedGuard(guard, seen)) ? null : busy;
  }

  try {
    const owner: LockOwner = { pid: process.pid, host: os.hostname(), at: new Date().toISOString(), token, ...ownStarted() };
    await fs.writeFile(path.join(guard, OWNER_FILE), JSON.stringify(owner), 'utf8');
    if (!(await stillStale())) return null;
    // Another waiter can have cleared our guard as a dead taker's in the moment we took it.
    if ((await readOwner(guard))?.token !== token) return null;
    const abandoned = `${lockDir}.stale.${process.pid}.${randomToken()}`;
    try {
      await fs.rename(lockDir, abandoned);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      return error as NodeJS.ErrnoException;
    }
    await fs.rm(abandoned, { recursive: true, force: true });
    return null;
  } finally {
    if ((await readOwner(guard))?.token === token) await fs.rm(guard, { recursive: true, force: true });
  }
}

// A changed token means another process took the lock over and is in the critical section; deleting it
// would let a third one in. Owner files without a token (older Portler) are released on a pid and host match.
async function releaseIfOurs(lockDir: string, token: string, description: string): Promise<void> {
  const owner = await readOwner(lockDir);

  if (owner === null) {
    if (await pathMissing(lockDir)) return;
    // Present but unreadable: acquire writes our owner file before returning, so it is not ours.
    return;
  }

  const ours = owner.token !== undefined ? owner.token === token : owner.pid === process.pid && owner.host === os.hostname();
  if (!ours) {
    process.stderr.write(
      `[portler] warning: the ${description} lock was taken over by another process while this one held it; ` +
        'leaving it in place. This run may have raced with another portler command.\n',
    );
    return;
  }

  await fs.rm(lockDir, { recursive: true, force: true });
}

async function pathMissing(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return false;
  } catch {
    return true;
  }
}

// A takeover between the reads would pair the old mtime with the new owner, so the directory is
// stat'ed again after the owner file and any change returns 'changed'.
async function readLockSnapshot(
  lockDir: string,
  stat: (target: string) => Promise<LockDirStat>,
): Promise<{ dev: number; ino: number; mtimeMs: number; owner: LockOwner | null } | 'changed'> {
  const before = await stat(lockDir);
  const owner = await readOwner(lockDir);
  const after = await stat(lockDir);
  if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) return 'changed';
  return { dev: after.dev, ino: after.ino, mtimeMs: after.mtimeMs, owner };
}

function timeoutError(
  lockDir: string,
  options: LockOptions,
  owner: LockOwner | null,
  thisHost: string,
  takeoverError: NodeJS.ErrnoException | null = null,
  stillWorking = false,
): LockTimeoutError {
  const doing = owner?.purpose ? `, ${owner.purpose}` : '';
  const held =
    owner === null
      ? ''
      : stillWorking
        ? ` It is held by pid ${owner.pid} on this host (since ${owner.at || 'unknown'}${doing}), which is still at work. Run the ` +
          'command again once it is done.'
      : owner.host === thisHost && owner.started !== undefined && isProcessAlive(owner.pid) && startIdentitySync(owner.pid) === owner.started
        ? ` It is held by pid ${owner.pid} on this host (since ${owner.at || 'unknown'}${doing}), which is still running. Wait ` +
          `for it to finish, or stop it (Ctrl-C where it runs, or "kill ${owner.pid}"), then run this command again.`
      : owner.host === thisHost
        ? ` It is held by pid ${owner.pid} on this host (since ${owner.at || 'unknown'}${doing}). If that is not a Portler ` +
          `command (after a restart the pid can belong to another program), remove ${lockDir} by hand.`
        : ` It is held by pid ${owner.pid} on host "${owner.host}" (since ${owner.at || 'unknown'}${doing}), which this host ` +
          'cannot probe for liveness, so it is never taken over automatically. If that process is definitely gone, ' +
          `remove ${lockDir} by hand.`;

  const stuck =
    takeoverError === null
      ? ''
      : ` The lock is stale, but it could not be moved out of the way (${takeoverError.code ?? takeoverError.message}); ` +
        `check the permissions of ${path.dirname(lockDir)}, or remove ${lockDir} by hand.`;

  return new LockTimeoutError(`timed out waiting for the ${options.description} lock: ${lockDir}.${held}${stuck}`, lockDir);
}

async function acquire(lockDir: string, options: LockOptions): Promise<{ release: () => Promise<void>; token: string }> {
  if (!options.existingParent) await fs.mkdir(path.dirname(lockDir), { recursive: true, mode: 0o700 });
  const startedAt = Date.now();
  const host = os.hostname();
  const token = randomToken();
  const stat = options.stat ?? ((target: string) => fs.stat(target));
  let lastOwner: LockOwner | null = null;
  // Only ever moves later. A dead owner's extension survives another waiter
  // taking the lock over, and that replacement gets one waitMs window of its own.
  let deadline = startedAt + options.waitMs;
  let deadOwner: LockOwner | null = null;
  let replacementWindowGiven = false;
  // The latest the current owner can have taken the lock, whatever the mtime says.
  let seenOwner: LockOwner | null = null;
  let seenAt = startedAt;
  let takeoverError: NodeJS.ErrnoException | null = null;
  let announced: LockOwner | null = null;
  // When this waiter last saw the lock's mtime change, by its own clock: a mtime in the future is no heartbeat.
  let beat: { mtimeMs: number; seenAt: number } | null = null;

  for (;;) {
    options.signal?.throwIfAborted();
    // A folder the caller checked may be swapped for a link while it waits: then nothing in it is a lock of ours.
    if (options.existingParent && (await fs.lstat(path.dirname(lockDir)).catch(() => null))?.isSymbolicLink()) {
      throw new Error(`${path.dirname(lockDir)} is a symbolic link, not Portler's; its lock was not taken. Remove the link and run the command again.`);
    }
    // Only this poll's takeover error: the lock it was about may have changed owner since.
    takeoverError = null;
    try {
      await fs.mkdir(lockDir);
    } catch (error) {
      // ENOENT: the lock's folder went away while we waited (`portler clean` removes `.portler/` under the lifecycle lock).
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`${path.dirname(lockDir)} was removed while this command waited for the ${options.description} lock. Run the command again.`);
      }
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // A link is never a lock: a dangling one fails mkdir and stat alike, which would retry at once forever.
      if ((await fs.lstat(lockDir).catch(() => undefined))?.isSymbolicLink()) {
        throw new Error(`${lockDir} is a symbolic link, not a Portler lock. Remove the link and run the command again.`);
      }

      try {
        const snapshot = await readLockSnapshot(lockDir, stat);
        if (snapshot === 'changed') {
          if (Date.now() > deadline) throw timeoutError(lockDir, options, lastOwner, host, takeoverError);
          continue;
        }
        lastOwner = snapshot.owner;
        const now = Date.now();
        if (lastOwner !== null && (seenOwner === null || !sameOwner(lastOwner, seenOwner))) {
          seenOwner = lastOwner;
          seenAt = now;
          beat = null;
        }
        if (beat === null || beat.mtimeMs !== snapshot.mtimeMs) {
          const young: boolean = beat !== null || (snapshot.mtimeMs <= now && now - snapshot.mtimeMs < 3 * (options.heartbeatMs ?? 0));
          beat = { mtimeMs: snapshot.mtimeMs, seenAt: young ? now : -Infinity };
        }
        // The lock's clock may run ahead of ours: cap the mtime at when we first saw this owner, or last saw it touch
        // the lock (fixed between changes, so a future mtime cannot push the deadline out or slide it on every poll).
        const mtime = Math.min(snapshot.mtimeMs, lastOwner === null ? now : Math.max(seenAt, beat.seenAt));

        if (isTakeoverAllowed(lastOwner, now - snapshot.mtimeMs, options.staleMs, host)) {
          const failed = await takeOverStaleLock(lockDir, async () => {
            const again = await readLockSnapshot(lockDir, stat).catch(() => 'changed' as const);
            if (options.existingParent && (await fs.lstat(path.dirname(lockDir)).catch(() => null))?.isSymbolicLink()) return false;
            return (
              again !== 'changed' && again.dev === snapshot.dev && again.ino === snapshot.ino && again.mtimeMs === snapshot.mtimeMs &&
              isTakeoverAllowed(again.owner, Date.now() - again.mtimeMs, options.staleMs, host)
            );
          });
          // A takeover that keeps failing falls through to the sleep and the
          // deadline, so it ends in a timeout, not a busy loop.
          if (failed === null) continue;
          // EBUSY: another waiter is taking it over, which is no reason to touch the lock by hand.
          if (failed.code !== 'EBUSY') takeoverError = failed;
        }

        // A live holder on this host that keeps touching the lock is still at work: wait for it, and say for what.
        if (
          options.heartbeatMs !== undefined && lastOwner !== null && lastOwner.host === host && ownerAlive(lastOwner) &&
          now - beat.seenAt < 3 * options.heartbeatMs
        ) {
          deadline = Math.max(deadline, Math.min(now + options.waitMs, startedAt + (options.followMaxMs ?? Infinity)));
          // This process's own holder (two services of one `up`) is no news to the user.
          if (lastOwner.pid !== process.pid && now - startedAt >= 1_000 && (announced === null || !sameOwner(announced, lastOwner))) {
            announced = lastOwner;
            process.stderr.write(`[portler] waiting for pid ${lastOwner.pid}${lastOwner.purpose ? `, ${lastOwner.purpose}` : ` (${options.description})`} (Ctrl-C stops waiting)\n`);
          }
        }

        // Without a heartbeat the wait has a deadline: say soon what it waits for.
        if (
          options.announce === true && options.heartbeatMs === undefined && lastOwner !== null && lastOwner.pid !== process.pid && lastOwner.host === host &&
          now - startedAt >= ANNOUNCE_AFTER_MS && (announced === null || !sameOwner(announced, lastOwner)) && ownerAlive(lastOwner)
        ) {
          announced = lastOwner;
          process.stderr.write(
            `[portler] waiting for pid ${lastOwner.pid}${lastOwner.purpose ? `, ${lastOwner.purpose}` : ` (${options.description})`}, ` +
              `for up to ${Math.ceil(options.waitMs / 1000)} s (Ctrl-C stops waiting)\n`,
          );
        }

        // A dead owner's lock becomes takeable once staleMs old, so wait for
        // that instead of failing every command started soon after a crash.
        if (ownerProvablyDead(lastOwner, host)) {
          deadline = Math.max(deadline, mtime + options.staleMs + DEAD_OWNER_MARGIN_MS);
          // Only while it is still too young to take over; after that a failing takeover has its own message.
          if (mtime + options.staleMs > Date.now() && (deadOwner === null || !sameOwner(deadOwner, lastOwner!))) {
            const seconds = Math.max(1, Math.ceil((mtime + options.staleMs + DEAD_OWNER_MARGIN_MS - Date.now()) / 1000));
            process.stderr.write(`[portler] waiting for the ${options.description} lock: pid ${lastOwner!.pid} exited without releasing it; it is taken over in about ${seconds} s\n`);
          }
          deadOwner = lastOwner;
        } else if (deadOwner !== null && !replacementWindowGiven && lastOwner !== null && !sameOwner(lastOwner, deadOwner)) {
          // Another waiter took the dead owner's lock: give it one waitMs from its acquisition.
          deadline = Math.max(deadline, mtime + options.waitMs);
          replacementWindowGiven = true;
        }
      } catch (statError) {
        // ENOENT: released since our mkdir, retry now. Other errors sleep, so they cannot busy-spin.
        if ((statError as NodeJS.ErrnoException).code === 'ENOENT') continue;
      }

      if (Date.now() > deadline) {
        const working = options.heartbeatMs !== undefined && beat !== null && Date.now() - beat.seenAt < 3 * options.heartbeatMs &&
          lastOwner?.host === host && ownerAlive(lastOwner);
        throw timeoutError(lockDir, options, lastOwner, host, takeoverError, working);
      }

      await sleep(POLL_MS);
      continue;
    }

    const owner: LockOwner = { pid: process.pid, host, at: new Date().toISOString(), token, ...ownStarted(), ...(options.purpose ? { purpose: options.purpose } : {}) };
    try {
      await fs.writeFile(path.join(lockDir, OWNER_FILE), JSON.stringify(owner), 'utf8');
    } catch (error) {
      // No release callback exists yet; a leftover directory would block every
      // later command until the stale timeout.
      await fs.rm(lockDir, { recursive: true, force: true });
      throw error;
    }

    return { release: () => releaseIfOurs(lockDir, token, options.description), token };
  }
}

export async function withDirLock<T>(lockDir: string, options: LockOptions, fn: () => Promise<T>): Promise<T> {
  const { release, token } = await acquire(lockDir, options);
  // Only while the lock is still the one taken: a path can name a replacement by then.
  const touch = async () => {
    if ((await readOwner(lockDir))?.token !== token) return;
    const now = new Date();
    await fs.utimes(lockDir, now, now);
  };
  const heartbeat = options.heartbeatMs === undefined ? undefined : setInterval(() => void touch().catch(() => {}), options.heartbeatMs);
  heartbeat?.unref();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    await release();
  }
}
