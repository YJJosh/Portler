import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../parse/yaml.ts';
import { standalone } from '../standalone.ts';
import { UnknownConfigError } from '../update/hint.ts';
import { isObject } from '../util/guards.ts';
import { didYouMean } from '../util/suggest.ts';
import { BUILD_KEYS, DOCKER_KEYS } from './docker.ts';
import { mergeEnvMaps, normalizeEnvSpecs, SPEC_KEYS } from './env-spec.ts';
import { HEALTHCHECK_KEYS } from './healthcheck.ts';
import { assertNoClusterKeys, K8S_KEYS, K8S_VOLUME_KEYS } from './k8s.ts';
import { assertKnownKeys, SERVICE_KEYS } from './keys.ts';
import { SERVICE_PROD_KEYS, SETUP_STEP_KEYS } from './production.ts';
import { normalizeEnvObject } from './scalars.ts';
import type { UnknownMap } from '../types/index.ts';

/** `presets/` at the package root: two levels up from src/, three from dist/src/. */
export function builtInPresetDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, '../../presets'), path.resolve(here, '../../../presets')];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

export function builtInPresetNames(): string[] {
  // The binary never looks on disk: next to ~/.local/bin/portler, ../presets is whatever happens to be there.
  if (standalone) return Object.keys(standalone.presets).sort();
  try {
    return readdirSync(builtInPresetDir())
      .filter((file) => file.endsWith('.yml'))
      .map((file) => file.slice(0, -'.yml'.length))
      .sort();
  } catch {
    return [];
  }
}

function isPresetPath(use: string): boolean {
  return use.includes('/') || /\.ya?ml$/.test(use);
}

// `postgres@16` and `./db.yml@2` name a version; an `@` in a path's file part (`./db@2.yml`, `../@scope/db.yml`) does not.
function parseUse(value: string): { use: string; version?: string } {
  const at = value.lastIndexOf('@');
  if (at <= 0) return { use: value };
  const suffix = value.slice(at + 1);
  if (suffix.includes('/') || /\.ya?ml$/.test(suffix)) return { use: value };
  return { use: value.slice(0, at), version: suffix };
}

// Only `${self.name}` and `${version}`: they are known before the service exists (e.g. in an image or volume name).
function substitutePresetValues(value: unknown, values: Record<string, string>): unknown {
  if (typeof value === 'string') {
    // A replacer function, so a "$&" in a value is not a replacement pattern.
    return Object.entries(values).reduce((text, [name, replacement]) => text.replaceAll(`\${${name}}`, () => replacement), value);
  }
  if (Array.isArray(value)) return value.map((item) => substitutePresetValues(item, values));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitutePresetValues(item, values)]));
  return value;
}

function usesVersionPlaceholder(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('${version}');
  if (Array.isArray(value)) return value.some((item) => usesVersionPlaceholder(item));
  if (isObject(value)) return Object.entries(value).some(([key, item]) => key.includes('${version}') || usesVersionPlaceholder(item));
  return false;
}

// A preset with `versions:` never picks one itself: a moving default could stop a volume
// from opening (Postgres) or upgrade it irreversibly (MySQL, Redis).
function applyPresetVersion(preset: UnknownMap, use: string, version: string | undefined, field: string): { keys: UnknownMap; override: UnknownMap; values: Record<string, string> } {
  const { versions, ...keys } = preset;
  if (versions === undefined) {
    if (version !== undefined) throw new Error(`${field}: preset "${use}" has no versions, so "@${version}" means nothing. Use "${use}".`);
    // A literal ${version} would leak into the image or env and fail far from its cause.
    if (usesVersionPlaceholder(keys)) {
      throw new Error(`${field}: preset "${use}" uses \${version} but lists no versions. Add a "versions:" mapping to the preset, or remove the placeholder.`);
    }
    return { keys, override: {}, values: {} };
  }
  if (!isObject(versions) || Object.keys(versions).length === 0) throw new Error(`${field}: preset "${use}" must list its versions as a mapping of version: service keys`);
  const known = Object.keys(versions).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  if (version === undefined) {
    throw new Error(
      `${field}: preset "${use}" needs a version, for example "${use}@${known[0]}". Versions: ${known.join(', ')}. ` +
        'Portler does not pick one, because a data volume may not open with a different version.',
    );
  }
  if (!Object.hasOwn(versions, version)) {
    // A newer Portler may list more versions of its own presets; a file preset is the project's.
    throw new (isPresetPath(use) ? Error : UnknownConfigError)(
      `${field}: preset "${use}" has no version "${version}". Versions: ${known.join(', ')}. ` +
        'For another version, keep a listed one here and set image: and volumes: on the service yourself.',
    );
  }
  const override = versions[version] ?? {};
  if (!isObject(override)) throw new Error(`${field}: version "${version}" of preset "${use}" must be a mapping of service keys`);
  return { keys, override, values: { version } };
}

async function readPreset(
  use: string,
  version: string | undefined,
  serviceName: string,
  projectDir: string,
  allowFilePresets = true,
): Promise<{ keys: UnknownMap; override: UnknownMap }> {
  const field = `services.${serviceName}.use`;
  let filePath: string;
  let embedded: string | undefined;
  if (isPresetPath(use)) {
    if (!allowFilePresets) {
      throw new Error(`${field}: file preset "${use}" is not allowed in a hash-verified release: portler.sha256 covers portler.yml, not the files it points to (only built-in presets are self-contained)`);
    }
    filePath = path.resolve(projectDir, use);
  } else {
    const names = builtInPresetNames();
    if (!names.includes(use)) {
      const suggestion = didYouMean(use, names);
      throw new UnknownConfigError(
        `${field}: there is no built-in preset "${use}"${suggestion}. Built-in presets: ${names.join(', ') || '(none)'}. ` +
          'A path such as ./presets/db.yml uses a file of your own.',
        { typo: suggestion !== '' },
      );
    }
    embedded = standalone?.presets[use];
    filePath = embedded === undefined ? path.join(builtInPresetDir(), `${use}.yml`) : `presets/${use}.yml`;
  }

  let text: string;
  try {
    text = embedded ?? (await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`${field}: cannot read preset file ${filePath}: ${(error as Error).message}. Paths are relative to the project root (${projectDir}).`);
  }
  const preset = parseYaml(text, path.basename(filePath));
  if (!isObject(preset)) throw new Error(`${field}: preset ${filePath} must be a mapping of service keys`);
  const source = ` in preset ${use} (${field})`;
  assertKnownKeys(preset, [...SERVICE_KEYS, 'versions'], '', { source });
  assertNestedKeys(preset, '', source);
  const { keys, override, values } = applyPresetVersion(preset, use, version, field);
  for (const [name, keysOfVersion] of Object.entries(isObject(preset.versions) ? preset.versions : {})) {
    if (!isObject(keysOfVersion)) continue;
    assertKnownKeys(keysOfVersion, SERVICE_KEYS, `versions.${name}.`, { source });
    assertNestedKeys(keysOfVersion, `versions.${name}.`, source);
  }
  if (keys.use !== undefined || override.use !== undefined) throw new Error(`${field}: preset ${filePath} sets "use", but a preset cannot use another preset`);
  const placeholders = { ...values, 'self.name': serviceName };
  return {
    keys: substitutePresetValues(keys, placeholders) as UnknownMap,
    override: substitutePresetValues(override, placeholders) as UnknownMap,
  };
}

// Every layer, also a version not in use or a block the service replaces, so a typo names the preset file.
function assertNestedKeys(layer: UnknownMap, field: string, source: string): void {
  const block = (value: unknown, allowed: readonly string[], name: string, notes = true): void => {
    if (isObject(value)) assertKnownKeys(value, allowed, `${field}${name}.`, { notes, source });
  };
  const entries = (value: unknown, name: string): void => {
    if (isObject(value)) for (const [key, entry] of Object.entries(value)) block(entry, SPEC_KEYS, `${name}.${key}`, false);
  };
  const steps = (value: unknown, name: string): void => {
    if (Array.isArray(value)) value.forEach((step, index) => block(step, SETUP_STEP_KEYS, `${name}[${index}]`, false));
    else block(value, SETUP_STEP_KEYS, name, false);
  };
  block(layer.healthcheck, HEALTHCHECK_KEYS, 'healthcheck');
  block(layer.ready, HEALTHCHECK_KEYS, 'ready');
  block(layer.build, BUILD_KEYS, 'build');
  if (isObject(layer.docker)) block(layer.docker.build, BUILD_KEYS, 'docker.build');
  block(layer.docker, DOCKER_KEYS, 'docker');
  if (isObject(layer.k8s)) assertNoClusterKeys(layer.k8s, `${field}k8s`, source);
  block(layer.k8s, K8S_KEYS, 'k8s');
  for (const [owner, name] of [[layer, ''], [layer.docker, 'docker.'], [layer.k8s, 'k8s.']] as const) {
    if (isObject(owner)) entries(owner.env ?? owner.environment, `${name}env`);
  }
  if (isObject(layer.k8s)) block(layer.k8s.volume, K8S_VOLUME_KEYS, 'k8s.volume');
  const dependencies = layer.depends_on ?? layer.dependsOn;
  if (isObject(dependencies)) for (const [name, dependency] of Object.entries(dependencies)) block(dependency, ['condition'], `depends_on.${name}`);
  steps(layer.setup, 'setup');
  block(layer.prod, SERVICE_PROD_KEYS, 'prod', false);
  if (isObject(layer.prod)) {
    steps(layer.prod.setup, 'prod.setup');
    entries(layer.prod.env, 'prod.env');
  }
}

function readEnvLayer(keys: UnknownMap, label: string): UnknownMap {
  return normalizeEnvSpecs(normalizeEnvObject(keys.env ?? keys.environment, `${label}env/environment`), `${label}env`);
}

// Upper keys replace lower ones, except `env` and `exports`, which merge key by key; a plain
// env value keeps the lower entry's `secret` and `description`.
function layerServiceKeys(lower: UnknownMap, upper: UnknownMap, lowerLabel: string, upperLabel: string): UnknownMap {
  const merged: UnknownMap = { ...lower, ...upper };
  delete merged.environment;
  merged.env = mergeEnvMaps(readEnvLayer(lower, lowerLabel), readEnvLayer(upper, upperLabel));

  if (lower.exports !== undefined || upper.exports !== undefined) {
    for (const [keys, label] of [[lower, lowerLabel], [upper, upperLabel]] as const) {
      if (keys.exports !== undefined && keys.exports !== null && !isObject(keys.exports)) throw new Error(`${label}exports must be a mapping of name: template`);
    }
    merged.exports = { ...(lower.exports as UnknownMap | undefined), ...(upper.exports as UnknownMap | undefined) };
  }
  return merged;
}

/** A service with `use:` layers the preset's keys, then the version's, then its own. */
export async function applyServicePreset(
  rawService: UnknownMap,
  serviceName: string,
  projectDir: string,
  options: { allowFilePresets?: boolean } = {},
): Promise<UnknownMap> {
  const use = rawService.use;
  if (use === undefined || use === null) return rawService;
  if (typeof use !== 'string' || use.trim() === '') throw new Error(`services.${serviceName}.use must be a preset name or a path to a preset file`);
  const own = Object.fromEntries(Object.entries(rawService).filter(([key]) => key !== 'use'));

  const { use: target, version } = parseUse(use);
  const { keys, override } = await readPreset(target, version, serviceName, projectDir, options.allowFilePresets ?? true);
  // Labels carry their own separator: "preset ./db.yml@2.env" would read as a file name.
  const preset = layerServiceKeys(keys, override, `preset ${target} `, `preset ${use} `);
  return layerServiceKeys(preset, own, `preset ${use} `, `services.${serviceName}.`);
}

