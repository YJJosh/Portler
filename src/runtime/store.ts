/**
 * The runtime cache all projects share: `<global>/runtimes/<tool>/<version>-<target>/` per install (complete once its
 * marker file is in it), the tool's release list next to them, and `.staging/` for downloads in progress. An install
 * is renamed into place under a per-version lock, so a half-done one never shows. Layout: docs/guide/runtimes.md.
 */
import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { displayUrl, downloadVerified, fetchBytes, type Checksum } from './http.ts';
import { ALL_TARGETS, targetName, type RuntimeTarget } from './platform.ts';
import { extractArchive, singleTopFolder, unpackState } from './archive.ts';
import { InstallerError, keepFile } from './tool.ts';
import { findTool, runtimeTool, toolFolder, type Artifact, type Release, type RuntimeTool } from './tools.ts';
import { NUMERIC, type VersionScheme } from './versions.ts';
import { rewriteUrl } from '../net/mirrors.ts';
import { UserConfigError } from '../net/settings.ts';
import { globalStatePath } from '../ports/locations.ts';
import { fnv1aBase36 } from '../util/hash.ts';
import { withDirLock } from '../util/lock.ts';
import { printable } from '../util/terminal.ts';

const MARKER = '.portler-runtime.json';
const INDEX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Another process may be downloading the same version over a slow line. */
const INSTALL_WAIT_MS = 30 * 60 * 1000;
/** A crashed install's lock is taken over once its owner is gone and it is this old. */
const INSTALL_STALE_MS = 15_000;

export interface Marker {
  tool: string;
  version: string;
  target: string;
  lts: boolean;
  /** Where each file came from, and its checksum. */
  artifacts: Array<{ url: string; algorithm: string; checksum: string }>;
  /** The size of each of the tool's programs (RuntimeTool.bins) once installed, so a self-update (`bun upgrade`) that
   * replaces one in this shared folder is noticed. Not its time, which a copy of the folder changes. */
  bins?: Record<string, { size: number }>;
}

async function binStamps(tool: RuntimeTool, home: string): Promise<NonNullable<Marker['bins']>> {
  const stamps: NonNullable<Marker['bins']> = {};
  for (const bin of tool.bins) {
    const stat = await fs.stat(path.join(home, ...bin.split('/')));
    stamps[bin] = { size: stat.size };
  }
  return stamps;
}

/** The programs of the install in `dir` that are no longer the files Portler installed; empty for an install made
 * before Portler kept their sizes. */
export async function changedBins(tool: RuntimeTool, dir: string): Promise<string[]> {
  const recorded: unknown = (await readMarker(dir))?.bins;
  // A marker from before Portler kept the sizes, or one edited by hand, is not judged.
  if (typeof recorded !== 'object' || recorded === null) return [];
  const home = tool.home?.(dir) ?? dir;
  const changed: string[] = [];
  for (const [bin, stamp] of Object.entries(recorded as Record<string, unknown>)) {
    const size = (stamp as { size?: unknown } | null)?.size;
    if (typeof size !== 'number') continue;
    const stat = await fs.stat(path.join(home, ...bin.split('/'))).catch(() => undefined);
    if (stat?.size !== size) changed.push(bin);
  }
  return changed;
}

function versionsOf(tool: RuntimeTool): VersionScheme {
  return tool.versions ?? NUMERIC;
}

function newest(scheme: VersionScheme, versions: readonly string[]): string | undefined {
  return [...versions].sort((a, b) => scheme.compare(a, b)).at(-1);
}

export function runtimesDir(): string {
  return globalStatePath('runtimes');
}

/** `-<target>`, plus the build when a tool has several for one target (`-linux-x64-ubuntu24.04`). */
function folderSuffix(tool: string, target: RuntimeTarget): string {
  const variant = findTool(tool)?.variant?.(target);
  return `-${targetName(target)}${variant ? `-${variant}` : ''}`;
}

export function installDir(tool: string, version: string, target: RuntimeTarget): string {
  return path.join(runtimesDir(), ...toolFolder(tool).split('/'), `${version}${folderSuffix(tool, target)}`);
}

export function log(message: string): void {
  // stderr: `portler run` leaves stdout to the task.
  process.stderr.write(`[portler] runtime: ${printable(message)}\n`);
}

async function readMarker(dir: string): Promise<Marker | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(dir, MARKER), 'utf8')) as Partial<Marker>;
    return typeof parsed.version === 'string' ? (parsed as Marker) : undefined;
  } catch {
    return undefined;
  }
}

/** Complete installs of `tool` for `target`. */
export async function installedReleases(tool: string, target: RuntimeTarget): Promise<Marker[]> {
  const suffix = folderSuffix(tool, target);
  let names: string[];
  try {
    names = await fs.readdir(path.join(runtimesDir(), ...toolFolder(tool).split('/')));
  } catch {
    return [];
  }
  const markers = await Promise.all(
    names.filter((name) => name.endsWith(suffix)).map((name) => readMarker(path.join(runtimesDir(), ...toolFolder(tool).split('/'), name))),
  );
  return markers.filter((marker): marker is Marker => marker !== undefined && marker.tool === tool && marker.target === targetName(target));
}

/** The newest install of `tool` for `target` that `selector` matches. */
export async function installedMatch(tool: RuntimeTool, selector: string, target: RuntimeTarget): Promise<string | undefined> {
  const scheme = versionsOf(tool);
  const installed = await installedReleases(tool.name, target);
  return newest(
    scheme,
    installed
      .filter((marker) => (selector === 'lts' ? marker.lts && scheme.isStable(marker.version) : scheme.matches(marker.version, selector)))
      .map((marker) => marker.version),
  );
}

// ------------------------------------------------------------------------------------------------------------- index

export interface IndexRead {
  releases: Release[];
  /** Read from the copy of earlier today, without asking the server. */
  cached?: true;
  /** Set when the network failed and an older copy is used. */
  stale?: string;
}

const indexes = new Map<string, Promise<IndexRead>>();

// Keyed by where the list really comes from, so switching to or from a mirror never serves the other's copy.
function keptIndexFile(tool: RuntimeTool, url: string): string {
  return path.join(runtimesDir(), ...toolFolder(tool.name).split('/'), `index-${fnv1aBase36(rewriteUrl(url))}.json`);
}

async function readIndex(tool: RuntimeTool, url: string, selector: string, signal: AbortSignal | undefined, refresh: boolean): Promise<IndexRead> {
  const file = keptIndexFile(tool, url);
  let cached: { releases: Release[]; age: number } | undefined;
  try {
    const [text, stat] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
    cached = { releases: tool.parseIndex(text), age: Date.now() - stat.mtimeMs };
  } catch {
    // Missing or unreadable: fetch a new one.
    cached = undefined;
  }
  if (!refresh && cached && cached.age >= 0 && cached.age < INDEX_MAX_AGE_MS) return { releases: cached.releases, cached: true };

  try {
    const text = tool.listVersions ? await tool.listVersions(selector, signal) : (await fetchBytes(url, signal)).toString('utf8');
    const releases = tool.parseIndex(text);
    await keepFile(file, text);
    return { releases };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (!cached) throw error instanceof InstallerError ? error : new Error(`could not read the ${tool.name} release list: ${(error as Error).message}`);
    return { releases: cached.releases, stale: (error as Error).message };
  }
}

/** The release list this process has read, else the copy kept on disk, of any age; undefined when there is none. Never
 * asks the server. `current` is false for a copy older than a day, or one kept because the server could not be read. */
export async function keptReleases(tool: RuntimeTool, target: RuntimeTarget): Promise<{ releases: Release[]; current: boolean } | undefined> {
  const url = tool.indexUrl(target);
  const read = indexes.get(url);
  if (read) return read.then((index) => ({ releases: index.releases, current: index.stale === undefined }), () => undefined);
  try {
    const file = keptIndexFile(tool, url);
    const [text, stat] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
    const age = Date.now() - stat.mtimeMs;
    return { releases: tool.parseIndex(text), current: age >= 0 && age < INDEX_MAX_AGE_MS };
  } catch {
    return undefined;
  }
}

/** The tool's releases for `target`: the cached index while under a day old (unless `refresh`), else a fresh one,
 * else the old copy. Once per process and list. `selector` matters only to a tool with listVersions. */
export function releaseIndex(tool: RuntimeTool, target: RuntimeTarget, signal?: AbortSignal, refresh = false, selector = ''): Promise<IndexRead> {
  const key = tool.listVersions ? `${tool.indexUrl(target)}#${selector}` : tool.indexUrl(target);
  let pending = refresh ? undefined : indexes.get(key);
  if (!pending) {
    pending = readIndex(tool, key, selector, signal, refresh);
    indexes.set(key, pending);
    pending.catch(() => indexes.delete(key));
  }
  return pending;
}

/** The index entry of exactly `version` for `target`; a kept list may predate it, so a list from earlier today is
 * read again once. */
export async function exactRelease(tool: RuntimeTool, version: string, target: RuntimeTarget, signal?: AbortSignal): Promise<Release | undefined> {
  const find = (read: IndexRead) => read.releases.find((candidate) => candidate.version === version);
  const kept = await releaseIndex(tool, target, signal);
  const found = find(kept);
  if (found || !kept.cached) return found;
  try {
    return find(await releaseIndex(tool, target, signal, true));
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

// -------------------------------------------------------------------------------------------------------------- plan

export interface Plan {
  tool: RuntimeTool;
  version: string;
  dir: string;
  /** The index entry, when the index was read. */
  release?: Release;
  installed: boolean;
}

function selectorLabel(tool: string, selector: string): string {
  return `${tool}@${selector}`;
}

/**
 * The version `tool@selector` means on `target`: the newest matching release in the index, or, when the index
 * cannot be read, the newest matching install. An installed exact version needs no index at all.
 */
export async function planVersion(toolName: string, selector: string, target: RuntimeTarget, signal?: AbortSignal): Promise<Plan> {
  const tool = runtimeTool(toolName);
  const unsupported = tool.unsupported?.(target);
  if (unsupported) throw new Error(`${selectorLabel(tool.name, selector)}: ${unsupported}`);
  const scheme = versionsOf(tool);
  const installed = await installedReleases(tool.name, target);
  const plan = (version: string, release?: Release): Plan => ({
    tool,
    version,
    dir: installDir(tool.name, version, target),
    ...(release ? { release } : {}),
    installed: installed.some((marker) => marker.version === version),
  });
  const pinned = scheme.isExact(selector) ? newest(scheme, installed.filter((marker) => scheme.matches(marker.version, selector)).map((marker) => marker.version)) : undefined;
  if (pinned !== undefined) return plan(pinned);

  let index: IndexRead;
  try {
    index = await releaseIndex(tool, target, signal, false, selector);
  } catch (error) {
    if (signal?.aborted || error instanceof UserConfigError) throw error;
    const fallback = await installedMatch(tool, selector, target);
    if (fallback === undefined && error instanceof InstallerError) throw error;
    if (fallback === undefined) throw new Error(`${(error as Error).message}. No installed version matches ${selectorLabel(tool.name, selector)} either.`);
    log(`${(error as Error).message}; using the installed ${tool.name} ${fallback}`);
    return plan(fallback);
  }
  if (index.stale) log(`could not refresh the ${tool.name} release list (${index.stale}); using the copy from earlier`);

  const pick = (releases: readonly Release[]): { matching: Release[]; best?: Release } => {
    const named = tool.named?.(selector, releases);
    const matching = (named ?? releases.filter((release) => scheme.matches(release.version, selector))).filter(
      (release) => named === undefined || scheme.isStable(release.version),
    );
    return { matching, best: matching.filter((release) => release.has(target)).sort((a, b) => scheme.compare(a.version, b.version)).at(-1) };
  };
  let { matching, best } = pick(index.releases);
  // A release published since the list was kept: ask once more.
  if (!best && index.cached) {
    try {
      index = await releaseIndex(tool, target, signal, true, selector);
      ({ matching, best } = pick(index.releases));
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  const fallback = await installedMatch(tool, selector, target);
  // An old list may not know a release installed since; an answer from the tool itself (listVersions) names the version.
  if (best && (tool.listVersions || !(index.stale && fallback !== undefined && scheme.compare(fallback, best.version) > 0))) return plan(best.version, best);

  if (fallback !== undefined) return plan(fallback);
  // A tool with a list per machine (Python) lists a release only where it has a build: another machine's list tells
  // a release without one here from a version that does not exist.
  let elsewhere: RuntimeTarget | undefined;
  if (matching.length === 0) ({ matching, elsewhere } = await matchingElsewhere(tool, target, (releases) => pick(releases).matching, signal));
  if (matching.length > 0) {
    const latest = newest(scheme, matching.map((release) => release.version))!;
    const latestRelease = matching.find((release) => release.version === latest);
    // A release only another OS lists (Erlang 24 on macOS) has no build here at all; why that list lacks one says nothing here.
    const missing = elsewhere ? `only the ${OS_NAMES[elsewhere.os]} release list has it` : (latestRelease?.unchecked?.(target) ?? latestRelease?.missing?.(target));
    const nearest = newestInLineHere(tool, scheme, latest, index.releases, target);
    const why = tool.noBuild?.(target, latestRelease) ?? ([missing, nearest].filter(Boolean).join('; ') || undefined);
    throw new Error(`${tool.name} ${latest} (${selectorLabel(tool.name, selector)}) has no download for ${targetName(target)}${why ? `: ${why}` : ''}`);
  }
  throw new Error(`no ${tool.name} release matches ${selectorLabel(tool.name, selector)}${tool.versions ? '' : releaseRange(scheme, selector, index.releases, target)}; ${tool.name} versions are ${tool.selectorHelp}`);
}

/** What a selector that matches nothing could have named: the newest release here, and the oldest when the selector is below
 * it. Only for plain version numbers: a scheme of its own (Java's vendors) orders releases that are no choice for it. */
function releaseRange(scheme: VersionScheme, selector: string, releases: readonly Release[], target: RuntimeTarget): string {
  const here = releases.filter((release) => release.has(target) && scheme.isStable(release.version)).map((release) => release.version).sort((a, b) => scheme.compare(a, b));
  if (here.length === 0) return '';
  const below = here.length > 1 && /^\d+(\.\d+)*$/.test(selector) && scheme.compare(selector, here[0]!) < 0;
  return below ? ` (the oldest here is ${here[0]}, the newest ${here.at(-1)})` : ` (the newest is ${here.at(-1)})`;
}

const OS_NAMES: Record<RuntimeTarget['os'], string> = { linux: 'Linux', darwin: 'macOS' };

/** The releases another machine's list has that match; `elsewhere` is set when only another OS lists them. */
async function matchingElsewhere(
  tool: RuntimeTool,
  target: RuntimeTarget,
  match: (releases: readonly Release[]) => Release[],
  signal?: AbortSignal,
): Promise<{ matching: Release[]; elsewhere?: RuntimeTarget }> {
  const read = new Set([tool.indexUrl(target)]);
  // This OS first, the other C library before the other arch: the likeliest to have the build. Then the other OS,
  // whose list may have a release this one has no build of at all. Only on the way to an error.
  const others = ALL_TARGETS.filter((other) => other.os === target.os).sort((a, b) => Number(b.arch === target.arch) - Number(a.arch === target.arch));
  others.push(...ALL_TARGETS.filter((other) => other.os !== target.os && other.libc !== 'musl'));
  for (const other of others) {
    if (read.has(tool.indexUrl(other))) continue;
    read.add(tool.indexUrl(other));
    let releases: Release[];
    try {
      releases = (await releaseIndex(tool, other, signal)).releases;
    } catch (error) {
      if (signal?.aborted) throw error;
      continue;
    }
    const found = match(releases);
    if (found.length > 0) return { matching: found, ...(other.os === target.os ? {} : { elsewhere: other }) };
  }
  return { matching: [] };
}

// `the newest 3.13 with one is 3.13.18 (python@3.13)`, for a numbered version whose line has a build for this machine.
function newestInLineHere(tool: RuntimeTool, scheme: VersionScheme, version: string, releases: readonly Release[], target: RuntimeTarget): string | undefined {
  // `26.0` first, then `26`: Erlang's older 26.0 releases have no build Portler takes, its later 26.2 ones do.
  const lines = [/^\d+\.\d+/.exec(version)?.[0], /^\d+(?=\.)/.exec(version)?.[0]].filter((line): line is string => line !== undefined);
  for (const line of lines) {
    const here = newest(scheme, releases.filter((release) => release.has(target) && scheme.isStable(release.version) && scheme.matches(release.version, line)).map((release) => release.version));
    if (here !== undefined) return `the newest ${line} with one is ${here} (${tool.name}@${line})`;
  }
  return undefined;
}

// ----------------------------------------------------------------------------------------------------------- install

function megabytes(bytes: number | undefined): string {
  return bytes === undefined ? '' : `, ${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

async function removeOldStaging(staging: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(staging);
  } catch {
    return;
  }
  for (const name of names) {
    const entry = path.join(staging, name);
    const stat = await fs.stat(entry).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs > STAGING_MAX_AGE_MS) await fs.rm(entry, { recursive: true, force: true });
  }
}

async function isRunnable(file: string): Promise<boolean> {
  const stat = await fs.stat(file).catch(() => undefined);
  return stat !== undefined && stat.isFile() && (await fs.access(file, fsConstants.X_OK).then(() => true, () => false));
}

function markerFor(tool: RuntimeTool, release: Release, target: RuntimeTarget, artifacts: readonly Artifact[], checksums: readonly Checksum[], bins: Marker['bins']): string {
  const marker: Marker = {
    tool: tool.name,
    version: release.version,
    target: targetName(target),
    lts: release.lts,
    artifacts: artifacts.map((artifact, index) => ({ url: artifact.url, algorithm: checksums[index]!.algorithm, checksum: checksums[index]!.hex })),
    bins,
  };
  return `${JSON.stringify(marker, null, 2)}\n`;
}

/** RuntimeTool.install: the tool writes the install folder itself, as its paths must not move after. */
async function installInPlace(tool: RuntimeTool, release: Release, target: RuntimeTarget, dir: string, signal?: AbortSignal): Promise<string> {
  // A folder without the marker is a leftover from an install that did not finish; it is not in use.
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { mode: 0o755 });
  try {
    await tool.install!(dir, release.version, signal);
    for (const bin of tool.bins) {
      if (!(await isRunnable(path.join(dir, ...bin.split('/'))))) throw new Error(`the install has no ${bin}; nothing was installed`);
    }
    await fs.writeFile(path.join(dir, MARKER), markerFor(tool, release, target, [], [], await binStamps(tool, tool.home?.(dir) ?? dir)), { mode: 0o644 });
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
  log(`installed ${tool.name} ${release.version} in ${dir}`);
  return dir;
}

/** Whether `dir` holds a complete install of `tool`. Throws when it holds another tool's, which it must not replace. */
async function installedIn(dir: string, tool: RuntimeTool): Promise<boolean> {
  const marker = await readMarker(dir);
  if (marker && marker.tool !== tool.name) throw new Error(`${dir} holds ${marker.tool}, not ${tool.name}`);
  return marker !== undefined;
}

/** Downloads, checks and unpacks `release` unless it is installed already, and returns its folder. */
export async function installRelease(tool: RuntimeTool, release: Release, target: RuntimeTarget, signal?: AbortSignal): Promise<string> {
  const dir = installDir(tool.name, release.version, target);
  if (await installedIn(dir, tool)) return dir;
  const artifacts = await release.artifacts(target, signal);
  const unchecked = artifacts.find((artifact) => !artifact.checksum && !artifact.verify);
  if (unchecked) throw new Error(`${unchecked.url} has neither a checksum nor a signature to check; nothing was installed`);
  await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });

  const lock = `${dir}.lock`;
  if (await fs.stat(lock).then(() => true, () => false)) log(`waiting for another Portler to finish installing ${tool.name} ${release.version}`);
  return withDirLock(
    lock,
    { staleMs: INSTALL_STALE_MS, waitMs: INSTALL_WAIT_MS, description: `${tool.name} ${release.version} install`, signal },
    async () => {
      // Another process may have finished it while this one waited.
      if (await installedIn(dir, tool)) return dir;
      if (tool.install) return installInPlace(tool, release, target, dir, signal);
      const stagingRoot = path.join(runtimesDir(), '.staging');
      await removeOldStaging(stagingRoot);
      const staging = path.join(stagingRoot, `${toolFolder(tool.name).replaceAll('/', '-')}-${release.version}-${targetName(target)}-${process.pid}-${Date.now().toString(36)}`);
      await fs.mkdir(staging, { recursive: true, mode: 0o700 });
      try {
        const unpacked = path.join(staging, 'unpacked');
        // Explicit modes: what the umask allows is not what a shared install should be.
        await fs.mkdir(unpacked, { mode: 0o755 });
        const shared = unpackState();
        const checksums: Checksum[] = [];
        for (const [index, artifact] of artifacts.entries()) {
          const archive = path.join(staging, `download-${index}.${artifact.format}`);
          checksums.push(
            await downloadVerified(artifact.url, archive, artifact.checksum, signal, (bytes, from) =>
              log(`downloading ${tool.name} ${release.version} (${targetName(target)}${megabytes(bytes)}) from ${displayUrl(from)}`),
            ),
          );
          await artifact.verify?.(archive, signal);
          signal?.throwIfAborted();
          if (artifact.format === 'file') {
            await fs.rename(archive, path.join(unpacked, artifact.root));
            await fs.chmod(path.join(unpacked, artifact.root), 0o755);
            continue;
          }
          // The folder is found before unpacking, so the unpacker checks links against the install as it ends up.
          const root = artifact.hoist ? await singleTopFolder(archive, artifact.format) : artifact.root;
          await extractArchive(archive, artifact.format, unpacked, { root, shared, ...(artifact.skip ? { skip: artifact.skip } : {}) });
          await fs.rm(archive);
        }
        const home = tool.home?.(unpacked) ?? unpacked;
        for (const [link, target] of Object.entries(tool.links ?? {})) await fs.symlink(target, path.join(home, ...link.split('/')));
        const setup = tool.setup?.(target);
        if (setup) {
          await promisify(execFile)(path.join(home, ...setup[0]!.split('/')), setup.slice(1).map((arg) => (arg === '{dir}' ? (tool.home?.(dir) ?? dir) : arg)), {
            cwd: home,
            signal,
          });
        }
        // A checksum only says the file is the published one, not that it holds the tool.
        for (const bin of tool.bins) {
          if (!(await isRunnable(path.join(home, ...bin.split('/'))))) throw new Error(`${artifacts[0]!.url} has no ${bin}; nothing was installed`);
        }
        await fs.writeFile(path.join(unpacked, MARKER), markerFor(tool, release, target, artifacts, checksums, await binStamps(tool, home)), { mode: 0o644 });
        // A folder without the marker is a leftover from before the marker was written; it is not in use.
        await fs.rm(dir, { recursive: true, force: true });
        await fs.rename(unpacked, dir);
        log(`installed ${tool.name} ${release.version} in ${dir}`);
        return dir;
      } finally {
        await fs.rm(staging, { recursive: true, force: true });
      }
    },
  );
}
