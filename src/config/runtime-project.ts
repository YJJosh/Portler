/** What `portler exec` reads of a project: its `runtime:` entries and no more, so it writes nothing (no generated
 * secrets) and does not fail on a part of portler.yml it does not use. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseYaml } from '../parse/yaml.ts';
import { findConfigUpward } from './find.ts';
import { servicesOf } from './loader.ts';
import { checkPortlerVersion, loadUnderNotice } from './portler-version.ts';
import { applyServicePreset } from './presets.ts';
import { mergeRuntime, normalizeRuntime } from './runtime.ts';
import { isObject, optionalString } from './scalars.ts';
import type { UnknownMap } from '../types/index.ts';

export interface RuntimeProject {
  filePath: string;
  projectDir: string;
  runtime?: string[];
  /** Every service portler.yml names, also one left out of `services` as it failed to load. */
  serviceNames: string[];
  /** Each service's entries (the top-level ones with its own) and its absolute `cwd`. */
  services: Record<string, { runtime?: string[]; cwd: string }>;
}

/** The portler.yml of the current folder or the nearest one above it, up to the git checkout root; the rule and why
 * are in docs/reference/cli/exec.md ("From a subfolder"). Throws when there is none. */
export async function findRuntimeProject(startDir: string): Promise<string> {
  const start = path.resolve(startDir);
  const { file, checkoutRoot } = await findConfigUpward(start);
  if (file) return file;
  const searched = checkoutRoot && checkoutRoot !== start ? ` or a folder above it up to the git checkout root ${checkoutRoot}` : '';
  throw new Error(`could not find portler.yml in ${start}${searched}; name one with --file <path>`);
}

function pick(map: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(map, key)).map((key) => [key, map[key]]));
}

/** The `runtime:` entries of the portler.yml at `filePath`, with presets applied as `loadConfig` applies them. Only
 * `service` must load: another service that fails is left out, as it only feeds hints. */
export async function loadRuntimeConfig(filePath: string, projectDir: string, service?: string): Promise<RuntimeProject> {
  const root = parseYaml(await fs.readFile(filePath, 'utf8'), path.basename(filePath));
  return loadUnderNotice(checkPortlerVersion(root, path.basename(filePath)), filePath, () => runtimeOf(root, filePath, projectDir, service));
}

async function runtimeOf(root: UnknownMap, filePath: string, projectDir: string, service: string | undefined): Promise<RuntimeProject> {
  const runtime = normalizeRuntime(root.runtime, 'runtime');
  const writtenServices = servicesOf(root, path.basename(filePath));
  const services: RuntimeProject['services'] = Object.create(null);
  const load = async (name: string, written: unknown): Promise<RuntimeProject['services'][string]> => {
    if (!isObject(written)) throw new Error(`services.${name} must be an object`);
    // Only the keys exec reads, so a mistake in another key does not stop it, also when a preset layers it.
    const layered = await applyServicePreset(pick(written, ['use', 'runtime', 'cwd']), name, projectDir);
    const entries = mergeRuntime(runtime, normalizeRuntime(layered.runtime, `services.${name}.runtime`));
    const cwd = path.resolve(projectDir, optionalString(layered.cwd, `services.${name}.cwd`) ?? '.');
    return { ...(entries ? { runtime: entries } : {}), cwd };
  };
  for (const [name, entry] of Object.entries(writtenServices)) {
    const loaded = name === service ? await load(name, entry) : await load(name, entry).catch(() => undefined);
    if (loaded) services[name] = loaded;
  }
  return { filePath, projectDir, ...(runtime?.length ? { runtime } : {}), serviceNames: Object.keys(writtenServices), services };
}
