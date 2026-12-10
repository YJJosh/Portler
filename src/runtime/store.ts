/**
 * The runtime cache all projects share: `<global>/runtimes/<tool>/<version>-<target>/` per install (complete once its
 * marker file is in it), the tool's release list next to them, and `.staging/` for downloads in progress. An install
 * is renamed into place under a per-version lock, so a half-done one never shows. Layout: docs/guide/runtimes.md.
 */
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { displayUrl, downloadVerified, fetchText } from './http.ts';
import { targetName, type RuntimeTarget } from './platform.ts';
import { extractTarGz } from './tar.ts';
import { runtimeTool, type Release, type RuntimeTool } from './tools.ts';
import { compareVersions, isExact, isStable, matchesSelector, newest } from './versions.ts';
import { rewriteUrl } from '../net/mirrors.ts';
import { globalPortlerDir } from '../ports/locations.ts';
import { fnv1aBase36 } from '../util/hash.ts';
import { withDirLock } from '../util/lock.ts';

const MARKER = '.portler-runtime.json';
const INDEX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Another process may be downloading the same version over a slow line. */
const INSTALL_WAIT_MS = 30 * 60 * 1000;
/** A crashed install's lock is taken over once its owner is gone and it is this old. */
const INSTALL_STALE_MS = 15_000;

interface Marker {
  tool: string;
  version: string;
  target: string;
  lts: boolean;
  url: string;
  sha256: string;
}

export function runtimesDir(): string {
  return path.join(globalPortlerDir(), 'runtimes');
}

export function installDir(tool: string, version: string, target: RuntimeTarget): string {
  return path.join(runtimesDir(), tool, `${version}-${targetName(target)}`);
}

export function log(message: string): void {
  // stderr: `portler run` leaves stdout to the task.
  process.stderr.write(`[portler] runtime: ${message}\n`);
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
  const suffix = `-${targetName(target)}`;
  let names: string[];
  try {
    names = await fs.readdir(path.join(runtimesDir(), tool));
  } catch {
    return [];
  }
  const markers = await Promise.all(
    names.filter((name) => name.endsWith(suffix)).map((name) => readMarker(path.join(runtimesDir(), tool, name))),
  );
  return markers.filter((marker): marker is Marker => marker !== undefined && marker.target === targetName(target));
}

/** The newest install of `tool` for `target` that `selector` matches. */
export async function installedMatch(tool: string, selector: string, target: RuntimeTarget): Promise<string | undefined> {
  const installed = await installedReleases(tool, target);
  return newest(
    installed
      .filter((marker) => (selector === 'lts' ? marker.lts && isStable(marker.version) : matchesSelector(marker.version, selector)))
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

async function readIndex(tool: RuntimeTool, signal: AbortSignal | undefined, refresh: boolean): Promise<IndexRead> {
  const url = tool.indexUrl();
  // Keyed by where the list really comes from, so switching to or from a mirror never serves the other's copy.
  const file = path.join(runtimesDir(), tool.name, `index-${fnv1aBase36(rewriteUrl(url))}.json`);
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
    const text = await fetchText(url, signal);
    const releases = tool.parseIndex(text);
    // Owner-only, like the rest of the global dir this may be the first to create.
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(temp, text);
    await fs.rename(temp, file);
    return { releases };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (!cached) throw new Error(`could not read the ${tool.name} release list: ${(error as Error).message}`);
    return { releases: cached.releases, stale: (error as Error).message };
  }
}

/** The tool's releases: the cached index while under a day old (unless `refresh`), else a fresh one, else the old
 * copy. Once per process. */
export function releaseIndex(tool: RuntimeTool, signal?: AbortSignal, refresh = false): Promise<IndexRead> {
  const key = tool.indexUrl();
  let pending = refresh ? undefined : indexes.get(key);
  if (!pending) {
    pending = readIndex(tool, signal, refresh);
    indexes.set(key, pending);
    pending.catch(() => indexes.delete(key));
  }
  return pending;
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
  const installed = await installedReleases(tool.name, target);
  const plan = (version: string, release?: Release): Plan => ({
    tool,
    version,
    dir: installDir(tool.name, version, target),
    ...(release ? { release } : {}),
    installed: installed.some((marker) => marker.version === version),
  });
  const pinned = isExact(selector) ? installed.find((marker) => matchesSelector(marker.version, selector)) : undefined;
  if (pinned) return plan(pinned.version);

  let index: IndexRead;
  try {
    index = await releaseIndex(tool, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    const fallback = await installedMatch(tool.name, selector, target);
    if (fallback === undefined) throw new Error(`${(error as Error).message}. No installed version matches ${selectorLabel(tool.name, selector)} either.`);
    log(`${(error as Error).message}; using the installed ${tool.name} ${fallback}`);
    return plan(fallback);
  }
  if (index.stale) log(`could not refresh the ${tool.name} release list (${index.stale}); using the copy from earlier`);

  const pick = (releases: readonly Release[]): { matching: Release[]; best?: Release } => {
    const named = tool.named?.(selector, releases);
    const matching = (named ?? releases.filter((release) => matchesSelector(release.version, selector))).filter(
      (release) => named === undefined || isStable(release.version),
    );
    return { matching, best: matching.filter((release) => release.has(target)).sort((a, b) => compareVersions(a.version, b.version)).at(-1) };
  };
  let { matching, best } = pick(index.releases);
  // A release published since the list was kept: ask once more.
  if (!best && index.cached) {
    try {
      index = await releaseIndex(tool, signal, true);
      ({ matching, best } = pick(index.releases));
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  const fallback = await installedMatch(tool.name, selector, target);
  // An old list may not know a release installed since.
  if (best && !(index.stale && fallback !== undefined && compareVersions(fallback, best.version) > 0)) return plan(best.version, best);

  if (fallback !== undefined) return plan(fallback);
  if (matching.length > 0) {
    const latest = newest(matching.map((release) => release.version))!;
    throw new Error(`${tool.name} ${latest} (${selectorLabel(tool.name, selector)}) has no download for ${targetName(target)}`);
  }
  throw new Error(`no ${tool.name} release matches ${selectorLabel(tool.name, selector)}; ${tool.name} versions are ${tool.selectorHelp}`);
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

/** Downloads, checks and unpacks `release` unless it is installed already, and returns its folder. */
export async function installRelease(tool: RuntimeTool, release: Release, target: RuntimeTarget, signal?: AbortSignal): Promise<string> {
  const dir = installDir(tool.name, release.version, target);
  if (await readMarker(dir)) return dir;
  const artifact = await release.artifact(target, signal);
  await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });

  const lock = `${dir}.lock`;
  if (await fs.stat(lock).then(() => true, () => false)) log(`waiting for another Portler to finish installing ${tool.name} ${release.version}`);
  return withDirLock(
    lock,
    { staleMs: INSTALL_STALE_MS, waitMs: INSTALL_WAIT_MS, description: `${tool.name} ${release.version} install`, signal },
    async () => {
      // Another process may have finished it while this one waited.
      if (await readMarker(dir)) return dir;
      const stagingRoot = path.join(runtimesDir(), '.staging');
      await removeOldStaging(stagingRoot);
      const staging = path.join(stagingRoot, `${tool.name}-${release.version}-${targetName(target)}-${process.pid}-${Date.now().toString(36)}`);
      await fs.mkdir(staging, { recursive: true });
      try {
        const archive = path.join(staging, 'download.tar.gz');
        const unpacked = path.join(staging, 'unpacked');
        await downloadVerified(artifact.url, archive, artifact.sha256, signal, (bytes, from) =>
          log(`downloading ${tool.name} ${release.version} (${targetName(target)}${megabytes(bytes)}) from ${displayUrl(from)}`),
        );
        signal?.throwIfAborted();
        await fs.mkdir(unpacked);
        await extractTarGz(archive, unpacked, artifact.top);
        // A checksum only says the file is the published one, not that it holds the tool.
        const binary = path.join(unpacked, 'bin', tool.name);
        if (!(await fs.stat(binary).then((stat) => stat.isFile(), () => false)) || !(await fs.access(binary, fsConstants.X_OK).then(() => true, () => false))) {
          throw new Error(`${artifact.url} has no bin/${tool.name}; nothing was installed`);
        }
        const marker: Marker = { tool: tool.name, version: release.version, target: targetName(target), lts: release.lts, url: artifact.url, sha256: artifact.sha256 };
        await fs.writeFile(path.join(unpacked, MARKER), `${JSON.stringify(marker, null, 2)}\n`);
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
