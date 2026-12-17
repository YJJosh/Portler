/**
 * `runtime:` installs a service's tools itself: each tool's versions and checksums come from its own project
 * (nodejs.org, go.dev; see tools.ts), the download is checked against them, and it is unpacked (archive.ts) into a
 * cache all projects share (store.ts). No other program is needed or run.
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { UnreachableError } from './http.ts';
import { hostTarget } from './platform.ts';
import { lockedPlan, projectLock, type RuntimeLock } from './lock.ts';
import { assertElixirFits } from './elixir-fit.ts';
import { changedBins, installedMatch, installDir, installRelease, log, planVersion, type Plan } from './store.ts';
import { InstallerError } from './tool.ts';
import { splitEntry } from './tools.ts';
import { UserConfigError } from '../net/settings.ts';
import type { EnvMap } from '../types/index.ts';
import { printable } from '../util/terminal.ts';

export { dockerfileIgnorePath, generatedDockerfilePath, renderDockerBuild, renderDockerfile, renderDockerignore, resolveGeneratedRuntimes, writeGeneratedDockerfiles } from './dockerfile.ts';
export { auditRuntime, type RuntimeAdvisory, type RuntimeAudit } from './audit.ts';
export { projectLock, type RuntimeLock } from './lock.ts';

/** What a set of `tool@version` entries adds to a command's environment. */
export interface RuntimeEnv {
  /** The tools' folders, in PATH order. */
  paths: string[];
  /** Variables that replace the env's, such as GOROOT. */
  env: EnvMap;
  /** Variables set only when the env has none, such as GOTOOLCHAIN. */
  defaults?: EnvMap;
}


/** The folder of an installed `entry` for this machine, downloading it when missing; exactly what `lock` names when
 * there is one. */
async function ensureInstalled(entry: string, lock: RuntimeLock | undefined, signal?: AbortSignal): Promise<Plan> {
  const [tool, selector] = splitEntry(entry);
  const target = hostTarget();
  if (lock) {
    const plan = await lockedPlan(entry, lock, target, signal);
    if (plan.installed) return plan;
    await installRelease(plan.tool, plan.release!, target, signal);
    // Another process may have installed the version first, from another download.
    return lockedPlan(entry, lock, target, signal);
  }
  const plan = await planVersion(tool, selector, target, signal);
  if (plan.installed || !plan.release) return plan;
  try {
    await installRelease(plan.tool, plan.release, target, signal);
    return { ...plan, installed: true };
  } catch (error) {
    if (signal?.aborted) throw error;
    const reason = error instanceof InstallerError ? error.message : `could not install ${plan.tool.name} ${plan.version} for ${entry}: ${(error as Error).message}`;
    // Offline with an index from earlier today, an older install that matches still runs; a download that failed
    // its checks does not quietly turn into an older version.
    const unreachable = error instanceof UnreachableError || (error instanceof InstallerError && error.cause instanceof UnreachableError);
    const older = unreachable ? await installedMatch(plan.tool, selector, target) : undefined;
    if (older === undefined) throw error instanceof InstallerError ? error : new Error(reason);
    log(`${reason}; using the installed ${plan.tool.name} ${older}`);
    return { ...plan, version: older, dir: installDir(plan.tool.name, older, target), installed: true };
  }
}

// A relative or empty entry (`tools/bin`) counts from the command's own folder, which this check does not know: it may
// hold `bin`, so it counts as found.
function onPath(bin: string, searchPath: string): boolean {
  return searchPath.split(path.delimiter).some((dir) => {
    if (!path.isAbsolute(dir)) return true;
    try {
      accessSync(path.join(dir, bin), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** Throws when an Elixir entry has no Erlang to run on: no `erlang` entry and no `erl` on `searchPath`, the PATH the
 * command gets (a project may set it in `.env` or `env:`). */
export function assertErlangForElixir(entries: readonly string[], searchPath: string): void {
  const elixir = entries.find((entry) => splitEntry(entry)[0] === 'elixir');
  // A mise: entry may bring Erlang (mise:erlang@28): only a run can tell.
  if (elixir && !entries.some((entry) => splitEntry(entry)[0] === 'erlang' || entry.startsWith('mise:')) && !onPath('erl', searchPath)) {
    throw new Error(`${elixir} runs on Erlang, and this machine has no erl on PATH: list erlang@<version> next to it`);
  }
}

async function resolve(entries: readonly string[], lock: RuntimeLock | undefined, signal?: AbortSignal): Promise<RuntimeEnv> {
  const result: RuntimeEnv = { paths: [], env: {}, defaults: {} };
  const versions = new Map<string, string>();
  for (const entry of entries) {
    const plan = await ensureInstalled(entry, lock, signal);
    await noteChangedInstall(plan);
    versions.set(plan.tool.name, plan.version);
    const home = plan.tool.home?.(plan.dir) ?? plan.dir;
    await plan.tool.prepare?.(home, hostTarget());
    const env = plan.tool.env(home);
    result.paths.push(...env.paths);
    Object.assign(result.env, env.env);
    Object.assign(result.defaults!, env.defaults);
  }
  await assertElixirFits(entries, versions, signal);
  return result;
}

const resolved = new Map<string, Promise<RuntimeEnv>>();
const noted = new Set<string>();

/** Warns once per install whose programs a self-update (`bun upgrade`, `deno upgrade`) replaced: every project that
 * uses this version runs the changed one, also with a lock. */
async function noteChangedInstall(plan: Plan): Promise<void> {
  if (noted.has(plan.dir)) return;
  const changed = await changedBins(plan.tool, plan.dir);
  // Two lists resolved at once can both get here.
  if (changed.length === 0 || noted.has(plan.dir)) return;
  noted.add(plan.dir);
  log(
    `warning: ${plan.tool.name} ${plan.version} in ${plan.dir} is not what Portler installed: ${changed.join(', ')} changed, maybe by a self-update. ` +
      `Every project with this version runs the changed one; remove that folder to install ${plan.version} again, or change runtime: to use another version`,
  );
}

/** Installs what is missing and returns what the tools add to the environment. Once per distinct list and lock in a
 * Portler process. Throws when an entry cannot be resolved or installed. */
export function resolveRuntime(entries: readonly string[], lock: RuntimeLock | undefined, signal?: AbortSignal): Promise<RuntimeEnv> {
  const key = `${lock?.file ?? ''}\n${entries.join(' ')}`;
  let pending = resolved.get(key);
  if (!pending) {
    pending = resolve(entries, lock, signal);
    resolved.set(key, pending);
    // A failed or cancelled run is not kept: the next caller tries again.
    pending.catch(() => resolved.delete(key));
  }
  return pending;
}

/** The env with the tools first on PATH, so they win over what the shell already has; their other variables replace the env's. */
export function applyRuntime(env: EnvMap, runtime: RuntimeEnv | undefined): EnvMap {
  if (!runtime) return env;
  const inherited = env.PATH === undefined || env.PATH === '' ? [] : [env.PATH];
  return { ...runtime.defaults, ...env, ...runtime.env, PATH: [...runtime.paths, ...inherited].join(path.delimiter) };
}

/** `env` with `entries` applied, as the lock of the project whose config is `project.filePath` names them when it
 * has one; unchanged without entries. */
export async function withRuntime(env: EnvMap, entries: readonly string[] | undefined, project: { filePath: string }, signal?: AbortSignal): Promise<EnvMap> {
  if (!entries?.length) return env;
  // Before anything is downloaded. An env without PATH only prepares the tools; the command's own env is checked later.
  if (env.PATH !== undefined) assertErlangForElixir(entries, env.PATH);
  return applyRuntime(env, await resolveRuntime(entries, await projectLock(project), signal));
}

/** `withRuntime` for the commands of one owner (`service "api"`, `top-level setup`), named in the error. */
export async function withOwnerRuntime(
  env: EnvMap,
  entries: readonly string[] | undefined,
  owner: string,
  project: { filePath: string },
  signal?: AbortSignal,
): Promise<EnvMap> {
  let result: EnvMap;
  try {
    result = await withRuntime(env, entries, project, signal);
  } catch (error) {
    if (signal?.aborted || error instanceof UserConfigError) throw error;
    throw new Error(`${owner}: ${(error as Error).message}`);
  }
  // A caller that only installs passes an env without PATH; the run that follows has the env to judge by.
  if (env.PATH !== undefined) await noteMissingJava(entries, owner, result);
  return result;
}

const notedJava = new Set<string>();

/** Maven and Gradle without a `java` entry run on the shell's Java; without one, only their own JAVA_HOME error would say so. */
async function noteMissingJava(entries: readonly string[] | undefined, owner: string, env: EnvMap): Promise<void> {
  const tools = (entries ?? []).map((entry) => splitEntry(entry)[0]);
  const needs = tools.filter((tool) => tool === 'maven' || tool === 'gradle');
  if (needs.length === 0 || tools.includes('java') || notedJava.has(owner)) return;
  if ((env.JAVA_HOME ?? '') !== '' || (await hasJava(env.PATH ?? ''))) return;
  notedJava.add(owner);
  process.stderr.write(`[portler] warning: ${printable(owner)}: ${needs.join(' and ')} ${needs.length === 1 ? 'needs' : 'need'} Java and ${needs.length === 1 ? 'finds' : 'find'} none: add java@<version> to runtime:, or set JAVA_HOME\n`);
}

async function hasJava(searchPath: string): Promise<boolean> {
  for (const dir of searchPath.split(path.delimiter).filter((part) => part !== '')) {
    const file = path.join(dir, 'java');
    if (!(await fs.access(file, fsConstants.X_OK).then(() => true, () => false))) continue;
    // macOS's /usr/bin/java is a stub that only finds an installed JDK, as java_home does.
    if (process.platform !== 'darwin' || file !== '/usr/bin/java') return true;
    return new Promise((resolve) => execFile('/usr/libexec/java_home', (error) => resolve(!error)));
  }
  return false;
}

