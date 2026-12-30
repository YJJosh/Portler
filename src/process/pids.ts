import { spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { managedVolumeName, resolveServiceCwd } from '../config/index.ts';
import { globalStatePath } from '../ports/locations.ts';
import { projectStatePath } from '../state/index.ts';
import { withProjectLock } from '../state/lock.ts';
import {
  isObject,
  isOptionalBoolean,
  isOptionalPort,
  isOptionalString,
  isOptionalStringArray,
  isPort,
  isPositiveInteger,
  isString,
} from '../util/guards.ts';
import { CorruptStateFileError, readValidatedJsonFile, writeFileAtomic, writeJsonFile } from '../util/json-file.ts';
import { isShareSettings } from '../share/settings.ts';
import { printable } from '../util/terminal.ts';
import { containerEngine } from './engine.ts';
import { identityVerdict, recordedIdentity, startIdentity } from './identity.ts';
import { ownedContainerLiveness } from './ownership.ts';
import type { PidsFile, PidServiceInfo, PortlerConfig, ServiceAssignment, ServiceConfig } from '../types/index.ts';

export function isPidServiceInfo(value: unknown): value is PidServiceInfo {
  return (
    isObject(value) &&
    // Never 1: kill(-1) reaches every process the user owns.
    isPositiveInteger(value.pid) &&
    value.pid > 1 &&
    isString(value.command) &&
    isString(value.cwd) &&
    isOptionalPort(value.port) &&
    isOptionalString(value.url) &&
    isOptionalString(value.dockerContainer) &&
    isOptionalString(value.dockerNetwork) &&
    isOptionalBoolean(value.prod) &&
    (value.runMode === undefined || value.runMode === 'local' || value.runMode === 'docker' || value.runMode === 'k8s') &&
    isOptionalString(value.image) &&
    isOptionalBoolean(value.setup) &&
    isOptionalString(value.volumeSet) &&
    (value.share === undefined || isShareSettings(value.share)) &&
    isOptionalBoolean(value.shared) &&
    isOptionalString(value.startToken) &&
    isOptionalString(value.startTime) &&
    isOptionalStringArray(value.dependsOn) &&
    (value.usesPorts === undefined || (isObject(value.usesPorts) && Object.values(value.usesPorts).every(isPort))) &&
    (value.startingBy === undefined || (Number.isInteger(value.startingBy) && (value.startingBy as number) > 0)) &&
    isString(value.startedAt)
  );
}

export function isPidsFile(value: unknown): value is PidsFile {
  return (
    isObject(value) &&
    value.version === 1 &&
    isString(value.project) &&
    isString(value.startedAt) &&
    isObject(value.services) &&
    Object.values(value.services).every(isPidServiceInfo)
  );
}

export function pidsPath(projectDir: string): string {
  return projectStatePath(projectDir, 'pids.json');
}

// Children can outlive the leader in its group, and a container its wrapper: either may still run.
function mayStillRun(pids: PidsFile): boolean {
  return Object.values(pids.services).some((info) => isPidAlive(info.pid) || processGroupAlive(info.pid) || info.dockerContainer !== undefined);
}

const notedCopies = new Set<string>();

/**
 * A pids.json written for another folder: null for a copy of a folder that still exists (`cp -r`, a backup restore),
 * whose entries that folder tracks itself, so this one starts fresh and never signals them; a note says so once per
 * command while any of them may run. Throws for a moved folder, whose entries may still run with no other folder
 * that tracks them, also when its old path was made again.
 */
function foreignEntries(pids: PidsFile, projectDir: string): null {
  const listed = `the services it lists (${describeRecorded(pids)})`;
  const running = mayStillRun(pids);
  // Checked once: the original could go between two checks. A link left at the old path (`mv a b && ln -s b a`)
  // leads back to this folder, which is no copy.
  const originalExists = existsSync(pids.project);
  const sameFolder = originalExists && sameRealPath(pids.project, projectDir);
  // The original's pids.json still lists these entries: a copy made while it ran. Only a copy in runs/ lists them (the
  // current one, or one an up there kept from an earlier run): this folder was moved and that path made again. Neither:
  // the original stopped them since (down removes both), and they are no one's.
  // Only the original's own state counts: a `.portler` or pids.json there that links back here is this folder's file.
  const originalTracks = originalExists && ownStateOf(pids.project, projectDir) && listsAny(readPidsFileSync(pidsPath(pids.project)), pids);
  const movedRun = originalExists && !originalTracks && runCopiesOf(pids.project).some((copy) => listsAny(copy, pids));
  if (originalExists && !sameFolder && (!movedRun || !running)) {
    if (originalTracks && running && !notedCopies.has(projectDir)) {
      notedCopies.add(projectDir);
      process.stderr.write(
        printable(
          `[portler] note: ${pidsPath(projectDir)} was copied from ${pids.project}; ${listed} belong to that folder, ` +
            `so ${projectDir} ignores them. Manage them there.`,
        ) + '\n',
      );
    }
    return null;
  }
  // A pid may have been reused since: never a kill to copy blindly.
  const stopYourself =
    'Check that they still run (each service is a process group led by its pid: "ps -eo pid,pgid,args"; a container ' +
    'shows in "docker ps"), stop them yourself, then "portler clean --force" here resets this state';
  throw new CorruptStateFileError(
    pidsPath(projectDir),
    'Portler PID file',
    !running
      ? `it was written for ${pids.project}${originalExists ? ', which is now a link to this folder' : ', which no longer exists'}, ` +
          `so this folder was moved; none of ${listed} runs any more, so ` +
          '"portler clean --force" resets this state'
      : sameFolder
        ? `it was written for ${pids.project}, which is now a link to this folder, so this folder was moved: ${listed} ` +
            `may still run. ${stopYourself}`
        : originalExists
          ? `it was written for ${pids.project}, which no longer records them, so this folder was moved and that path ` +
              `made again: ${listed} may still run, and that folder no longer tracks them. ${stopYourself}`
          : `it was written for ${pids.project}, which no longer exists, so this folder was moved: ${listed} may still ` +
              `run. Move the folder back to ${pids.project} and run "portler down" there`,
    '',
  );
}

/** Whether `original`'s pids.json is its own: neither it nor its `.portler` is a link, and it is not `projectDir`'s file. */
function ownStateOf(original: string, projectDir: string): boolean {
  try {
    const file = pidsPath(original);
    if (lstatSync(path.dirname(file)).isSymbolicLink() || lstatSync(file).isSymbolicLink()) return false;
    return !sameRealPath(file, pidsPath(projectDir));
  } catch {
    return false;
  }
}

function readPidsFileSync(file: string): PidsFile | null {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return isPidsFile(value) ? value : null;
  } catch {
    return null;
  }
}

/** The current and earlier copies in runs/ of a project's pids.json. */
function runCopiesOf(projectDir: string): PidsFile[] {
  const dir = path.dirname(runCopyPath(projectDir));
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((name) => path.join(dir, name))
    .filter((file) => runCopyKind(file, projectDir) !== null)
    .map(readPidsFileSync)
    .filter((copy): copy is PidsFile => copy !== null && copy.project === projectDir);
}

/** Whether `record` lists one of `pids`' entries: the same service, pid and start. */
function listsAny(record: PidsFile | null, pids: PidsFile): boolean {
  if (record === null) return false;
  return Object.entries(pids.services).some(([name, info]) => {
    const other = record.services[name];
    return other !== undefined && other.pid === info.pid && other.startedAt === info.startedAt;
  });
}

function sameRealPath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** `name (pid N)` for each recorded service. */
export function describeRecorded(pids: PidsFile): string {
  return Object.entries(pids.services).map(([name, info]) => `${name} (pid ${info.pid})`).join(', ') || 'none';
}

/** The project a pids.json records, read without the checks of readPids: for messages about a moved folder. */
export async function recordedPidsFile(projectDir: string): Promise<PidsFile | null> {
  const value = await fs.readFile(pidsPath(projectDir), 'utf8').then((text) => JSON.parse(text) as unknown).catch(() => null);
  return isPidsFile(value) ? value : null;
}

export async function readPids(projectDir: string): Promise<PidsFile | null> {
  // A copied or moved checkout carries `.portler/pids.json` with matching start tokens, so one written for another
  // folder is never used here: `down` in the copy would kill the original's process groups.
  const pids = await readValidatedJsonFile(pidsPath(projectDir), 'Portler PID file', isPidsFile);
  return pids === null || pids.project === projectDir ? pids : foreignEntries(pids, projectDir);
}

/** Read the PID file, treating a corrupt/mismatched one as absent (recovery paths only). */
export async function readPidsOrNull(projectDir: string): Promise<PidsFile | null> {
  try {
    return await readPids(projectDir);
  } catch (error) {
    if (error instanceof CorruptStateFileError) return null;
    throw error;
  }
}

export async function writePids(projectDir: string, pids: PidsFile, options: { existingDir?: boolean } = {}): Promise<void> {
  await writeJsonFile(pidsPath(projectDir), pids, options);
  await copyRun(projectDir, pids);
}

/**
 * The copy of a project's pids.json in the global folder, by its path: with the folder deleted or moved, it is the only
 * record of what still runs there, and `clean --global` stops those services by it.
 */
export function runCopyPath(projectDir: string): string {
  return globalStatePath('runs', `${createHash('sha256').update(projectDir).digest('hex').slice(0, 32)}.json`);
}

/** 'current': the copy of the project's pids.json; 'earlier': what an earlier run left running (retireOrphanedCopy). */
export function runCopyKind(file: string, projectDir: string): 'current' | 'earlier' | null {
  const current = runCopyPath(projectDir);
  if (file === current) return 'current';
  const stem = current.slice(0, -'.json'.length);
  return file.startsWith(`${stem}.`) && /^\d+$/.test(file.slice(stem.length + 1, -'.json'.length)) && file.endsWith('.json') ? 'earlier' : null;
}

/** As `down` judges an entry: a matching start identity or this service's running container proves it is that run's;
 * a live pid without a usable identity, a group that outlived its leader, or a container that cannot be inspected
 * may be. */
async function entryStanding(projectDir: string, serviceName: string, info: PidServiceInfo): Promise<'proven' | 'maybe' | 'dead'> {
  const exists = isPidAlive(info.pid);
  const identity = recordedIdentity(info);
  const verdict = identityVerdict(identity.token, exists ? await identity.read(info.pid) : null, exists);
  if (verdict === 'match') return 'proven';
  if (info.dockerContainer) {
    const container = await ownedContainerLiveness(info.dockerContainer, projectDir, serviceName);
    if (container.status === 'running') return 'proven';
    if (container.status === 'error') return 'maybe';
  }
  return verdict === 'unverifiable' || (verdict === 'gone' && processGroupAlive(info.pid)) ? 'maybe' : 'dead';
}

/**
 * pids.json is missing, but the copy still records a run of this folder: the folder (or its `.portler`) was deleted
 * and made again while that run's services ran, and they are tracked nowhere else. Called right before the copy is
 * replaced or removed. Each service proven to be that run's is named with how to stop it; everything that may still
 * run moves to a copy of its own, which `clean --global` stops once the folder is gone. Nothing is signalled.
 */
async function retireOrphanedCopy(projectDir: string): Promise<void> {
  // Never fails the write it comes before.
  await retireOrphanedCopyOrThrow(projectDir).catch((error: Error) => {
    process.stderr.write(`[portler] warning: could not check what an earlier run of ${projectDir} left running: ${error.message}\n`);
  });
}

async function retireOrphanedCopyOrThrow(projectDir: string): Promise<void> {
  const file = runCopyPath(projectDir);
  const old = await fs.readFile(file, 'utf8').then((text) => JSON.parse(text) as unknown).catch(() => null);
  if (!isPidsFile(old) || old.project !== projectDir) return;
  const kept: PidsFile['services'] = {};
  const lines: string[] = [];
  for (const [serviceName, info] of Object.entries(old.services)) {
    const standing = await entryStanding(projectDir, serviceName, info);
    if (standing === 'dead') continue;
    kept[serviceName] = info;
    if (standing !== 'proven') continue;
    const engine = containerEngine();
    lines.push(
      info.dockerContainer
        ? `  ${serviceName}: container ${info.dockerContainer} (pid ${info.pid}); stop it yourself with "${engine} rm -f ${info.dockerContainer}" ` +
            `(a run that starts ${serviceName} here replaces that container itself)`
        : `  ${serviceName}: pid ${info.pid}; stop it yourself with "kill -TERM -- -${info.pid}"`,
    );
  }
  if (Object.keys(kept).length === 0) return;
  let keptCopy = true;
  try {
    await writeFileAtomic(`${file.slice(0, -'.json'.length)}.${Date.now()}.json`, `${JSON.stringify({ ...old, services: kept }, null, 2)}\n`, 0o600);
  } catch {
    keptCopy = false;
  }
  if (lines.length === 0) return;
  process.stderr.write(
    `[portler] warning: ${projectDir} has no pids.json any more (the folder or its .portler was deleted and made again), ` +
      `but services of its earlier run still run, and Portler no longer stops them here:\n${lines.join('\n')}\n` +
      (keptCopy
        ? '[portler] if this folder is deleted again, "portler clean --global" stops them.\n'
        : '[portler] they are recorded nowhere else now.\n'),
  );
}

let copyWarned = false;

/** Keeps the copy in step, removing it with the last entry. Never fails the write of pids.json itself. */
async function copyRun(projectDir: string, pids: PidsFile | null): Promise<void> {
  try {
    if (pids && Object.keys(pids.services).length > 0) await writeFileAtomic(runCopyPath(projectDir), `${JSON.stringify(pids, null, 2)}\n`, 0o600);
    else await fs.rm(runCopyPath(projectDir), { force: true });
  } catch (error) {
    if (copyWarned) return;
    copyWarned = true;
    process.stderr.write(
      `[portler] warning: could not update the copy of pids.json in the global folder (${(error as Error).message}); ` +
        `if ${projectDir} is deleted or moved while its services run, "portler clean --global" cannot stop them\n`,
    );
  }
}

/** `clean` removed pids.json with the rest of `.portler/`: the copy goes too, after what still runs of it is kept. */
export async function forgetRunCopy(projectDir: string): Promise<void> {
  await retireOrphanedCopy(projectDir);
  await copyRun(projectDir, null);
}

/** Where stopServices reads and updates the entries it stops. */
export interface PidStore {
  read(): Promise<PidsFile | null>;
  update(mutate: (pids: PidsFile) => void): Promise<void>;
  remove(serviceNames: string[]): Promise<void>;
}

/** The project's own pids.json, under the project lock. */
export function projectPidStore(projectDir: string): PidStore {
  return {
    read: () => readPids(projectDir),
    update: (mutate) => updatePids(projectDir, mutate),
    remove: (serviceNames) => removePidEntries(projectDir, serviceNames),
  };
}

/**
 * The copy of a gone project's pids.json, as `clean --global` read it (`text`). Reads answer from that snapshot, never
 * from the file again, so a new run in a folder that came back (with a new copy) is never what is stopped. Each update
 * is written back only while the file still holds what this store last saw there; otherwise another writer owns it
 * now and it is left alone. A copy removed with its last entry is written again when an entry is put back (a Docker
 * network that could not be removed).
 */
export function runCopyStore(file: string, snapshot: { pids: PidsFile; text: string }): PidStore {
  const current: PidsFile = structuredClone(snapshot.pids);
  let seen: string | null = snapshot.text;
  let ownsFile = true;
  const update = async (mutate: (pids: PidsFile) => void): Promise<void> => {
    mutate(current);
    if (!ownsFile) return;
    const now = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (now !== seen) {
      ownsFile = false;
      return;
    }
    if (Object.keys(current.services).length === 0) {
      await fs.rm(file, { force: true });
      seen = null;
      return;
    }
    const next = `${JSON.stringify(current, null, 2)}\n`;
    await writeFileAtomic(file, next, 0o600);
    seen = next;
  };
  return {
    read: async () => structuredClone(current),
    update,
    remove: (serviceNames) =>
      update((pids) => {
        for (const serviceName of serviceNames) delete pids.services[serviceName];
      }),
  };
}

/**
 * Read-modify-write under the project lock (a lost write orphans a process); removes the file
 * once empty. A corrupt pids.json throws: overwriting it would lose the only record of those pids.
 */
export async function updatePids(projectDir: string, mutate: (pids: PidsFile) => void): Promise<void> {
  await withProjectLock(projectDir, async () => {
    const recorded = await readPids(projectDir);
    if (!recorded) await retireOrphanedCopy(projectDir);
    const pids: PidsFile = recorded ?? {
      version: 1,
      project: projectDir,
      startedAt: new Date().toISOString(),
      services: {},
    };

    mutate(pids);

    if (Object.keys(pids.services).length === 0) {
      await fs.rm(pidsPath(projectDir), { force: true });
      await copyRun(projectDir, null);
      return;
    }

    await writePids(projectDir, pids);
  });
}

/** Drops `startingBy` from the entry `isOurs` accepts, if pids.json still holds it; else writes nothing. A short wait:
 * the mark is shown only, and never holds up a startup or its rollback for long. Never makes `.portler/` again. */
export async function clearStarting(projectDir: string, serviceName: string, isOurs: (entry: PidServiceInfo) => boolean): Promise<void> {
  await withProjectLock(projectDir, async () => {
    const pids = await readPids(projectDir);
    const entry = pids?.services[serviceName];
    if (!pids || !entry || entry.startingBy === undefined || !isOurs(entry)) return;
    delete entry.startingBy;
    await writePids(projectDir, pids, { existingDir: true });
  }, { existing: true, waitMs: 1_000 });
}

export async function removePidEntries(projectDir: string, serviceNames?: string[]): Promise<void> {
  if (!serviceNames) {
    await withProjectLock(projectDir, async () => {
      if (!existsSync(pidsPath(projectDir))) await retireOrphanedCopy(projectDir);
      await fs.rm(pidsPath(projectDir), { force: true });
      await copyRun(projectDir, null);
    });
    return;
  }

  await updatePids(projectDir, (pids) => {
    for (const serviceName of serviceNames) delete pids.services[serviceName];
  });
}

/** EPERM (another user's process) counts as existing: callers use this to judge an entry stale. */
export function isPidRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Like isPidRunning, but a zombie is dead (a PID 1 that does not reap keeps one forever). State
 * from /proc (Linux) or `ps` (macOS); elsewhere, or unreadable, the existence check decides.
 */
export function isPidAlive(pid: number): boolean {
  if (!isPidRunning(pid)) return false;
  if (process.platform === 'linux') {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch {
      // A zombie keeps its /proc entry, so a failed read means gone or unreadable (no /proc,
      // EPERM, hidepid answering ENOENT for another user's process).
      return isPidRunning(pid);
    }
    // `pid (comm) S ...`; comm may contain spaces or parentheses.
    const state = stat.charAt(stat.lastIndexOf(')') + 2);
    return state !== 'Z' && state !== 'X';
  }
  if (process.platform === 'darwin') {
    const result = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
    if (result.error) return true;
    if (result.status !== 0) return false;
    return !result.stdout.trim().startsWith('Z');
  }
  return true;
}

/**
 * kill(-pgid, 0) also succeeds for an all-zombie group, which a non-reaping PID 1 never clears. On
 * Linux it is gone only when /proc scans agree every member thread is a zombie; anything unclear
 * (no /proc, hidepid) and EPERM count as alive. macOS launchd reaps, so the signal check decides.
 */
export function processGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (process.platform !== 'linux') return true;
  return linuxGroupHasLiveMember(pgid);
}

function linuxGroupHasLiveMember(pgid: number): boolean {
  if (!procShowsEveryProcess()) return true;
  return !groupHoldsOnlyZombies(() => scanProcGroup(pgid));
}

/**
 * For a group just sent SIGKILL: the kernel delivers it to every member, forks in progress
 * included, so one scan is enough even on a busy host. A member still dying counts as alive.
 */
export function processGroupAliveAfterKill(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (process.platform !== 'linux') return true;
  if (!procShowsEveryProcess()) return true;
  return !groupDeadAfterKill(scanProcGroup(pgid));
}

export function groupDeadAfterKill(scan: GroupScan): boolean {
  return scan !== 'unknown' && !scan.live;
}

function procShowsEveryProcess(): boolean {
  try {
    return !procHidesProcesses(readFileSync('/proc/self/mounts', 'utf8'));
  } catch {
    return false;
  }
}

/**
 * `members`: member pids, plus each thread of a zombie member (`pid/tid`). `settled` is false
 * when one exited between listing and read: it may have forked one the listing missed.
 */
export type GroupScan = { members: string[]; live: boolean; settled: boolean } | 'unknown';

/** `procRoot` is for tests. */
export function scanProcGroup(pgid: number, procRoot = '/proc'): GroupScan {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return 'unknown';
  }
  const members: string[] = [];
  let settled = true;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = readProcState(`${procRoot}/${entry}/stat`);
    if (stat === 'gone') {
      settled = false;
      continue;
    }
    if (stat === 'unknown') return 'unknown';
    if (stat.pgrp !== pgid) continue;
    members.push(entry);
    if (!isZombieState(stat.state)) return { members, live: true, settled };
    // /proc/<pid>/stat shows the main thread's state; other threads may still run.
    const threads = readThreads(`${procRoot}/${entry}/task`);
    if (threads === 'gone') {
      settled = false; // reaped since its stat was read
      continue;
    }
    if (threads === 'unknown') return 'unknown';
    members.push(...threads.tids.map((tid) => `${entry}/${tid}`));
    if (!threads.settled) settled = false;
    if (threads.live) return { members, live: true, settled };
  }
  return { members, live: false, settled };
}

function isZombieState(state: string): boolean {
  return state === 'Z' || state === 'X';
}

function readProcState(path: string): { state: string; pgrp: number } | 'gone' | 'unknown' {
  let stat: string;
  try {
    stat = readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ESRCH' ? 'gone' : 'unknown';
  }
  // `pid (comm) state ppid pgrp ...`; comm may contain spaces or parentheses.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  if (fields.length < 3) return 'unknown';
  return { state: fields[0], pgrp: Number(fields[2]) };
}

// A thread that exited before its read leaves the result unsettled: it may have started one
// the listing missed.
function readThreads(taskDir: string): { tids: string[]; live: boolean; settled: boolean } | 'gone' | 'unknown' {
  let entries: string[];
  try {
    entries = readdirSync(taskDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ESRCH' ? 'gone' : 'unknown';
  }
  const tids: string[] = [];
  let settled = true;
  for (const tid of entries) {
    if (!/^\d+$/.test(tid)) continue;
    const state = readProcState(`${taskDir}/${tid}/stat`);
    if (state === 'gone') {
      settled = false;
      continue;
    }
    if (state === 'unknown') return 'unknown';
    tids.push(tid);
    if (!isZombieState(state.state)) return { tids, live: true, settled };
  }
  return { tids, live: false, settled };
}

/**
 * One scan misses a child forked after the listing by a process that exits before its read, so
 * true only when two consecutive settled scans list the same all-zombie members. On a busy host
 * scans can stay unsettled for all `attempts`; then only processGroupAliveAfterKill answers.
 */
export function groupHoldsOnlyZombies(scan: () => GroupScan, attempts = 4): boolean {
  let previous = scan();
  for (let i = 1; i < attempts; i++) {
    if (previous === 'unknown' || previous.live) return false;
    const current = scan();
    if (current === 'unknown' || current.live) return false;
    if (previous.settled && current.settled && sameMembers(previous.members, current.members)) return true;
    previous = current;
  }
  return false;
}

function sameMembers(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const seen = new Set(a);
  return b.every((member) => seen.has(member));
}

/** True when /proc is mounted with a hidepid option that hides processes. */
export function procHidesProcesses(mounts: string): boolean {
  for (const line of mounts.split('\n')) {
    const [, mountPoint, type, options] = line.split(' ');
    if (mountPoint !== '/proc' || type !== 'proc' || !options) continue;
    for (const option of options.split(',')) {
      if (!option.startsWith('hidepid=')) continue;
      const value = option.slice('hidepid='.length);
      if (value !== '0' && value !== 'off') return true;
    }
  }
  return false;
}

export function runningServices(pids: PidsFile | null, serviceNames?: string[]): string[] {
  if (!pids) return [];
  const serviceSet = serviceNames ? new Set(serviceNames) : null;
  const running: string[] = [];

  for (const [serviceName, info] of Object.entries(pids.services)) {
    if (serviceSet && !serviceSet.has(serviceName)) continue;
    if (isPidRunning(info.pid)) running.push(serviceName);
  }

  return running;
}

export interface LaunchPlan {
  runMode: 'local' | 'docker' | 'k8s';
  /** The `--image` pin for this service, if one was given. */
  image?: string;
  /** `false` when started with `--no-setup`. */
  setup?: boolean;
  usesPorts?: Record<string, number>;
}

/** Records the start token so `down` can prove the pid was not recycled. */
export async function pidInfoFor(
  config: PortlerConfig,
  service: ServiceConfig,
  child: ChildProcess,
  assignment: ServiceAssignment | undefined,
  launch?: LaunchPlan,
): Promise<PidServiceInfo> {
  if (child.pid === undefined) {
    throw new Error(`service "${service.name}" did not start with a process id`);
  }

  return {
    pid: child.pid,
    command: service.docker ? `docker run ${service.docker.image}` : (service.command ?? ''),
    cwd: resolveServiceCwd(config, service),
    port: assignment?.port,
    url: assignment?.url,
    dockerContainer: service.docker?.containerName,
    dockerNetwork: service.docker ? config.dockerNetwork : undefined,
    prod: config.production === true,
    ...(launch ? { runMode: launch.runMode } : {}),
    ...(launch?.image !== undefined ? { image: launch.image } : {}),
    ...(launch?.setup === false ? { setup: false } : {}),
    // '' means the base volumes; a missing field means an older Portler wrote it.
    ...(service.docker?.volumes.some((volume) => managedVolumeName(volume) !== undefined)
      ? { volumeSet: config.volumeSet ?? '' }
      : {}),
    ...(config.share ? { share: config.share, shared: assignment?.localUrlHost !== undefined } : {}),
    ...(await startIdentity(child.pid)),
    // Always recorded, even empty: a missing field means an older Portler wrote it.
    dependsOn: service.dependsOn.map((dependency) => dependency.service),
    ...(launch?.usesPorts ? { usesPorts: launch.usesPorts } : {}),
    startedAt: new Date().toISOString(),
  };
}
