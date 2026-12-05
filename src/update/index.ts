/**
 * `portler update` and the notice that a newer Portler exists. The standalone binary asks the GitHub releases page and
 * replaces itself; an npm install asks the npm registry, which gets a version after GitHub does, and only says how to
 * update. The notice reads a cache; a stale cache is refreshed by a detached `__update-check` process, so no command
 * ever waits on the network for it.
 */
import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../constants.ts';
import { globalPortlerDir } from '../ports/locations.ts';
import { selfCommand } from '../process/self.ts';
import { downloadVerified, fetchText, redirectTarget } from '../runtime/http.ts';
import { extractFileFromTarGz } from '../runtime/tar.ts';
import { standalone } from '../standalone.ts';
import { writeJsonFile } from '../util/json-file.ts';

/** `binary`: the standalone executable. `npm`: a package under node_modules (global, project or npx). `source`: a checkout. */
export type InstallKind = 'binary' | 'npm' | 'source';
export type Source = 'github' | 'npm';

const NPM_LATEST_URL = 'https://registry.npmjs.org/portler/latest';
export const NPM_UPDATE = 'npm install -g portler@latest';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Far larger than the binary (about 120 MB): a broken archive fails instead of filling the disk. */
const MAX_BINARY_BYTES = 512 * 1024 ** 2;

export function installKind(): InstallKind {
  if (standalone) return 'binary';
  return fileURLToPath(import.meta.url).split(path.sep).includes('node_modules') ? 'npm' : 'source';
}

export function sourceOf(kind: InstallKind): Source {
  return kind === 'npm' ? 'npm' : 'github';
}

// A stable release, as prepare-release.yml allows. Versions end up in URLs, files and the terminal.
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function isVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION_PATTERN.test(value);
}

/** Whether `candidate` is a later release than `current`; false when either is not a plain x.y.z version. */
export function isNewer(candidate: string, current: string): boolean {
  const a = VERSION_PATTERN.exec(candidate);
  const b = VERSION_PATTERN.exec(current);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

/** The GitHub releases page, or the mirror install.sh also reads from PORTLER_RELEASES_URL. */
export function releasesUrl(): string {
  return (process.env.PORTLER_RELEASES_URL || 'https://github.com/YJJosh/Portler/releases').replace(/\/+$/, '');
}

/** The newest release: from the `/latest` redirect of the releases page (no API rate limit), or npm's `latest` tag. */
export async function latestVersion(source: Source, signal: AbortSignal): Promise<string> {
  if (source === 'npm') {
    const body = JSON.parse(await fetchText(NPM_LATEST_URL, signal)) as { version?: unknown } | null;
    if (!isVersion(body?.version)) throw new Error(`${NPM_LATEST_URL} names no release version`);
    return body.version;
  }
  const releases = releasesUrl();
  const target = new URL(await redirectTarget(`${releases}/latest`, signal));
  const base = new URL(`${releases}/`);
  const tag = target.origin === base.origin && target.pathname.startsWith(base.pathname) ? /^tag\/v(.+)$/.exec(target.pathname.slice(base.pathname.length))?.[1] : undefined;
  if (!isVersion(tag)) throw new Error(`${releases}/latest points to ${target.href}, not to a release tag of ${releases}`);
  return tag;
}

/** The SHA-256 SHA256SUMS lists for `file`; throws unless there is exactly one. */
export function checksumFor(sums: string, file: string): string {
  const found = sums
    .split('\n')
    .map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim()))
    .filter((match) => match?.[2] === file);
  if (found.length !== 1) throw new Error(`SHA256SUMS has no single entry for ${file}`);
  return found[0]![1]!;
}

function runVersion(binary: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, ['--version'], { timeout: 30_000, env: { ...process.env, PORTLER_NO_UPDATE_CHECK: '1' } }, (error, stdout) => {
      if (error) reject(new Error(`the downloaded binary does not run on this system (Linux needs glibc 2.28 or newer): ${error.message}`));
      else resolve(stdout.trim());
    });
  });
}

/** Why `portler update` must not replace `target`, the binary's real path, or undefined when it may. */
export async function replaceProblem(target: string): Promise<string | undefined> {
  if (/^\/nix\/store\/|\/Cellar\/|^\/opt\/homebrew\/|^\/home\/linuxbrew\//.test(target)) {
    return 'a package manager installed it; update it with that package manager';
  }
  const { uid } = await fs.stat(target);
  if (process.getuid && uid !== process.getuid()) {
    return uid === 0 ? 'it belongs to root; run "sudo portler update"' : `it belongs to another user (uid ${uid})`;
  }
  const dir = path.dirname(target);
  try {
    await fs.access(dir, fs.constants.W_OK);
  } catch {
    return `${dir} is not writable`;
  }
  return undefined;
}

/**
 * Replaces the binary at `target` with release `version`, as install.sh installs it: the archive must match its
 * SHA256SUMS entry and the binary in it must run and report `version`. It is staged in a private folder next to
 * `target` and renamed over it, so a failure leaves the old binary, and processes still running it keep it.
 */
export async function replaceBinary(target: string, version: string): Promise<void> {
  const archive = `portler-${process.platform}-${process.arch}.tar.gz`;
  const base = `${releasesUrl()}/download/v${version}`;
  const tmp = await fs.mkdtemp(path.join(path.dirname(target), '.portler-update-'));
  try {
    const sha256 = checksumFor(await fetchText(`${base}/SHA256SUMS`), archive);
    await downloadVerified(`${base}/${archive}`, path.join(tmp, archive), sha256);
    const staged = path.join(tmp, 'portler');
    await extractFileFromTarGz(path.join(tmp, archive), 'portler', staged, MAX_BINARY_BYTES);
    await fs.chmod(staged, 0o755);
    const reported = await runVersion(staged);
    if (reported !== version) throw new Error(`the v${version} download contains portler ${JSON.stringify(reported)}; nothing was installed`);
    // Renamed, never written in place: macOS kills a signed binary whose file changed under it.
    await fs.rename(staged, target);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

interface UpdateCache {
  checkedAt: number;
  source: Source;
  latest?: string;
}

function cachePath(): string {
  return path.join(globalPortlerDir(), 'update-check.json');
}

/** The cache, or undefined when it is missing or broken. */
function readCache(): UpdateCache | undefined {
  try {
    const value = JSON.parse(readFileSync(cachePath(), 'utf8')) as Partial<UpdateCache> | null;
    if (!value || !Number.isFinite(value.checkedAt) || (value.source !== 'github' && value.source !== 'npm')) return undefined;
    return { checkedAt: value.checkedAt!, source: value.source, ...(isVersion(value.latest) ? { latest: value.latest } : {}) };
  } catch {
    return undefined;
  }
}

export async function writeCache(cache: UpdateCache): Promise<void> {
  await writeJsonFile(cachePath(), cache).catch(() => undefined);
}

function updateCommand(kind: InstallKind): string {
  return kind === 'npm' ? NPM_UPDATE : 'portler update';
}

export function available(latest: string, kind: InstallKind): string {
  return `portler ${latest} is available (you have ${VERSION}). Run: ${updateCommand(kind)}`;
}

/** Commands people read the output of. Others print for scripts (env, ports, run, render) or run as an entrypoint (start). */
const NOTICE_COMMANDS = new Set(['up', 'down', 'restart', 'ps', 'logs', 'setup', 'clean', 'check', 'init', 'volumes']);

function enabled(value: string | undefined): boolean {
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

/** After a command: tells a person at a terminal about a newer release, from the cache, and refreshes a stale cache in
 * the background. */
export function updateNotice(command: string, json: boolean): void {
  if (!NOTICE_COMMANDS.has(command) || json) return;
  if (!process.stdout.isTTY || !process.stderr.isTTY) return;
  if (enabled(process.env.CI) || enabled(process.env.PORTLER_NO_UPDATE_CHECK)) return;
  const kind = installKind();
  if (kind === 'source') return;
  const source = sourceOf(kind);
  const cache = readCache();
  if (cache?.source === source && cache.latest && isNewer(cache.latest, VERSION)) process.stderr.write(`[portler] ${available(cache.latest, kind)}\n`);
  const now = Date.now();
  if (cache?.source === source && cache.checkedAt <= now && now - cache.checkedAt < DAY_MS) return;
  try {
    const self = selfCommand('__update-check', [source]);
    const child = spawn(self.file, self.args, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // The notice is a nicety: a failed start must not fail the command.
  }
}

/** The hidden `__update-check <source>` process: looks up the newest release and caches it. */
export async function runUpdateCheck(source: string | undefined): Promise<void> {
  if (source !== 'github' && source !== 'npm') return;
  const previous = readCache();
  const kept = previous?.source === source && previous.latest ? { latest: previous.latest } : {};
  // Stamped first, so an offline machine does not start a check after every command.
  await writeCache({ checkedAt: Date.now(), source, ...kept });
  try {
    const latest = await latestVersion(source, AbortSignal.timeout(10_000));
    await writeCache({ checkedAt: Date.now(), source, latest });
  } catch {
    // Tried again a day later.
  }
}
