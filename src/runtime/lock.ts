/**
 * `portler.lock`: the version each `runtime:` entry resolved to and, per machine, the upstream URL and checksum of
 * each download. Only `portler lock` writes it. With one next to portler.yml, Portler installs exactly what it names
 * and refuses anything else; mirror rules still apply when downloading, as the lock holds only upstream URLs.
 */
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Checksum } from './http.ts';
import { ALL_TARGETS, hostTarget, targetName, type RuntimeTarget } from './platform.ts';
import { exactRelease, installDir, installedReleases, planVersion, releaseIndex, type Plan } from './store.ts';
import { NoDownloadError, type Artifact } from './tool.ts';
import { runtimeTool, splitEntry } from './tools.ts';
import { NUMERIC } from './versions.ts';
import { CONFIG_FILE_NAMES } from '../config/loader.ts';
import { mirrorHosts } from '../net/mirrors.ts';
import { shellQuote } from '../process/docker.ts';
import { UnknownConfigError } from '../update/hint.ts';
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
  /** The config file it is for, so a message names the `portler lock` that updates this lock. */
  config?: string;
}

/** `portler lock`, with `--file` when the config is not the one Portler reads without it. */
export function lockCommand(configFile: string | undefined): string {
  if (configFile === undefined) return 'portler lock';
  const dir = path.dirname(configFile);
  // Without --file, Portler reads the first of these in the folder it runs in.
  const found = CONFIG_FILE_NAMES.map((name) => path.join(dir, name)).find((candidate) => existsSync(candidate));
  const named = dir === process.cwd() && found === configFile ? '' : ` --file ${shellQuote(path.relative(process.cwd(), configFile) || configFile)}`;
  return `portler lock${named}`;
}

/** `portler.lock` for `portler.yml`, `staging.portler.lock` for `staging.yml`: next to the config file, and never
 * another program's lock (`yarn.lock` for `--file yarn.yml`). */
export function lockPath(configFile: string): string {
  const base = path.basename(configFile).replace(/\.ya?ml$/i, '');
  return path.join(path.dirname(configFile), base === 'portler' ? 'portler.lock' : `${base}.portler.lock`);
}

function parseDownload(value: unknown, where: string): LockedDownload {
  if (!isObject(value)) throw new Error(`${where} must be an object with url, algorithm and checksum`);
  const { url, algorithm, checksum } = value;
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error(`${where}.url must be an http(s) URL`);
  if (typeof algorithm !== 'string' || !ALGORITHMS.has(algorithm as Checksum['algorithm'])) {
    throw new (typeof algorithm === 'string' ? UnknownConfigError : Error)(`${where}.algorithm must be sha256, sha512 or sha1`);
  }
  if (typeof checksum !== 'string' || !/^[0-9a-f]+$/.test(checksum)) throw new Error(`${where}.checksum must be lowercase hex`);
  return { url, algorithm: algorithm as Checksum['algorithm'], checksum };
}

function parseLock(file: string, text: string): RuntimeLock {
  const name = path.basename(file);
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (error) {
    throw new Error(`${name} is not valid JSON (${(error as Error).message})`);
  }
  if (!isObject(root)) throw new Error(`${name} must hold a JSON object`);
  if (typeof root.portlerLock === 'number' && root.portlerLock > FORMAT) throw new UnknownConfigError(`${name} was written by a newer Portler`);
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
      if (Object.keys(value.downloads).length === 0) throw new Error(`${where}.downloads names no machine`);
      locked.downloads = {};
      for (const [target, list] of Object.entries(value.downloads)) {
        if (!TARGET_NAMES.has(target)) throw new UnknownConfigError(`${where}.downloads has an unknown machine "${target}"`);
        if (!Array.isArray(list) || list.length === 0) throw new Error(`${where}.downloads["${target}"] must list at least one download`);
        locked.downloads[target] = list.map((item, index) => parseDownload(item, `${where}.downloads["${target}"][${index}]`));
      }
    }
    runtimes.set(entry, locked);
  }
  return { file, runtimes };
}

/** The lock at `file`; undefined when there is none. Throws when it cannot be read or is not a lock. */
export async function readLock(file: string, config?: string): Promise<RuntimeLock | undefined> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`could not read ${file}: ${(error as Error).message}`);
  }
  try {
    return { ...parseLock(file, text), ...(config === undefined ? {} : { config }) };
  } catch (error) {
    // A newer Portler wrote it: the advice is to update, not to fix the file.
    if (error instanceof UnknownConfigError) throw error;
    throw new Error(`${(error as Error).message}. Fix the file, or remove it and run "${lockCommand(config)}"`);
  }
}

/** The lock of the project whose config is `config.filePath`. */
export function projectLock(config: { filePath: string }): Promise<RuntimeLock | undefined> {
  return readLock(lockPath(config.filePath), config.filePath);
}

export function renderLock(runtimes: ReadonlyMap<string, LockedRuntime>): string {
  const sorted = Object.fromEntries([...runtimes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return `${JSON.stringify({ portlerLock: FORMAT, runtimes: sorted }, null, 2)}\n`;
}

export async function writeLock(file: string, runtimes: ReadonlyMap<string, LockedRuntime>): Promise<void> {
  await writeFileAtomic(file, renderLock(runtimes), 0o644);
}

function downloadsOf(artifacts: ReadonlyArray<Pick<Artifact, 'url' | 'checksum'>>): LockedDownload[] {
  return artifacts.map((artifact) => {
    if (!artifact.checksum) throw new Error(`${artifact.url} has no checksum a lock could hold`);
    return { url: artifact.url, algorithm: artifact.checksum.algorithm, checksum: artifact.checksum.hex.toLowerCase() };
  });
}

function sameDownloads(a: readonly LockedDownload[], b: readonly LockedDownload[]): boolean {
  return a.length === b.length && a.every((item, index) => item.url === b[index]!.url && item.algorithm === b[index]!.algorithm && item.checksum === b[index]!.checksum.toLowerCase());
}

/** Why `locked` cannot be what `entry` asks for; undefined when it can. */
export function lockMismatch(entry: string, locked: LockedRuntime): string | undefined {
  const [name, selector] = splitEntry(entry);
  const tool = runtimeTool(name);
  if (!tool.install && !tool.signedOnly && !locked.downloads) return 'it has no downloads';
  // mise reads a word such as `latest` or `lts` as a different version on each machine.
  if (tool.install) return /\d/.test(locked.version) ? undefined : `${locked.version} is not a version`;
  const scheme = tool.versions ?? NUMERIC;
  if (tool.named?.(selector, []) !== undefined) return scheme.isStable(locked.version) ? undefined : `${locked.version} is not a stable release`;
  return scheme.matches(locked.version, selector) ? undefined : `${locked.version} is not a ${tool.name} ${selector} release`;
}

/** Why `locked` cannot run on `target` (this machine): it names downloads, none of them for it. Undefined when it
 * can, or when Portler never installs the tool there. */
export function missingMachine(entry: string, locked: LockedRuntime, target: RuntimeTarget): string | undefined {
  const tool = runtimeTool(splitEntry(entry)[0]);
  if (!locked.downloads || tool.unsupported?.(target) !== undefined) return undefined;
  const machine = targetName(target);
  return locked.downloads[machine] ? undefined : `${tool.name} ${locked.version} has no download for this machine (${machine})`;
}

/** Throws unless a release that is `lts` or not is one the entry's named selector (`node@lts`) takes; lockMismatch
 * cannot tell, as the lock does not say. */
function assertNamedFits(entry: string, lock: RuntimeLock, version: string, lts: boolean): void {
  const [name, selector] = splitEntry(entry);
  const named = runtimeTool(name).named?.(selector, [{ version, lts, security: false, has: () => true, artifacts: async () => [] }]);
  if (named?.length === 0) throw new Error(`${entry}: ${path.basename(lock.file)} does not fit it, as ${name} ${version} is not a ${selector} release; run "${lockCommand(lock.config)}" to resolve it again`);
}

function lockedEntry(lock: RuntimeLock, entry: string): LockedRuntime {
  const locked = lock.runtimes.get(entry);
  if (!locked) throw new Error(`${entry} is not in ${path.basename(lock.file)}; run "${lockCommand(lock.config)}" to add it`);
  const mismatch = lockMismatch(entry, locked);
  if (mismatch) throw new Error(`${entry}: ${path.basename(lock.file)} does not fit it, as ${mismatch}; run "${lockCommand(lock.config)}" to resolve it again`);
  return locked;
}

/** Throws unless `url` can go into a lock: an upstream URL, not a mirror's (a forge's API through a mirror may name
 * the mirror), and without a login in it. */
function assertUpstream(entry: string, url: string): void {
  const parsed = new URL(url);
  if (parsed.username || parsed.password) throw new Error(`${entry}: the release names a download with a login in its URL; a lock cannot hold it`);
  const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (mirrorHosts().has(host)) throw new Error(`${entry}: the release names a download on the mirror ${host}, not upstream; a lock holds only upstream URLs`);
}

/** Resolves `entry` for every machine: what `portler lock` records. Needs the network. `onLeftOut` hears each machine
 * whose release has a build Portler cannot take (two files fit, no checksum), which the lock then leaves out. */
export async function lockEntry(
  entry: string,
  signal?: AbortSignal,
  onLeftOut?: (machine: string, reason: string) => void,
  /** Lock this version again, as the release lists have it now, instead of the newest one that fits. */
  version?: string,
): Promise<LockedRuntime> {
  const [name, selector] = splitEntry(entry);
  const tool = runtimeTool(name);
  // Fresh lists, read once each: a kept one may predate a release, and one that cannot be read must not look like a
  // machine without a build.
  const lists = new Set<string>();
  for (const target of ALL_TARGETS) {
    if (lists.has(tool.indexUrl(target))) continue;
    lists.add(tool.indexUrl(target));
    const read = await releaseIndex(tool, target, signal, true, selector);
    if (read.stale) throw new Error(`could not read the ${tool.name} release list: ${read.stale}`);
  }
  // The version this machine would run; when it has no build of it, the first machine's that has one.
  let plan: Pick<Plan, 'version'> | undefined = version === undefined ? undefined : { version };
  let failure: unknown;
  const own = targetName(hostTarget());
  // A tool that can say why this machine has no build (Swift: one per Linux distribution) takes no other's version.
  const ownOnly = tool.noBuild?.(hostTarget()) !== undefined;
  // A machine Portler never installs the tool on (Swift on macOS) would hide why the others have no release.
  const installable = ALL_TARGETS.filter((target) => tool.unsupported?.(target) === undefined);
  const targets = [...(installable.length > 0 ? installable : ALL_TARGETS)].sort((a, b) => Number(targetName(b) === own) - Number(targetName(a) === own));
  for (const target of plan || ownOnly ? targets.slice(0, plan ? 0 : 1) : targets) {
    try {
      plan = await planVersion(name, selector, target, signal);
      break;
    } catch (error) {
      if (signal?.aborted) throw error;
      failure ??= error;
    }
  }
  if (!plan) throw failure;
  // As parseLock reads it back.
  if (!VERSION.test(plan.version) || plan.version.includes('..') || (tool.install && !/\d/.test(plan.version))) {
    throw new Error(`${entry} resolves to ${JSON.stringify(plan.version)}, which a lock cannot hold`);
  }
  if (tool.install || tool.signedOnly) return { version: plan.version };
  const downloads: Record<string, LockedDownload[]> = {};
  const leftOut: string[] = [];
  for (const target of ALL_TARGETS) {
    const release = await exactRelease(tool, plan.version, target, signal);
    if (!release?.has(target)) {
      const missing = release?.unchecked?.(target);
      if (missing) {
        leftOut.push(`${targetName(target)}: ${missing}`);
        onLeftOut?.(targetName(target), missing);
      }
      continue;
    }
    let artifacts: Artifact[];
    try {
      artifacts = await release.artifacts(target, signal);
    } catch (error) {
      if (error instanceof NoDownloadError) {
        leftOut.push(`${targetName(target)}: ${(error as Error).message}`);
        onLeftOut?.(targetName(target), (error as Error).message);
        continue;
      }
      throw new Error(`${tool.name} ${plan.version} for ${targetName(target)}: ${(error as Error).message}`);
    }
    for (const artifact of artifacts) assertUpstream(entry, artifact.url);
    downloads[targetName(target)] = downloadsOf(artifacts);
  }
  if (Object.keys(downloads).length === 0) {
    throw new Error(`${tool.name} ${plan.version} has no download for any machine${leftOut.length > 0 ? ` (${leftOut.join('; ')})` : ''}`);
  }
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
  const unsupported = tool.unsupported?.(target);
  if (unsupported) throw new Error(`${entry}: ${unsupported}`);
  const { version } = locked;
  const dir = installDir(tool.name, version, target);
  const marker = (await installedReleases(tool.name, target)).find((installed) => installed.version === version);
  if (tool.install) {
    if (marker) return { tool, version, dir, installed: true };
    // The tool would read a version it does not know as a prefix and install another; it has to name this one.
    const answer = tool.listVersions ? tool.parseIndex(await tool.listVersions(version, signal))[0] : undefined;
    if (answer?.version !== version) throw new Error(`${entry}: ${tool.name} does not know the version ${version} ${path.basename(lock.file)} names${answer ? ` (it picks ${answer.version})` : ''}`);
    return { tool, version, dir, release: answer, installed: false };
  }
  if (tool.signedOnly) {
    // The signature, checked when installing, is what ties the file to the release.
    if (marker) return { tool, version, dir, installed: true };
    const release = await exactRelease(tool, version, target, signal);
    if (!release?.has(target)) {
      const why = release && tool.noBuild?.(target, release);
      throw new Error(`${entry}: the ${tool.name} release list has no ${version} for ${targetName(target)}, which ${path.basename(lock.file)} names${why ? `: ${why}` : ''}`);
    }
    return { tool, version, dir, release, installed: false };
  }
  const want = locked.downloads?.[targetName(target)];
  if (!want) throw new Error(`${entry}: ${tool.name} ${version} in ${path.basename(lock.file)} has no download for ${targetName(target)}`);
  if (marker) {
    const installed = markerDownloads(marker);
    // A marker of Portler 0.6 has no list of downloads.
    if (!installed) {
      throw new Error(
        `${entry}: the ${tool.name} ${version} installed in ${dir} is not the download ${path.basename(lock.file)} names; it is left as it is, since other projects may use it. Remove that folder to install the locked one`,
      );
    }
    if (!sameDownloads(want, installed)) {
      throw new Error(
        `${entry}: ${path.basename(lock.file)} names another download for ${tool.name} ${version} on ${targetName(target)} than the one ` +
          `installed in ${dir}. Run "${lockCommand(lock.config)}" to see which one the release has: it writes the entry again when ` +
          `${path.basename(lock.file)} is wrong (a hand edit or a merge), and says to remove that folder when the install is.`,
      );
    }
    assertNamedFits(entry, lock, version, marker.lts === true);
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
  if (!release?.has(target)) {
    throw new Error(`${entry}: the ${tool.name} release list has no ${locked.version} for ${targetName(target)}, which ${path.basename(lock.file)} names (or a newer list could not be read)`);
  }
  assertNamedFits(entry, lock, locked.version, release.lts);
  const artifacts = await release.artifacts(target, signal);
  if (!sameDownloads(want, downloadsOf(artifacts))) {
    throw new Error(
      `${entry}: the ${tool.name} ${locked.version} download for ${targetName(target)} is not the one ${path.basename(lock.file)} names ` +
        `(a different URL or checksum). If ${path.basename(lock.file)} was edited by hand or in a merge, restore it from git, or remove ` +
        `its "${entry}" entry and run "${lockCommand(lock.config)}", which locks the newest ${entry} release.`,
    );
  }
  return artifacts;
}

/** Where `locked`'s version of `entry` is installed for `target` when the lock names other downloads for it than that
 * install, which was checked against the release; undefined when they agree, or nothing (or a 0.6 install) is there. */
export async function installDisagrees(entry: string, locked: LockedRuntime, target: RuntimeTarget): Promise<string | undefined> {
  const tool = runtimeTool(splitEntry(entry)[0]);
  const want = locked.downloads?.[targetName(target)];
  if (!want || tool.install || tool.signedOnly) return undefined;
  const marker = (await installedReleases(tool.name, target)).find((installed) => installed.version === locked.version);
  const installed = marker && markerDownloads(marker);
  if (!installed || sameDownloads(want, installed)) return undefined;
  return installDir(tool.name, locked.version, target);
}

/** The downloads an install's marker lists; undefined for one of Portler 0.6, which has none, or a damaged one. */
function markerDownloads(marker: { artifacts?: unknown }): LockedDownload[] | undefined {
  const { artifacts } = marker;
  if (!Array.isArray(artifacts)) return undefined;
  const valid = artifacts.every((item) => isObject(item) && typeof item.url === 'string' && typeof item.algorithm === 'string' && typeof item.checksum === 'string');
  return valid ? (artifacts as LockedDownload[]) : undefined;
}

/** The locked version of `entry`, whatever downloads the lock has for this machine: for an image, or `check`. */
export function lockedVersion(lock: RuntimeLock, entry: string): string {
  return lockedEntry(lock, entry).version;
}
