import { UnknownConfigError } from '../update/hint.ts';
import { didYouMean } from '../util/suggest.ts';
import type { UnknownMap } from '../types/index.ts';

/** The keys portler.yml may use; `x-` keys are free for the user's own notes. schema/portler.schema.json lists the same. */
export const TOP_LEVEL_KEYS = [
  'docker_network', 'env', 'env_file', 'host', 'k8s_namespace', 'min_portler_version', 'name', 'port_end', 'port_range',
  'port_start', 'prefer_declared_port', 'prod', 'projects', 'protocol', 'proxy', 'runtime', 'services', 'setup', 'tasks', 'url_host',
  'use_env', 'version', 'worktrees',
] as const;
export const SERVICE_KEYS = [
  'build', 'command', 'containerName', 'container_name', 'cwd', 'dependsOn', 'depends_on', 'docker', 'dockerfile',
  'end_of_life', 'env', 'environment', 'exports', 'healthcheck', 'host', 'image', 'k8s', 'port', 'portEnv', 'port_env',
  'prefer_declared_port', 'prod', 'protocol', 'ready', 'runtime', 'setup', 'share', 'transport', 'type', 'url_host', 'use',
  'volumes',
] as const;

// A typo as close to `depends_on` as to its camelCase alias `dependsOn` is told the name the docs use.
function documentedFirst(keys: readonly string[]): string[] {
  return [...keys].sort((left, right) => Number(/[A-Z]/.test(left)) - Number(/[A-Z]/.test(right)));
}

/**
 * Throws an UnknownConfigError for the first key of `value` not in `allowed`, naming it as `${field}${key}`. `x-`
 * keys pass unless `notes` is false; `source` follows the key's name, e.g. " in preset ./db.yml".
 */
export function assertKnownKeys(
  value: UnknownMap,
  allowed: readonly string[],
  field: string,
  { notes = true, source = '' }: { notes?: boolean; source?: string } = {},
): void {
  for (const key of Object.keys(value)) {
    if ((notes && key.startsWith('x-')) || allowed.includes(key)) continue;
    const suggestion = didYouMean(key, documentedFirst(allowed));
    throw new UnknownConfigError(
      `unknown key "${field}${key}"${source}${suggestion}; allowed keys: ${allowed.join(', ')}` + (notes ? ' (or x-<anything> for notes)' : ''),
      { typo: suggestion !== '' },
    );
  }
}
