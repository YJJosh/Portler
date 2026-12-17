// A copy of a running database's files is only consistent while it cannot write, so seedCheckoutVolumes pauses
// (docker pause) the Portler containers that use the source. Each pause is recorded first in ~/.portler/paused/,
// so a later Portler command unpauses a container whose copier died before it could.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { identityVerdict, recordedIdentity, startIdentity } from '../process/identity.ts';
import { containerEngine, containerEngineCommand, engineCommandHint, type ContainerEngine } from '../process/engine.ts';
import { isPidAlive } from '../process/pids.ts';
import { globalStatePath } from '../ports/locations.ts';
import type { CommandRunner } from '../util/exec.ts';
import { runDocker as runDockerAttached, type DockerCommandResult } from './docker.ts';

// A Ctrl-C between `docker pause` and the record update must not leave a container paused unrecorded.
const runDocker = (args: string[]) => runDockerAttached(args, { detached: true });

interface PauseRecord {
  container: string;
  /** Docker's container ID: a name can belong to another container by the time a record is recovered. */
  id: string;
  pid: number;
  host: string;
  /** startIdentity of the copier: the same for every reader, whatever its time zone or language. */
  startToken?: string | null;
  startTime?: string;
  /** When the pause was asked for (ms since the epoch). */
  at?: number;
  /** The engine that paused it; records without one are Docker's. Another engine does not know the ID. */
  engine?: ContainerEngine;
}

// A `docker pause` runs on after its copier dies (it is detached), so a record of a container not paused yet is kept
// this long, for the pause to land.
const PAUSE_SETTLE_MS = 60_000;

function pausedDir(): string {
  return globalStatePath('paused');
}

function recordPath(id: string): string {
  return path.join(pausedDir(), `${id}.json`);
}

/** True once the container runs unpaused or is gone; false when Docker cannot say. */
type Docker = (args: string[]) => Promise<DockerCommandResult>;

async function unpause(id: string, docker: Docker = runDocker): Promise<boolean> {
  const result = await docker(['unpause', id]).catch(() => undefined);
  if (result?.code === 0) return true;
  const state = await docker(['inspect', '--type', 'container', '--format', '{{.State.Paused}}', id]).catch(() => undefined);
  if (state === undefined) return false;
  if (state.code === 0) return state.stdout.trim() === 'false';
  return /no such container/i.test(state.stderr);
}

/** Pauses `containers` while `fn` runs and always unpauses them; a record outlives a crash (unpauseLeftovers). One
 * paused already stays paused and is not touched. `signal` stops before the next pause (throwing). */
export async function whilePaused<T>(containers: readonly string[], fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (containers.length === 0) return fn();
  await fs.mkdir(pausedDir(), { recursive: true, mode: 0o700 });
  // startToken null where there is only a start time (macOS): Portler before startTime then never unpauses under it.
  const identity = await startIdentity(process.pid);
  const owner = { pid: process.pid, host: os.hostname(), ...identity, startToken: identity.startToken ?? null };
  const paused: PauseRecord[] = [];
  try {
    for (const container of containers) {
      if (signal?.aborted) throw new Error(`interrupted (${String(signal.reason)}) before the copy`);
      const inspected = await runDocker(['inspect', '--type', 'container', '--format', '{{.Id}} {{.State.Paused}}', container]);
      const [id = '', pausedBefore] = inspected.stdout.trim().split(' ');
      if (inspected.code !== 0 || !/^[0-9a-f]{12,}$/.test(id)) {
        throw new Error(`could not inspect container ${container}: ${inspected.stderr.trim() || `docker inspect exited ${inspected.code}`}`);
      }
      if (pausedBefore === 'true') continue;
      const record: PauseRecord = { container, id, ...owner, at: Date.now(), engine: containerEngine() };
      await fs.writeFile(recordPath(id), JSON.stringify(record));
      const result = await runDocker(['pause', id]);
      // Docker may have paused it anyway; the finally below unpauses it, or drops the record once it is not paused.
      paused.push(record);
      if (result.code !== 0) {
        throw new Error(`could not pause container ${container}: ${result.stderr.trim() || `docker pause exited ${result.code}`}`);
      }
    }
    return await fn();
  } finally {
    const stuck: string[] = [];
    for (const record of paused) {
      if (await unpause(record.id)) await fs.rm(recordPath(record.id), { force: true });
      else stuck.push(record.container);
    }
    if (stuck.length > 0) {
      process.stderr.write(`[portler] warning: could not unpause ${stuck.join(', ')}; the next Portler command tries again, or run: ${engineCommandHint()} unpause ${stuck.join(' ')}\n`);
    }
  }
}

/** The copier still runs: its pid lives and its start time matches, or cannot be read (never unpause under it). */
async function copierAlive(record: PauseRecord): Promise<boolean> {
  if (!isPidAlive(record.pid)) return false;
  // A macOS token from before startTime is in the writer's time zone and language: a mismatch proves nothing.
  if (process.platform === 'darwin' && record.startTime === undefined) return true;
  const identity = recordedIdentity({ startToken: record.startToken ?? undefined, startTime: record.startTime });
  if (identity.token === undefined) return true;
  return identityVerdict(identity.token, await identity.read(record.pid), true) !== 'reused';
}

/** Unpauses containers a Portler process paused and did not unpause because it died. Never throws; returns their names.
 * A record stays until Docker confirms the container runs unpaused or is gone. */
export async function unpauseLeftovers(run?: CommandRunner): Promise<string[]> {
  // `run`: a runner with a deadline (`down --all`), so a stuck engine cannot hold the command up.
  const docker: Docker = run ? (args) => run(containerEngineCommand(), args) : runDocker;
  let names: string[];
  try {
    names = await fs.readdir(pausedDir());
  } catch {
    return [];
  }
  const unpaused: string[] = [];
  for (const name of names.filter((entry) => entry.endsWith('.json'))) {
    try {
      const file = path.join(pausedDir(), name);
      const record = JSON.parse(await fs.readFile(file, 'utf8')) as PauseRecord;
      // Another host's record (a shared home folder) cannot be checked from here.
      if (record.host !== os.hostname()) continue;
      if ((record.engine ?? 'docker') !== containerEngine()) continue;
      if (await copierAlive(record)) continue;
      const state = await docker(['inspect', '--type', 'container', '--format', '{{.State.Paused}}', record.id]);
      const pausedNow = state.code === 0 && state.stdout.trim() === 'true';
      if (pausedNow && !(await unpause(record.id, docker))) continue;
      if (!pausedNow && state.code === 0 && Date.now() - (record.at ?? 0) < PAUSE_SETTLE_MS) continue;
      if (state.code !== 0 && !/no such container/i.test(state.stderr)) continue;
      if (pausedNow) unpaused.push(record.container);
      await fs.rm(file, { force: true });
    } catch {
      // Best effort: the next command tries again.
    }
  }
  if (unpaused.length > 0) {
    process.stderr.write(`[portler] unpaused ${unpaused.join(', ')}, which an interrupted volume copy left paused\n`);
  }
  return unpaused;
}
