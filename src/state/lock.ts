import path from 'node:path';
import { liveLockHolder, type LockOwner, withDirLock } from '../util/lock.ts';
import { projectStatePath, preparePortlerDir } from './index.ts';

// These bound how long a crashed holder blocks the next run; a live holder is never taken
// over, whatever its age (see util/lock.ts).
const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 10_000;

// Held across a whole start/stop decision (a Docker build, a rollout wait), so it waits far
// longer. Still only stolen from a provably dead owner.
const LIFECYCLE_STALE_MS = 30_000;
const LIFECYCLE_WAIT_MS = 120_000;

function projectLockDir(projectDir: string): string {
  return projectStatePath(projectDir, 'project.lock');
}

function lifecycleLockDir(projectDir: string): string {
  return projectStatePath(projectDir, 'lifecycle.lock');
}

/**
 * Serializes read-modify-write of `.portler/` files, or two `up` runs drop one's pids.json entry
 * and orphan its process. The inner lock: per file update, never around taking the lifecycle lock.
 */
export async function withProjectLock<T>(
  projectDir: string,
  fn: () => Promise<T>,
  options: { /** Never create `.portler`: a missing one is an error. */ existing?: boolean; waitMs?: number } = {},
): Promise<T> {
  if (!options.existing) await preparePortlerDir(projectDir);
  return withDirLock(
    projectLockDir(projectDir),
    { staleMs: LOCK_STALE_MS, waitMs: options.waitMs ?? LOCK_WAIT_MS, description: 'project state', existingParent: options.existing },
    fn,
  );
}

/**
 * Serializes `up`/`down`/`restart`, or `up` and `down` act on one read and leave a service running
 * without an entry. The outer lock: only at the top of a command, the project lock always inside.
 * `up`'s foreground wait is unlocked; its teardown re-takes it (withLifecycleLockForTeardown).
 */
export async function withLifecycleLock<T>(
  projectDir: string,
  fn: () => Promise<T>,
  options: {
    signal?: AbortSignal;
    /** Never create `.portler`: a missing one is an error. */
    existing?: boolean;
    /** How long to wait for a live holder; a dead one's lock is still taken over once stale. */
    waitMs?: number;
    /** What the holder does, named to a command that waits for it or times out (a long copy, say). */
    purpose?: string;
  } = {},
): Promise<T> {
  if (!options.existing) await preparePortlerDir(projectDir);
  return withDirLock(
    lifecycleLockDir(projectDir),
    {
      staleMs: LIFECYCLE_STALE_MS,
      waitMs: options.waitMs ?? LIFECYCLE_WAIT_MS,
      description: 'project lifecycle (up/down/restart)',
      signal: options.signal,
      existingParent: options.existing,
      announce: true,
      ...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
    },
    // Again inside: a `clean` this command waited for removed `.gitignore`, which keeps runtime.env out of git.
    async () => {
      if (!options.existing) await preparePortlerDir(projectDir);
      return fn();
    },
  );
}

/** Lock purposes of the commands that start services: `ps` says "not running yet" while one holds the lock. */
export const UP_PURPOSE = 'portler up is starting services';
export const RESTART_PURPOSE = 'portler restart is restarting services';
export const UP_K8S_PURPOSE = 'portler up k8s is starting services';
export const STARTING_PURPOSES: readonly string[] = [UP_PURPOSE, RESTART_PURPOSE, UP_K8S_PURPOSE];

/** The process on this host proven to hold the project's lifecycle lock (an `up` still starting services), if any. */
export function lifecycleLockHolder(projectDir: string): Promise<LockOwner | null> {
  return liveLockHolder(lifecycleLockDir(projectDir));
}

/**
 * A foreground run's teardown acts like `down`, so it takes the lifecycle lock and fails closed
 * (unlocked, it could stop a newer `up`'s services); the old run stays for a later `portler down`.
 */
export function withLifecycleLockForTeardown<T>(
  projectDir: string,
  fn: () => Promise<T>,
  acquire: <R>(dir: string, run: () => Promise<R>) => Promise<R> = withLifecycleLock,
): Promise<T> {
  return acquire(projectDir, fn);
}
