// A copy of a running database's files is only consistent while it cannot write, so seedCheckoutVolumes pauses
// (docker pause) the Portler containers that use the source. Each pause is recorded first in ~/.portler/paused/,
// so a later Portler command unpauses a container whose copier died before it could.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readProcessStartToken } from '../process/identity.ts';
import { isPidAlive } from '../process/pids.ts';
import { PROJECT_LABEL } from '../process/ownership.ts';
import { globalPortlerDir } from '../ports/locations.ts';
import { runDocker } from './docker.ts';

interface PauseRecord {
  container: string;
  pid: number;
  host: string;
  startToken: string | null;
}

function pausedDir(): string {
  return path.join(globalPortlerDir(), 'paused');
}

function recordPath(container: string): string {
  return path.join(pausedDir(), `${encodeURIComponent(container)}.json`);
}

async function unpause(container: string): Promise<boolean> {
  const result = await runDocker(['unpause', container]).catch(() => undefined);
  if (result?.code === 0) return true;
  // Already running, or gone: nothing is left paused.
  const state = await runDocker(['inspect', '--type', 'container', '--format', '{{.State.Paused}}', container]).catch(() => undefined);
  return state !== undefined && (state.code !== 0 || state.stdout.trim() === 'false');
}

/** Pauses `containers` while `fn` runs and always unpauses them; a record outlives a crash (unpauseLeftovers). */
export async function whilePaused<T>(containers: readonly string[], fn: () => Promise<T>): Promise<T> {
  if (containers.length === 0) return fn();
  await fs.mkdir(pausedDir(), { recursive: true, mode: 0o700 });
  const record = { pid: process.pid, host: os.hostname(), startToken: await readProcessStartToken(process.pid) };
  const paused: string[] = [];
  try {
    for (const container of containers) {
      await fs.writeFile(recordPath(container), JSON.stringify({ container, ...record } satisfies PauseRecord));
      const result = await runDocker(['pause', container]);
      if (result.code !== 0) {
        await fs.rm(recordPath(container), { force: true });
        throw new Error(`could not pause container ${container}: ${result.stderr.trim() || `docker pause exited ${result.code}`}`);
      }
      paused.push(container);
    }
    return await fn();
  } finally {
    const stuck: string[] = [];
    for (const container of paused) {
      if (await unpause(container)) await fs.rm(recordPath(container), { force: true });
      else stuck.push(container);
    }
    if (stuck.length > 0) {
      process.stderr.write(`[portler] warning: could not unpause ${stuck.join(', ')}; the next Portler command tries again, or run: docker unpause ${stuck.join(' ')}\n`);
    }
  }
}

/** Unpauses containers a Portler process paused and did not unpause because it died. Never throws; returns their names. */
export async function unpauseLeftovers(): Promise<string[]> {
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
      if (isPidAlive(record.pid) && (record.startToken === null || (await readProcessStartToken(record.pid)) === record.startToken)) continue;
      const state = await runDocker(['inspect', '--type', 'container', '--format', `{{.State.Paused}} {{index .Config.Labels "${PROJECT_LABEL}"}}`, record.container]);
      // Only a Portler container: the record names it, but the name may belong to another container by now.
      const [pausedNow, project] = state.stdout.trim().split(' ');
      if (state.code === 0 && pausedNow === 'true' && project) {
        if (!(await unpause(record.container))) continue;
        unpaused.push(record.container);
      }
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
