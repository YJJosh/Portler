/**
 * `runtime:` installs a service's tools itself: each tool's versions and checksums come from its own project
 * (nodejs.org, go.dev; see tools.ts), the download is checked against them, and it is unpacked into a cache all
 * projects share (store.ts). No other program is needed or run.
 */
import path from 'node:path';
import { hostTarget } from './platform.ts';
import { installedMatch, installDir, installRelease, planVersion, type Plan } from './store.ts';
import type { EnvMap } from '../types/index.ts';

export { dockerfileIgnorePath, generatedDockerfilePath, renderDockerfile, renderDockerignore, writeGeneratedDockerfiles } from './dockerfile.ts';
export { auditRuntime, type RuntimeAdvisory, type RuntimeAudit } from './audit.ts';

/** What a set of `tool@version` entries adds to a command's environment. */
export interface RuntimeEnv {
  /** The tools' folders, in PATH order. */
  paths: string[];
  /** Variables that replace the env's, such as GOROOT. */
  env: EnvMap;
  /** Variables set only when the env has none, such as GOTOOLCHAIN. */
  defaults?: EnvMap;
}

/** `['node', '24']` for `node@24`. */
export function splitEntry(entry: string): [string, string] {
  const at = entry.lastIndexOf('@');
  return [entry.slice(0, at), entry.slice(at + 1)];
}

function log(message: string): void {
  process.stderr.write(`[portler] runtime: ${message}\n`);
}

/** The folder of an installed `entry` for this machine, downloading it when missing. */
async function ensureInstalled(entry: string, signal?: AbortSignal): Promise<Plan> {
  const [tool, selector] = splitEntry(entry);
  const target = hostTarget();
  const plan = await planVersion(tool, selector, target, signal);
  if (plan.installed || !plan.release) return plan;
  try {
    await installRelease(plan.tool, plan.release, target, signal);
    return { ...plan, installed: true };
  } catch (error) {
    if (signal?.aborted) throw error;
    const reason = `could not install ${plan.tool.name} ${plan.version} for ${entry}: ${(error as Error).message}`;
    // Offline with an index from earlier today: an older install that matches still runs.
    const older = await installedMatch(plan.tool.name, selector, target);
    if (older === undefined) throw new Error(reason);
    log(`${reason}; using the installed ${plan.tool.name} ${older}`);
    return { ...plan, version: older, dir: installDir(plan.tool.name, older, target), installed: true };
  }
}

async function resolve(entries: readonly string[], signal?: AbortSignal): Promise<RuntimeEnv> {
  const result: RuntimeEnv = { paths: [], env: {}, defaults: {} };
  for (const entry of entries) {
    const plan = await ensureInstalled(entry, signal);
    const env = plan.tool.env(plan.dir);
    result.paths.push(...env.paths);
    Object.assign(result.env, env.env);
    Object.assign(result.defaults!, env.defaults);
  }
  return result;
}

const resolved = new Map<string, Promise<RuntimeEnv>>();

/** Installs what is missing and returns what the tools add to the environment. Once per distinct list in a Portler
 * process. Throws when an entry cannot be resolved or installed. */
export function resolveRuntime(entries: readonly string[], signal?: AbortSignal): Promise<RuntimeEnv> {
  const key = entries.join(' ');
  let pending = resolved.get(key);
  if (!pending) {
    pending = resolve(entries, signal);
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

/** `env` with `entries` applied; unchanged without entries. */
export async function withRuntime(env: EnvMap, entries: readonly string[] | undefined, signal?: AbortSignal): Promise<EnvMap> {
  if (!entries?.length) return env;
  return applyRuntime(env, await resolveRuntime(entries, signal));
}

/** `withRuntime` for the commands of one owner (`service "api"`, `top-level setup`), named in the error. */
export async function withOwnerRuntime(env: EnvMap, entries: readonly string[] | undefined, owner: string, signal?: AbortSignal): Promise<EnvMap> {
  try {
    return await withRuntime(env, entries, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`${owner}: ${(error as Error).message}`);
  }
}

