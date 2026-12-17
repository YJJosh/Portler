/** What `portler exec` reads of a project: its `runtime:` entries and no more, so it writes nothing (no generated
 * secrets) and does not fail on a part of portler.yml it does not use. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseYaml } from '../parse/yaml.ts';
import { pathExists } from '../util/fs.ts';
import { assertMinPortlerVersion, CONFIG_FILE_NAMES } from './loader.ts';
import { applyServicePreset } from './presets.ts';
import { mergeRuntime, normalizeRuntime } from './runtime.ts';
import { isObject, optionalString } from './scalars.ts';

export interface RuntimeProject {
  filePath: string;
  projectDir: string;
  runtime?: string[];
  /** Each service's entries (the top-level ones with its own) and its absolute `cwd`. */
  services: Record<string, { runtime?: string[]; cwd: string }>;
}

async function configIn(dir: string): Promise<string | undefined> {
  for (const name of CONFIG_FILE_NAMES) {
    if (await pathExists(path.join(dir, name))) return path.join(dir, name);
  }
  return undefined;
}

// The home folder and those above it hold no project, but may hold a dotfiles repository's `.git`. The working
// folder is a real path, so the home folder is compared as one too.
async function homeBoundary(): Promise<(dir: string) => boolean> {
  const home = await fs.realpath(os.homedir()).catch(() => path.resolve(os.homedir()));
  return (dir) => {
    const relative = path.relative(dir, home);
    return !relative.startsWith('..') && !path.isAbsolute(relative);
  };
}

/** The portler.yml of the current folder or the nearest one above it, up to the git checkout root; the rule and why
 * are in docs/reference/cli/exec.md ("From a subfolder"). Throws when there is none. */
export async function findRuntimeProject(startDir: string): Promise<string> {
  const start = path.resolve(startDir);
  const atOrAboveHome = await homeBoundary();
  const own = atOrAboveHome(start) ? undefined : await configIn(start);
  if (own) return own;
  let checkoutRoot: string | undefined;
  for (let dir = start; dir !== path.dirname(dir) && !atOrAboveHome(dir); dir = path.dirname(dir)) {
    if (await pathExists(path.join(dir, '.git'))) {
      checkoutRoot = dir;
      break;
    }
  }
  for (let dir = path.dirname(start); checkoutRoot !== undefined && dir.length >= checkoutRoot.length; dir = path.dirname(dir)) {
    const found = await configIn(dir);
    if (found) return found;
    if (dir === checkoutRoot) break;
  }
  const searched = checkoutRoot && checkoutRoot !== start ? ` or a folder above it up to the git checkout root ${checkoutRoot}` : '';
  throw new Error(`could not find portler.yml in ${start}${searched}; name one with --file <path>`);
}

function pick(map: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(map, key)).map((key) => [key, map[key]]));
}

/** The `runtime:` entries of the portler.yml at `filePath`, with presets applied as `loadConfig` applies them. Only
 * `service`'s preset must load: another service's that fails gets no entries of its own, as it only feeds hints. */
export async function loadRuntimeConfig(filePath: string, projectDir: string, service?: string): Promise<RuntimeProject> {
  const root = parseYaml(await fs.readFile(filePath, 'utf8'), path.basename(filePath));
  assertMinPortlerVersion(root.min_portler_version, path.basename(filePath));
  const runtime = normalizeRuntime(root.runtime, 'runtime');
  if (!isObject(root.services)) throw new Error(`${path.basename(filePath)} must contain a top-level "services:" mapping with at least one service`);
  const services: RuntimeProject['services'] = Object.create(null);
  for (const [name, written] of Object.entries(root.services)) {
    if (!isObject(written)) throw new Error(`services.${name} must be an object`);
    // Only the keys exec reads, so a mistake in another key does not stop it, also when a preset layers it.
    const own = pick(written, ['use', 'runtime', 'cwd']);
    const layered = name === service ? await applyServicePreset(own, name, projectDir) : await applyServicePreset(own, name, projectDir).catch(() => undefined);
    if (!layered) continue;
    const entries = mergeRuntime(runtime, normalizeRuntime(layered.runtime, `services.${name}.runtime`));
    const cwd = path.resolve(projectDir, optionalString(layered.cwd, `services.${name}.cwd`) ?? '.');
    services[name] = { ...(entries ? { runtime: entries } : {}), cwd };
  }
  return { filePath, projectDir, ...(runtime?.length ? { runtime } : {}), services };
}
