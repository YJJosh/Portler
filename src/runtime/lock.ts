/**
 * `portler.lock`: the version each `runtime:` entry resolved to and, per machine, the upstream URL and checksum of
 * each download. Only `portler lock` writes it. With one next to portler.yml, Portler installs exactly what it names
 * and refuses anything else; mirror rules still apply when downloading, as the lock holds only upstream URLs.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Checksum } from './http.ts';
import { ALL_TARGETS, hostTarget, targetName, type RuntimeTarget } from './platform.ts';
import { exactRelease, installDir, installedReleases, planVersion, type Plan } from './store.ts';
import { NoDownloadError, type Artifact } from './tool.ts';
import { runtimeTool, splitEntry } from './tools.ts';
import { isObject } from '../util/guards.ts';
import { writeFileAtomic } from '../util/json-file.ts';

const FORMAT = 1;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]*$/;
const ALGORITHMS = new Set<Checksum['algorithm']>(['sha256', 'sha512', 'sha1']);
const TARGET_NAMES = new Set(ALL_TARGETS.map(targetName));

export interface LockedDownload {
  url: string;
  algorithm: Checksum['algorithm'];
  checksum: string;
}

export interface LockedRuntime {
  version: string;
  /** By target name; not set for a tool another program installs (mise), which checks its own downloads. */
  downloads?: Record<string, LockedDownload[]>;
}

export interface RuntimeLock {
  file: string;
  runtimes: Map<string, LockedRuntime>;
}

/** `portler.lock` for `portler.yml`, `staging.lock` for `staging.yml`: next to the config file. */
export function lockPath(configFile: string): string {
  return path.join(path.dirname(configFile), `${path.basename(configFile).replace(/\.ya?ml$/i, '')}.lock`);
}

function parseDownload(value: unknown, where: string): LockedDownload {
  if (!isObject(value)) throw new Error(`${where} must be an object with url, algorithm and checksum`);
  const { url, algorithm, checksum } = value;
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error(`${where}.url must be an http(s) URL`);
  if (typeof algorithm !== 'string' || !ALGORITHMS.has(algorithm as Checksum['algorithm'])) throw new Error(`${where}.algorithm must be sha256, sha512 or sha1`);
  if (typeof checksum !== 'string' || !/^[0-9a-f]+$/.test(checksum)) throw new Error(`${where}.checksum must be lowercase hex`);
  return { url, algorithm: algorithm as Checksum['algorithm'], checksum };
}

function parseLock(file: string, text: string): RuntimeLock {
  const name = path.basename(file);
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (error) {
    throw new Error(`${name} is not valid JSON (${(error as Error).message}); run "portler lock" to write it again`);
  }
  if (!isObject(root)) throw new Error(`${name} must hold a JSON object`);
  if (typeof root.portlerLock === 'number' && root.portlerLock > FORMAT) throw new Error(`${name} was written by a newer Portler; update Portler`);
  if (root.portlerLock !== FORMAT) throw new Error(`${name} must have "portlerLock": ${FORMAT}`);
  if (!isObject(root.runtimes)) throw new Error(`${name} must have a "runtimes" object`);
  const runtimes = new Map<string, LockedRuntime>();
  for (const [entry, value] of Object.entries(root.runtimes)) {
    const where = `${name}: runtimes["${entry}"]`;
    if (!isObject(value)) throw new Error(`${where} must be an object`);
    // The version goes into a folder name.
    if (typeof value.version !== 'string' || !VERSION.test(value.version) || value.version.includes('..')) throw new Error(`${where}.version is not a version`);
    const locked: LockedRuntime = { version: value.version };
    if (value.downloads !== undefined) {
      if (!isObject(value.downloads)) throw new Error(`${where}.downloads must be an object by machine`);
      locked.downloads = {};
      for (const [target, list] of Object.entries(value.downloads)) {
        if (!TARGET_NAMES.has(target)) throw new Error(`${where}.downloads has an unknown machine "${target}"`);
        if (!Array.isArray(list) || list.length === 0) throw new Error(`${where}.downloads["${target}"] must list at least one download`);
        locked.downloads[target] = list.map((item, index) => parseDownload(item, `${where}.downloads["${target}"][${index}]`));
      }
    }
    runtimes.set(entry, locked);
  }
  return { file, runtimes };
}

/** The lock at `file`; undefined when there is none. Throws when it cannot be read or is not a lock. */
export async function readLock(file: string): Promise<RuntimeLock | undefined> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`could not read ${file}: ${(error as Error).message}`);
  }
  return parseLock(file, text);
}

/** The lock of the project whose config is `config.filePath`. */
export function projectLock(config: { filePath: string }): Promise<RuntimeLock | undefined> {
  return readLock(lockPath(config.filePath));
}

export function renderLock(runtimes: ReadonlyMap<string, LockedRuntime>): string {
  const sorted = Object.fromEntries([...runtimes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return `${JSON.stringify({ portlerLock: FORMAT, runtimes: sorted }, null, 2)}\n`;
}

export async function writeLock(file: string, runtimes: ReadonlyMap<string, LockedRuntime>): Promise<void> {
  await writeFileAtomic(file, renderLock(runtimes), 0o644);
}

function downloadsOf(artifacts: ReadonlyArray<Pick<Artifact, 'url' | 'checksum'>>): LockedDownload[] {
  return artifacts.map((artifact) => ({ url: artifact.url, algorithm: artifact.checksum.algorithm, checksum: artifact.checksum.hex.toLowerCase() }));
}

function sameDownloads(a: readonly LockedDownload[], b: readonly LockedDownload[]): boolean {
  return a.length === b.length && a.every((item, index) => item.url === b[index]!.url && item.algorithm === b[index]!.algorithm && item.checksum === b[index]!.checksum.toLowerCase());
}

function lockedEntry(lock: RuntimeLock, entry: string): LockedRuntime {
  const locked = lock.runtimes.get(entry);
  if (!locked) throw new Error(`${entry} is not in ${path.basename(lock.file)}; run "portler lock" to add it`);
  return locked;
}

/** Resolves `entry` for every machine: what `portler lock` records. Needs the network. */
export async function lockEntry(entry: string, signal?: AbortSignal): Promise<LockedRuntime> {
  const [name, selector] = splitEntry(entry);
  const tool = runtimeTool(name);
  // The version this machine would run; when it has no build of it, the first machine's that has one.
  let plan: Plan | undefined;
  let failure: unknown;
  const own = targetName(hostTarget());
  for (const target of [...ALL_TARGETS].sort((a, b) => Number(targetName(b) === own) - Number(targetName(a) === own))) {
    try {
      plan = await planVersion(name, selector, target, signal);
      break;
    } catch (error) {
      if (signal?.aborted) throw error;
      failure ??= error;
    }
  }
  if (!plan) throw failure;
  if (tool.install) return { version: plan.version };
  const downloads: Record<string, LockedDownload[]> = {};
  for (const target of ALL_TARGETS) {
    const release = await exactRelease(tool, plan.version, target, signal);
    if (!release?.has(target)) continue;
    try {
      downloads[targetName(target)] = downloadsOf(await release.artifacts(target, signal));
    } catch (error) {
      if (!(error instanceof NoDownloadError)) throw error;
    }
  }
  if (Object.keys(downloads).length === 0) throw new Error(`${tool.name} ${plan.version} has no download for any machine`);
  return { version: plan.version, downloads };
}

/**
 * What `entry` installs on `target` under `lock`: the locked version, with the release's downloads when they are not
 * installed yet. Throws when the lock lacks the entry or the machine, or when the release list or an install names a
 * download other than the lock's.
 */
export async function lockedPlan(entry: string, lock: RuntimeLock, target: RuntimeTarget, signal?: AbortSignal): Promise<Plan> {
  const locked = lockedEntry(lock, entry);
  const tool = runtimeTool(splitEntry(entry)[0]);
  const { version } = locked;
  const dir = installDir(tool.name, version, target);
  const marker = (await installedReleases(tool.name, target)).find((installed) => installed.version === version);
  if (tool.install) {
    const release = tool.parseIndex(version).find((candidate) => candidate.version === version);
    if (!release) throw new Error(`${entry}: ${path.basename(lock.file)} names ${tool.name} ${version}, which is not a version`);
    return { tool, version, dir, release, installed: marker !== undefined };
  }
  const want = locked.downloads?.[targetName(target)];
  if (!want) throw new Error(`${entry}: ${tool.name} ${version} in ${path.basename(lock.file)} has no download for ${targetName(target)}`);
  if (marker) {
    if (!sameDownloads(want, marker.artifacts as LockedDownload[])) {
      throw new Error(`${entry}: the ${tool.name} ${version} installed in ${dir} is not the download ${path.basename(lock.file)} names; it is left as it is`);
    }
    return { tool, version, dir, installed: true };
  }
  const artifacts = await lockedArtifacts(entry, lock, target, signal);
  if (!artifacts) throw new Error(`${entry}: ${tool.name} ${version} in ${path.basename(lock.file)} has no download for ${targetName(target)}`);
  const release = (await exactRelease(tool, version, target, signal))!;
  // The checked list, so the install cannot read a different one.
  return { tool, version, dir, release: { ...release, artifacts: async () => artifacts }, installed: false };
}

/** The release's downloads for `target`, checked against the lock; undefined when the lock has none for it. */
export async function lockedArtifacts(entry: string, lock: RuntimeLock, target: RuntimeTarget, signal?: AbortSignal): Promise<Artifact[] | undefined> {
  const locked = lockedEntry(lock, entry);
  const want = locked.downloads?.[targetName(target)];
  if (!want) return undefined;
  const tool = runtimeTool(splitEntry(entry)[0]);
  const release = await exactRelease(tool, locked.version, target, signal);
  if (!release?.has(target)) throw new Error(`${entry}: the ${tool.name} release list no longer has ${locked.version} for ${targetName(target)}, which ${path.basename(lock.file)} names`);
  const artifacts = await release.artifacts(target, signal);
  if (!sameDownloads(want, downloadsOf(artifacts))) {
    throw new Error(`${entry}: the ${tool.name} ${locked.version} download for ${targetName(target)} is not the one ${path.basename(lock.file)} names (a different URL or checksum)`);
  }
  return artifacts;
}

/** The locked version of `entry`, for `portler check`. */
export function lockedVersion(lock: RuntimeLock, entry: string): string {
  return lockedEntry(lock, entry).version;
}
