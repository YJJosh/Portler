/**
 * `runtime:` hands tool installation to mise (https://mise.jdx.dev). Every call passes `--no-config`, so no
 * mise.toml, global config or hook is read: what portler.yml names is all that is installed.
 */
import path from 'node:path';
import { runStreaming } from '../k8s/exec.ts';
import { runCommand } from '../util/exec.ts';
import { isObject } from '../util/guards.ts';
import type { EnvMap } from '../types/index.ts';

export { dockerfileIgnorePath, generatedDockerfilePath, renderDockerfile, renderDockerignore, writeGeneratedDockerfiles } from './dockerfile.ts';

const MISE = 'mise';
const MISE_ARGS = ['--no-config'];

/** What a set of `tool@version` entries adds to a command's environment. */
export interface RuntimeEnv {
  /** Directories mise manages for the tools, in PATH order. */
  paths: string[];
  /** Other variables the tools need, such as GOROOT. */
  env: EnvMap;
}

export interface RuntimeAdvisory {
  tool: string;
  version: string;
  id: string;
  severity?: string;
  summary: string;
  fixed: string[];
  url?: string;
}

export interface RuntimeAudit {
  advisories: RuntimeAdvisory[];
  /** Tools mise has no advisory source for. */
  unchecked: string[];
}

function missingMise(tools: readonly string[]): Error {
  return new Error(
    `runtime ${tools.join(', ')} is installed by mise, but "mise" was not found on PATH. ` +
      'Install mise (https://mise.jdx.dev/installing-mise.html), or remove "runtime" from portler.yml and install the tools yourself.',
  );
}

async function mise(args: string[], tools: readonly string[], signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
  const result = await runCommand(MISE, [...MISE_ARGS, ...args], undefined, signal);
  if (result.code === -1) throw missingMise(tools);
  return result;
}

async function capture(args: string[], tools: readonly string[], signal?: AbortSignal): Promise<string> {
  const result = await mise(args, tools, signal);
  if (result.code !== 0) {
    throw new Error(`mise ${args.join(' ')} failed (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
  }
  return result.stdout;
}

// mise's reason without its trailer lines ("Version: ...", "Run with --verbose ...").
function miseReason(stderr: string): string {
  const line = stderr.split('\n').find((entry) => entry.includes('ERROR'));
  return (line ?? stderr).replace(/^mise\s+ERROR\s+/, '').trim();
}

async function notInstalled(candidates: readonly string[], tools: readonly string[], signal?: AbortSignal): Promise<Array<{ tool: string; reason: string }>> {
  const results = await Promise.all(candidates.map((tool) => mise(['where', tool], tools, signal)));
  return candidates.flatMap((tool, index) => (results[index]!.code === 0 ? [] : [{ tool, reason: miseReason(results[index]!.stderr) }]));
}

async function resolve(tools: readonly string[], signal?: AbortSignal): Promise<RuntimeEnv> {
  const missing = (await notInstalled(tools, tools, signal)).map((entry) => entry.tool);
  if (missing.length > 0) {
    // stderr, like mise's own progress: `portler run` leaves stdout to the task.
    process.stderr.write(`[portler] runtime: installing ${missing.join(', ')} with mise\n`);
    let failed = false;
    try {
      await runStreaming(MISE, [...MISE_ARGS, 'install', ...missing], 'runtime', undefined, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      failed = true;
    }
    // One failing entry fails the whole install while the others still land: ask which are missing, with mise's reason.
    const still = await notInstalled(missing, tools, signal);
    if (still.length > 0 || failed) {
      const reasons = still.map((entry) => `${entry.tool} (${entry.reason})`).join(', ');
      throw new Error(
        `mise could not install ${reasons || missing.join(', ')}. ` +
          'Check the tool name and version: "mise registry" lists the names, "mise ls-remote <tool>" the versions.',
      );
    }
  }

  const paths = (await capture(['env', '--paths', ...tools], tools, signal)).split('\n').filter((line) => line !== '');
  const parsed: unknown = JSON.parse(await capture(['env', '--json', ...tools], tools, signal));
  const env: EnvMap = {};
  if (isObject(parsed)) {
    for (const [key, value] of Object.entries(parsed)) {
      // PATH comes back joined with mise's own inherited PATH; `--paths` is the part the tools add.
      if (key !== 'PATH' && typeof value === 'string') env[key] = value;
    }
  }
  return { paths, env };
}

const resolved = new Map<string, Promise<RuntimeEnv>>();

/** Installs what is missing (downloads show under a `[runtime]` prefix) and returns what the tools add to the environment.
 * One mise run per distinct list in a Portler process. Throws when mise is absent or cannot install an entry. */
export function resolveRuntime(tools: readonly string[], signal?: AbortSignal): Promise<RuntimeEnv> {
  const key = tools.join(' ');
  let pending = resolved.get(key);
  if (!pending) {
    pending = resolve(tools, signal);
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
  return { ...env, ...runtime.env, PATH: [...runtime.paths, ...inherited].join(path.delimiter) };
}

/** `env` with `tools` applied; unchanged without tools. */
export async function withRuntime(env: EnvMap, tools: readonly string[] | undefined, signal?: AbortSignal): Promise<EnvMap> {
  if (!tools?.length) return env;
  return applyRuntime(env, await resolveRuntime(tools, signal));
}

/** `withRuntime` for the commands of one owner (`service "api"`, `top-level setup`), named in the error. */
export async function withOwnerRuntime(env: EnvMap, tools: readonly string[] | undefined, owner: string, signal?: AbortSignal): Promise<EnvMap> {
  try {
    return await withRuntime(env, tools, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`${owner}: ${(error as Error).message}`);
  }
}

function asAdvisory(value: unknown): RuntimeAdvisory | undefined {
  if (!isObject(value) || typeof value.tool !== 'string' || typeof value.version !== 'string' || typeof value.id !== 'string') return undefined;
  return {
    tool: value.tool,
    version: value.version,
    id: value.id,
    ...(typeof value.severity === 'string' ? { severity: value.severity } : {}),
    summary: typeof value.summary === 'string' ? value.summary : '',
    fixed: Array.isArray(value.fixed) ? value.fixed.filter((entry): entry is string => typeof entry === 'string') : [],
    ...(typeof value.url === 'string' ? { url: value.url } : {}),
  };
}

function uncheckedName(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (isObject(value) && typeof value.tool === 'string') return typeof value.version === 'string' ? `${value.tool}@${value.version}` : value.tool;
  return undefined;
}

/** `mise audit`: known advisories for the entries, from OSV.dev. Needs the network; throws when mise is absent or the lookup fails. */
export async function auditRuntime(tools: readonly string[], signal?: AbortSignal): Promise<RuntimeAudit> {
  const result = await mise(['audit', '--json', ...tools], tools, signal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    // Exit 1 with JSON means advisories were found; without JSON the lookup itself failed.
    throw new Error(`mise audit failed (exit ${result.code}): ${miseReason(result.stderr) || result.stdout.trim() || 'no output'}`);
  }
  if (!isObject(parsed) || !Array.isArray(parsed.vulnerabilities)) throw new Error('mise audit printed JSON without a "vulnerabilities" list');
  const advisories = parsed.vulnerabilities.map(asAdvisory).filter((entry): entry is RuntimeAdvisory => entry !== undefined);
  // mise exits 1 for advisories, and also, with empty lists, for an entry it could not resolve.
  if (result.code !== 0 && advisories.length === 0) throw new Error(`mise audit failed (exit ${result.code}): ${miseReason(result.stderr) || 'no reason given'}`);
  return {
    advisories,
    unchecked: (Array.isArray(parsed.unchecked) ? parsed.unchecked : []).map(uncheckedName).filter((entry): entry is string => entry !== undefined),
  };
}
