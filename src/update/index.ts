/**
 * `portler update` and the notice that a newer Portler exists. The standalone binary asks the GitHub releases page and
 * replaces itself; an npm install asks the npm registry, which gets a version after GitHub does, and only says how to
 * update. The notice reads a cache; a stale cache is refreshed by a detached `__update-check` process, so no command
 * ever waits on the network for it.
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, renameSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../constants.ts';
import { rewriteUrl } from '../net/mirrors.ts';
import { currentPolicy, newerPolicy, type NewerPolicyError } from '../net/settings.ts';
import { globalPortlerDir, globalStatePath } from '../ports/locations.ts';
import { selfCommand } from '../process/self.ts';
import { displayUrl, downloadVerified, fetchText, redirectTarget } from '../runtime/http.ts';
import { extractFileFromTarGz } from '../runtime/tar.ts';
import { standalone } from '../standalone.ts';
import { writeJsonFile } from '../util/json-file.ts';
import { withInterruptCleanup, withStage } from './stage.ts';

/**
 * `binary`: the standalone executable. `npm`: a global npm install. `project`: a dependency in a project's
 * node_modules, which that project pins. `npx`: a throwaway npx copy. `source`: a checkout.
 */
export type InstallKind = 'binary' | 'npm' | 'project' | 'npx' | 'source';
export type Source = 'github' | 'npm';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Lookup timeout of the background check; its process stops for good after twice this. */
export const CHECK_TIMEOUT_MS = 5_000;
/** Far larger than the binary (about 120 MB): a broken archive fails instead of filling the disk. */
const MAX_BINARY_BYTES = 512 * 1024 ** 2;
const STAGE_PREFIX = '.portler-update-';

/** How Portler was installed, from where `file` (this module) lies. */
export function installKind(file?: string): InstallKind {
  // The binary's CommonJS bundle has no import.meta.url.
  if (standalone) return 'binary';
  const parts = (file ?? fileURLToPath(import.meta.url)).split(path.sep);
  const outermost = parts.indexOf('node_modules');
  if (outermost < 0) return 'source';
  if (parts.includes('_npx')) return 'npx';
  // npm's global node_modules (<prefix>/lib/node_modules) has no package.json beside it; a project's has. pnpm nests
  // further node_modules, so the outermost one decides. pnpm, Yarn and Bun globals have one too, so they count as project.
  const owner = parts.slice(0, outermost).join(path.sep) || path.sep;
  return existsSync(path.join(owner, 'package.json')) ? 'project' : 'npm';
}

export function sourceOf(kind: InstallKind): Source {
  return kind === 'binary' || kind === 'source' ? 'github' : 'npm';
}

/** The command that updates an install of `kind`, as the user types it. */
export function updateCommandFor(kind: InstallKind): string {
  switch (kind) {
    case 'binary':
      return 'portler update';
    case 'npm':
      return 'npm install -g portler@latest';
    case 'project':
      return 'npm install portler@latest in the project that depends on it, or your package manager\'s global update';
    case 'npx':
      return 'npx portler@latest';
    case 'source':
      // A checkout runs its TypeScript directly unless it runs the build in dist/ (`npm run dev:link`).
      return import.meta.url.endsWith('.ts') ? 'git pull' : 'git pull && npm run build';
  }
}

/** The first release with a standalone binary, which is what install.sh installs; older ones are npm packages only. */
const FIRST_BINARY_RELEASE = '0.6.0';

const INSTALL_SCRIPT = "curl --proto '=https' --tlsv1.2 -fsSL https://github.com/YJJosh/Portler/releases/latest/download/install.sh";

/** The command that installs the standalone binary, as the user types it: release `version`, or the newest. */
export function installScript(version?: string): string {
  return `${INSTALL_SCRIPT} | ${version === undefined ? '' : `PORTLER_VERSION=${version} `}sh`;
}

/** The commands that install release `version`, as the user types them: the one that fits `kind`, or both for a
 * checkout, which does not tell how its users install Portler. Only npm commands for a release without a binary. */
export function installCommandsFor(kind: InstallKind, version: string): string[] {
  const npm = `npm install -g portler@${version}`;
  const scripts = isNewer(FIRST_BINARY_RELEASE, version) ? [] : [installScript(version)];
  switch (kind) {
    case 'binary':
      return scripts.length > 0 ? scripts : [npm];
    case 'npm':
      return [npm];
    case 'project':
      return [`npm install portler@${version} in the project that depends on it`];
    case 'npx':
      return [`npx portler@${version}`];
    case 'source':
      return [...scripts, npm];
  }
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

/** The folder with the files of release `version`. */
export function releaseFiles(version: string): string {
  return `${releasesUrl()}/download/v${version}`;
}

/** The `latest` entry of portler on the npm registry, or on the registry mirror in PORTLER_NPM_REGISTRY. */
export function npmLatestUrl(): string {
  return `${(process.env.PORTLER_NPM_REGISTRY?.trim() || 'https://registry.npmjs.org').replace(/\/+$/, '')}/portler/latest`;
}

/** The newest release: from the `/latest` redirect of the releases page (no API rate limit), or npm's `latest` tag. */
export async function latestVersion(source: Source, signal: AbortSignal): Promise<string> {
  if (source === 'npm') {
    const url = npmLatestUrl();
    const body = JSON.parse(await fetchText(url, signal)) as { version?: unknown } | null;
    if (!isVersion(body?.version)) throw new Error(`${url} names no release version`);
    return body.version;
  }
  const releases = releasesUrl();
  const target = new URL(await redirectTarget(`${releases}/latest`, signal));
  // A mirror rule for the releases answers with a tag under the mirror.
  const bases = [new URL(`${releases}/`), new URL(rewriteUrl(`${releases}/`))];
  const tag = bases
    .filter((base) => target.origin === base.origin && target.pathname.startsWith(base.pathname))
    .map((base) => /^tag\/v(.+)$/.exec(target.pathname.slice(base.pathname.length))?.[1])
    .find(isVersion);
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

function runVersion(binary: string, started: (child: ChildProcess) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const options = { timeout: 30_000, killSignal: 'SIGKILL' as const, env: { ...process.env, PORTLER_NO_UPDATE_CHECK: '1' } };
    const child = execFile(binary, ['--version'], options, (error, stdout) => {
      if (!error) resolve(stdout.trim());
      else if (error.killed) reject(new Error('the downloaded binary did not print its version within 30 s; nothing was installed'));
      else reject(new Error(`the downloaded binary does not run on this system${process.platform === 'linux' ? ' (Linux needs glibc 2.28 or newer)' : ''}: ${error.message}`));
    });
    started(child);
  });
}

/** Why `portler update` must not replace `target`, the binary's real path, or undefined when it may. */
export async function replaceProblem(target: string): Promise<string | undefined> {
  if (/^\/nix\/store\/|\/Cellar\/|^\/opt\/homebrew\/|^\/home\/linuxbrew\//.test(target)) {
    return 'a package manager installed it; update it with that package manager';
  }
  const dir = path.dirname(target);
  const owners = [(await fs.stat(target)).uid, (await fs.stat(dir)).uid];
  const uid = process.getuid?.();
  // Root would leave a root-owned binary in a folder a user owns, as install.sh refuses to do under sudo.
  if (uid === 0 && owners.some((owner) => owner !== 0)) {
    return `it or its folder belongs to another user (uid ${owners.find((owner) => owner !== 0)}); run "portler update" as that user, not as root`;
  }
  // A rename over the file needs only its folder: a user replaces a root-owned binary in a folder they own.
  if (uid !== undefined && owners[0] !== uid && owners[1] !== uid) {
    if (owners[0] === 0 && owners[1] === 0) return 'it belongs to root; run "sudo portler update"';
    return `it belongs to another user (uid ${owners[0]})`;
  }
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
 * `swap.before` runs right before that rename, and when it throws, the old binary stays; `swap.after` right after it.
 */
export async function replaceBinary(
  target: string,
  version: string,
  say: (line: string) => void = () => undefined,
  swap: { before?: () => Promise<void>; after?: () => void } = {},
): Promise<void> {
  const archive = `portler-${process.platform}-${process.arch}.tar.gz`;
  const base = releaseFiles(version);
  // The staged binary's `--version` run: our own child, still held, so an interrupt may end it.
  let versionRun: ChildProcess | undefined;
  const endVersionRun = (): void => {
    if (versionRun && versionRun.exitCode === null && versionRun.signalCode === null) versionRun.kill('SIGKILL');
  };
  await withStage(path.dirname(target), STAGE_PREFIX, (stage) =>
    withInterruptCleanup(endVersionRun, async () => {
      const sha256 = checksumFor(await fetchText(`${base}/SHA256SUMS`), archive);
      await downloadVerified(`${base}/${archive}`, path.join(stage, archive), { algorithm: 'sha256', hex: sha256 });
      say(`Verified sha256 ${sha256}`);
      const staged = path.join(stage, 'portler');
      await extractFileFromTarGz(path.join(stage, archive), 'portler', staged, MAX_BINARY_BYTES);
      await fs.chmod(staged, 0o755);
      const reported = await runVersion(staged, (child) => (versionRun = child));
      if (reported !== version) throw new Error(`the v${version} download contains portler ${JSON.stringify(reported)}; nothing was installed`);
      await swap.before?.();
      // Renamed, never written in place: macOS kills a signed binary whose file changed under it. Synchronous, so no
      // interrupt comes between the rename and `swap.after`.
      renameSync(staged, target);
      swap.after?.();
    }),
  );
}

interface Check {
  checkedAt: number;
  latest?: string;
  notifiedAt?: number;
}

function cachePath(): string {
  return globalStatePath('update-check.json');
}

/** Where `source` is looked up: the key of its entry in the cache, so a mirror or a second install keeps its own. */
export function sourceUrl(source: Source): string {
  const url = source === 'npm' ? npmLatestUrl() : releasesUrl();
  // The key is written to the cache file, so a login in a mirror URL stays out of it.
  return displayUrl(url);
}

// A FIFO would block every command and a huge file slow each one down, so only a small regular file is read.
const MAX_CACHE_BYTES = 64 * 1024;

function readCache(): Record<string, unknown> {
  try {
    const stat = lstatSync(cachePath());
    if (!stat.isFile() || stat.size > MAX_CACHE_BYTES) return {};
    const value = JSON.parse(readFileSync(cachePath(), 'utf8')) as unknown;
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The cached check of `source`, or undefined when it is missing or broken. */
function readCheck(cache: Record<string, unknown>, source: Source): Check | undefined {
  const key = sourceUrl(source);
  const value = (Object.hasOwn(cache, key) ? cache[key] : undefined) as Partial<Check> | null | undefined;
  if (!value || !Number.isFinite(value.checkedAt)) return undefined;
  return {
    checkedAt: value.checkedAt!,
    ...(isVersion(value.latest) ? { latest: value.latest } : {}),
    ...(Number.isFinite(value.notifiedAt) ? { notifiedAt: value.notifiedAt! } : {}),
  };
}

/** Merges `change` into the cached check of `source`; false when it was not written. Never throws, and never writes as
 * root, which could leave the user a `~/.portler` they cannot write to. */
export async function saveCheck(source: Source, change: Partial<Check>): Promise<boolean> {
  if (process.getuid?.() === 0) return false;
  const cache = readCache();
  cache[sourceUrl(source)] = { ...readCheck(cache, source), ...change };
  return writeJsonFile(cachePath(), cache).then(
    () => true,
    () => false,
  );
}

/** A release newer than this Portler that the last update check found, read from its cache; it asks no server. */
export function knownNewerRelease(kind: InstallKind = installKind()): string | undefined {
  try {
    const latest = readCheck(readCache(), sourceOf(kind))?.latest;
    return latest !== undefined && isNewer(latest, VERSION) ? latest : undefined;
  } catch {
    return undefined;
  }
}

export function available(latest: string, kind: InstallKind): string {
  return `portler ${latest} is available (you have ${VERSION}). ${selfUpdateRefusal() ?? `Run: ${updateCommandFor(kind)}`}`;
}

const SELF_UPDATE_OFF = 'The admin policy of this machine turns "portler update" off; ask whoever manages it.';

/** What a policy too new to apply says instead of updating: its `updates.self_update: false` holds, and one Portler
 * cannot read refuses too. */
export function newerPolicyRefusal(newer: NewerPolicyError): string | undefined {
  if (newer.selfUpdate === true) return undefined;
  if (newer.selfUpdate === false) return newer.updateMessage ?? SELF_UPDATE_OFF;
  return `The admin policy ${newer.file} is newer than this Portler reads, and its "updates" is not as this Portler reads it (updates.self_update must be true or false), so "portler update" does not replace Portler; ask whoever manages this machine.`;
}

/** What the admin policy says instead of updating, when it turns `portler update` off. A policy set aside as too new
 * still counts here. */
export function selfUpdateRefusal(): string | undefined {
  const newer = newerPolicy();
  if (newer) return newerPolicyRefusal(newer);
  const updates = currentPolicy()?.updates;
  if (updates?.selfUpdate !== false) return undefined;
  return updates.message ?? SELF_UPDATE_OFF;
}

/** Commands people read the output of. Others print for scripts (env, ports, run, render) or run as an entrypoint (start). */
const NOTICE_COMMANDS = new Set(['up', 'down', 'restart', 'ps', 'logs', 'setup', 'clean', 'check', 'init', 'volumes']);

/** Whether an on/off environment variable such as CI is on. */
export function enabled(value: string | undefined): boolean {
  return value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false';
}

/** PORTLER_NO_UPDATE_CHECK or NO_UPDATE_NOTIFIER turns the notice off. */
export function noticeOffByEnv(env: NodeJS.ProcessEnv): boolean {
  return enabled(env.PORTLER_NO_UPDATE_CHECK) || env.NO_UPDATE_NOTIFIER !== undefined;
}

export interface NoticeContext {
  command: string;
  json: boolean;
  exitCode: number;
  env: NodeJS.ProcessEnv;
  /** Both stdout and stderr are terminals. */
  terminal: boolean;
  root: boolean;
  kind: InstallKind;
}

/** False wherever a notice could land in output a script reads, or is unwanted. */
export function noticeAllowed({ command, json, exitCode, env, terminal, root, kind }: NoticeContext): boolean {
  return (
    exitCode === 0 &&
    NOTICE_COMMANDS.has(command) &&
    !json &&
    terminal &&
    !root &&
    (kind === 'binary' || kind === 'npm') &&
    !enabled(env.CI) &&
    !noticeOffByEnv(env)
  );
}

// A time in the future (a clock set back) counts as long ago, so a bad clock cannot silence the check for good.
function due(time: number | undefined, now: number): boolean {
  return time === undefined || time > now || now - time >= DAY_MS;
}

/** The environment of the background check, which runs in another folder: the global folder, the policy and the user
 * config it names as absolute paths, so it reads the same ones as the command that starts it. */
export function backgroundCheckEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env, PORTLER_GLOBAL_DIR: globalPortlerDir() };
  for (const name of ['PORTLER_POLICY_FILE', 'PORTLER_CONFIG']) {
    const value = env[name]?.trim();
    if (value) result[name] = path.resolve(value);
  }
  return result;
}

function startBackgroundCheck(source: Source): void {
  try {
    const self = selfCommand('__update-check', [source]);
    // cwd: the check must not keep the user's folder busy (an unmount) while it runs.
    const env = backgroundCheckEnv(process.env);
    const child = spawn(self.file, self.args, { detached: true, stdio: 'ignore', cwd: os.tmpdir(), env });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // The notice is a nicety: a failed start must not fail the command.
  }
}

/** After a command: tells a person at a terminal about a newer release, from the cache and at most once a day, and
 * refreshes a stale cache in the background. */
export async function updateNotice(command: string, json: boolean, exitCode: number): Promise<void> {
  const kind = installKind();
  const terminal = Boolean(process.stdout.isTTY && process.stderr.isTTY);
  if (!noticeAllowed({ command, json, exitCode, env: process.env, terminal, root: process.getuid?.() === 0, kind })) return;
  // The admin policy turns the notice off, and so its daily lookup. A policy too new to apply already said to update.
  if (newerPolicy() || currentPolicy()?.updates.check === false) return;
  await noticeFromCache(kind);
}

/** The notice and the daily lookup for `kind`, once allowed. `start` runs the lookup. */
export async function noticeFromCache(kind: InstallKind, start: (source: Source) => void = startBackgroundCheck): Promise<void> {
  const source = sourceOf(kind);
  const check = readCheck(readCache(), source);
  const now = Date.now();
  const notify = Boolean(check?.latest && isNewer(check.latest, VERSION) && due(check.notifiedAt, now));
  const lookup = due(check?.checkedAt, now);
  if (!notify && !lookup) return;
  // Claimed first: a cache that cannot be written means no notice and no lookup, not one after every command. The
  // claimed checkedAt also keeps an offline machine at one lookup a day.
  if (!(await saveCheck(source, { ...(notify ? { notifiedAt: now } : {}), ...(lookup ? { checkedAt: now } : {}) }))) return;
  if (notify) process.stderr.write(`[portler] ${available(check!.latest!, kind)}\n`);
  if (lookup) start(source);
}

/** The hidden `__update-check <source>` process: looks up the newest release and caches it. */
export async function runUpdateCheck(source: string | undefined): Promise<void> {
  if (source !== 'github' && source !== 'npm') return;
  try {
    const latest = await latestVersion(source, AbortSignal.timeout(CHECK_TIMEOUT_MS));
    await saveCheck(source, { checkedAt: Date.now(), latest });
  } catch {
    // Offline or blocked: the checkedAt the notice claimed waits a day before the next try.
  }
}
