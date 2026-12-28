// The `projects:` block: names for neighbour projects, which have a portler.yml of their own.
import { readsNeighbour } from '../env/resolve.ts';
import { mergeEnvMaps, suppliedEntry } from './env-spec.ts';
import { isObject } from './scalars.ts';
import type { NeighbourProject, PortlerConfig, UnknownMap } from '../types/index.ts';

const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

export function normalizeProjects(value: unknown): Record<string, NeighbourProject> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw new Error('projects must be a mapping of name: path, such as "api: ../api"');
  const output = Object.create(null) as Record<string, NeighbourProject>;
  for (const [name, path] of Object.entries(value)) {
    if (!PROJECT_NAME.test(name)) throw new Error(`projects.${name}: project names use letters, digits, "_" or "-", starting with a letter or digit`);
    // The same file must work on every machine: no absolute path, home folder, Windows drive or repository URL.
    if (typeof path !== 'string' || path.trim() === '' || /^[/~]|[\\:]/.test(path)) {
      throw new Error(
        `projects.${name} must be the path of the other project's folder, relative to this one and with "/" between folders, such as ../${name}` +
          (typeof path === 'string' && path.includes(':') && !/^[A-Za-z]:/.test(path) ? '; a repository URL does not belong in portler.yml' : ''),
      );
    }
    output[name] = { path };
  }
  return output;
}

/** For what does not run as a development process here: the shell or a use_env file must supply each value read from a neighbour.
 * Under --prod requiredEnvKeys asks for them. */
export function withSuppliedNeighbours(config: PortlerConfig): PortlerConfig {
  if (!config.projects || config.production) return config;
  // Over the merged entry: a service can replace a top-level value, or change only its `required`.
  const supplied = (env: UnknownMap): UnknownMap => Object.fromEntries(
    Object.entries(mergeEnvMaps(config.env, env)).filter(([, entry]) => readsNeighbour(config, entry)).map(([key, entry]) => [key, suppliedEntry(entry)]),
  );
  return {
    ...config,
    services: Object.fromEntries(Object.entries(config.services).map(([name, service]) => [name, { ...service, env: { ...service.env, ...supplied(service.env) } }])),
  };
}
