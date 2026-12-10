import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isObject, isOptionalPort, isOptionalString, isPort, isString } from '../util/guards.ts';
import { readValidatedJsonFile, writeJsonFile } from '../util/json-file.ts';
import { registryPath } from './locations.ts';
import { identityVerdict, recordedIdentity } from '../process/identity.ts';
import { isPidAlive, pidsPath, processGroupAlive, readPids } from '../process/pids.ts';
import { isPortFree } from './probe.ts';
import { isPortTransport } from './transport.ts';
import type { RegistryEntry, RegistryFile } from '../types/index.ts';

const REGISTRY_FREE_STALE_MS = 5 * 60_000;

function isRegistryEntry(value: unknown): value is RegistryEntry {
  return (
    isObject(value) &&
    isString(value.project) &&
    isString(value.service) &&
    isPort(value.port) &&
    isOptionalPort(value.desiredPort) &&
    isOptionalString(value.host) &&
    (value.transport === undefined || isPortTransport(value.transport)) &&
    isString(value.assignedAt) &&
    (value.reservedBy === undefined || (isObject(value.reservedBy) && Number.isInteger(value.reservedBy.pid) && isString(value.reservedBy.host)))
  );
}

/** Stamped on a new reservation: it stays while this process runs, however long its builds and setup take. */
export function reservationOwner(): { pid: number; host: string } {
  return { pid: process.pid, host: os.hostname() };
}

// EPERM: the pid exists under another user. A reused pid only keeps a free port reserved longer, never more.
export function reserverRunning(entry: RegistryEntry): boolean {
  const owner = entry.reservedBy;
  if (owner === undefined || owner.host !== os.hostname() || owner.pid <= 0) return false;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isRegistryFile(value: unknown): value is RegistryFile {
  if (!isObject(value) || value.version !== 1 || !isObject(value.ports)) return false;

  return Object.entries(value.ports).every(([portText, entry]) => {
    if (!/^\d+$/.test(portText)) return false;
    const port = Number.parseInt(portText, 10);
    return isPort(port) && isRegistryEntry(entry) && entry.port === port;
  });
}

export async function readRegistry(): Promise<RegistryFile> {
  const registry = await readValidatedJsonFile(
    registryPath(),
    'global Portler port registry',
    isRegistryFile,
    'portler clean --global --force',
  );
  return registry ?? { version: 1, ports: {} };
}

export async function writeRegistry(registry: RegistryFile): Promise<void> {
  await writeJsonFile(registryPath(), registry);
}

function parseAssignedAt(value: string | undefined): number {
  if (!value) return 0;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : 0;
}

// A service started with `up -d` outlives the `up` that reserved its port, and its listener can be down for a moment (a
// dev server restarting, a port-forward backing off): its project's pids.json still lists it.
async function serviceRunning(entry: RegistryEntry): Promise<boolean> {
  // Another project's state, never checked by this command: a link there is not its state.
  const file = pidsPath(entry.project);
  for (const target of [path.dirname(file), file]) {
    let stat;
    try {
      stat = await fs.lstat(target);
    } catch (error) {
      // Gone: nothing runs from there. Unreadable: not known to be stopped.
      return !['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
    }
    if (stat.isSymbolicLink()) return false;
  }
  let pids;
  try {
    pids = await readPids(entry.project);
  } catch {
    return true; // Unreadable or damaged: not known to be stopped.
  }
  const info = pids?.services[entry.service];
  if (info === undefined) return false;
  if (isPidAlive(info.pid)) {
    const identity = recordedIdentity(info);
    return identityVerdict(identity.token, await identity.read(info.pid), true) !== 'reused';
  }
  // A group outlives its leader while a dev server restarts its listener.
  return processGroupAlive(info.pid);
}

/** Mutates `registry`: drops malformed entries, and ones whose port is free, too old for an `up` to still be binding it,
 * whose reserving process has exited, and whose service no longer runs. */
export async function pruneRegistry(registry: RegistryFile): Promise<void> {
  const now = Date.now();

  for (const [portText, entry] of Object.entries(registry.ports)) {
    const port = Number.parseInt(portText, 10);
    if (!Number.isInteger(port)) {
      delete registry.ports[portText];
      continue;
    }

    const age = now - parseAssignedAt(entry.assignedAt);
    // Probe the entry's own host: a live service on ::1 or a LAN address looks free on
    // 127.0.0.1. Entries without a host are probed on loopback.
    if (
      age > REGISTRY_FREE_STALE_MS &&
      !reserverRunning(entry) &&
      (await isPortFree(port, entry.host ?? '127.0.0.1', entry.transport)) &&
      !(await serviceRunning(entry))
    ) {
      delete registry.ports[portText];
    }
  }
}
