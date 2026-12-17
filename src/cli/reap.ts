// The watcher of a foreground `up`: the hidden `portler __reap <project>`. Services run in their own sessions, so a
// foreground `up` killed without a chance to tear down (SIGKILL, the OOM killer) would leave them running. The watcher
// runs in its own session too and reads what `up` started over a pipe; if the pipe closes without `done`, `up` died, and
// the watcher runs the same teardown under the lifecycle lock.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import type { Readable, Writable } from 'node:stream';
import { isPidServiceInfo } from '../process/pids.ts';
import { selfCommand } from '../process/self.ts';
import { assertUsablePortlerDir, portlerDir } from '../state/index.ts';
import { isObject } from '../util/guards.ts';
import type { PidServiceInfo } from '../types/index.ts';

/** After the pipe closes, the most a teardown may take: a lock wait (up to 120 s) and a stop with its grace periods. */
export const REAP_LIMIT_MS = 5 * 60_000;
const WRITE_WAIT_MS = 1_000;

/** What a foreground `up` tells its watcher. */
export interface RunWatcher {
  /** The services this run selected and reserved ports for. */
  plan(selected: readonly string[], reserve: readonly string[]): void;
  /** An entry this run is about to record in pids.json; resolves once it reached the pipe (bounded). */
  record(serviceName: string, info: PidServiceInfo): Promise<void>;
  /** This run is done with its own teardown (or never got to start): the watcher exits without acting. */
  done(): Promise<void>;
}

/** What the watcher heard before the pipe closed. */
export interface WatchedRun {
  done: boolean;
  selected: string[];
  reserve: string[];
  started: Map<string, PidServiceInfo>;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** Reads the messages until the pipe closes. A line it cannot read is skipped: it only ever leaves something running. */
export async function readWatchedRun(input: Readable): Promise<WatchedRun> {
  const run: WatchedRun = { done: false, selected: [], reserve: [], started: new Map() };
  let buffered = '';
  const take = (line: string): void => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(message)) return;
    if (message.done === true) run.done = true;
    if (isObject(message.plan) && isStringArray(message.plan.selected) && isStringArray(message.plan.reserve)) {
      run.selected = message.plan.selected;
      run.reserve = message.plan.reserve;
    }
    const record = message.record;
    if (isObject(record) && typeof record.name === 'string' && isPidServiceInfo(record.info)) run.started.set(record.name, record.info);
  };
  input.setEncoding('utf8');
  for await (const chunk of input) {
    buffered += chunk as string;
    for (let newline = buffered.indexOf('\n'); newline >= 0; newline = buffered.indexOf('\n')) {
      take(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
    }
  }
  return run;
}

/** Whether the project's `.portler` is gone (the folder deleted or moved): then there is no record to prove anything by. */
export async function portlerDirGone(projectDir: string): Promise<boolean> {
  try {
    return !(await fs.stat(portlerDir(projectDir))).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return true;
    throw error;
  }
}

/**
 * The watcher's side. Exits without acting on `done`, when nothing was recorded, or when `.portler` is gone; otherwise
 * tears the run down as `up` would have. An entry is stopped only while its pid and start token still match.
 */
export async function runReaper(projectDir: string | undefined, input: Readable = process.stdin): Promise<void> {
  if (!projectDir) process.exit(2);
  const run = await readWatchedRun(input);
  if (run.done || run.started.size === 0) return;
  // The pipe closed: whatever happens next, this process ends.
  setTimeout(() => process.exit(1), REAP_LIMIT_MS).unref();
  const { sameEntry, teardownRun } = await import('./commands/up.ts');
  const { readPids } = await import('../process/pids.ts');
  const { withLifecycleLock } = await import('../state/lock.ts');
  if (await portlerDirGone(projectDir)) return;
  // As every command checks before it touches `.portler`: a link there (made while `up` ran) would have the lock and the
  // teardown write through it. Then nothing is stopped.
  try {
    await assertUsablePortlerDir(projectDir, { stopOnly: true });
  } catch {
    return;
  }
  const ours = [...run.started.keys()];
  // `existing`: a folder deleted meanwhile (`kill -9` and `rm -rf` in a row) is not created again; nothing is stopped.
  await withLifecycleLock(projectDir, async () => {
    // A `.portler` made again holds none of this run's entries: then this run has nothing there to stop or release.
    const listed = await readPids(projectDir).catch(() => null);
    if (![...run.started].some(([serviceName, info]) => sameEntry(listed?.services[serviceName], info))) return;
    await teardownRun(
      {
        projectDir,
        selected: run.selected,
        reserve: run.reserve,
        started: run.started,
        // Another run's entry without a record of its dependencies may depend on any of ours: keep them all.
        unrecordedDependencies: async () => ours,
      },
      true,
    );
  }, { existing: true }).catch(async (error: unknown) => {
    if (!(await portlerDirGone(projectDir))) throw error;
  });
}

/**
 * Starts the watcher of a foreground `up` for `projectDir`. Never fails `up`: without a watcher, a killed `up` leaves its
 * services running, as before.
 */
export function startWatcher(projectDir: string, spawnWatcher = spawnReaper): RunWatcher {
  let pipe: Writable | undefined;
  try {
    pipe = spawnWatcher(projectDir);
  } catch {
    pipe = undefined;
  }
  // Each message is flushed before `up` goes on, so a SIGKILL right after cannot lose it. A watcher that stopped reading
  // costs at most WRITE_WAIT_MS per message; one that died fails the write at once.
  const send = (message: unknown, end = false): Promise<void> =>
    new Promise<void>((resolve) => {
      const target = pipe;
      if (!target || target.writableEnded || target.destroyed) return resolve();
      const timer = setTimeout(() => {
        // A write left pending would keep this process alive.
        if (end) target.destroy();
        resolve();
      }, WRITE_WAIT_MS);
      const written = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const line = `${JSON.stringify(message)}\n`;
      if (end) target.end(line, written);
      else target.write(line, written);
    });
  return {
    plan: (selected, reserve) => void send({ plan: { selected, reserve } }),
    record: (serviceName, info) => send({ record: { name: serviceName, info } }),
    // Flushed before this process exits, or the watcher would take an exit for a death.
    done: () => send({ done: true }, true),
  };
}

function spawnReaper(projectDir: string): Writable {
  const { file, args } = selfCommand('__reap', [projectDir]);
  // Its own session: a Ctrl-C, a closed terminal or a signal to this process group does not reach it.
  // Not the project folder as its working folder: it would keep that folder busy (a drive to unmount, on Windows a delete).
  const child = spawn(file, args, { cwd: os.tmpdir(), detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  child.on('error', () => {});
  child.unref();
  const pipe = child.stdin!;
  // A watcher that died must not fail `up` with EPIPE, nor keep it running.
  pipe.on('error', () => {});
  (pipe as unknown as { unref?: () => void }).unref?.();
  return pipe;
}
