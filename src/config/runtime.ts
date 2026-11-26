import { generatedDockerfilePath } from '../runtime/dockerfile.ts';
import { defaultDockerContainer, defaultDockerImage } from './naming.ts';
import type { DockerConfig, PortlerConfig, ServiceConfig } from '../types/index.ts';

// Both parts go onto mise's command line and into a generated Dockerfile, so they stay to characters
// that need no quoting there; a leading letter or digit keeps an entry from reading as an option.
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]*$/;
const TOOL_VERSION = /^[A-Za-z0-9][A-Za-z0-9_.+/-]*$/;

/** `node` for `node@24`; the last `@` splits, so `npm:@scope/tool@1` keeps its scope. */
export function runtimeToolName(entry: string): string {
  return entry.slice(0, entry.lastIndexOf('@'));
}

/** `runtime` is `tool@version` or a list of them; the names and versions are mise's. */
export function normalizeRuntime(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string')) {
    throw new Error(`${name} must be a tool with its version, such as node@24, or a list of them`);
  }
  const seen = new Set<string>();
  for (const entry of list as string[]) {
    const at = entry.lastIndexOf('@');
    if (at <= 0) {
      throw new Error(`${name}: "${entry}" needs a version, such as "${entry || 'node'}@24". Portler does not pick one.`);
    }
    const tool = entry.slice(0, at);
    const version = entry.slice(at + 1);
    if (!TOOL_NAME.test(tool) || !TOOL_VERSION.test(version)) {
      throw new Error(`${name}: "${entry}" is not a tool@version entry. Use a mise tool name and a version, such as node@24 or python@3.13.`);
    }
    if (seen.has(tool)) throw new Error(`${name} lists "${tool}" twice; keep one version`);
    seen.add(tool);
  }
  return list as string[];
}

/** The top-level entries, then the service's own; an own entry replaces a top-level one for the same tool. */
export function mergeRuntime(root: string[] | undefined, own: string[] | undefined): string[] | undefined {
  if (!root?.length) return own?.length ? own : undefined;
  if (!own?.length) return root;
  const replaced = new Set(own.map(runtimeToolName));
  return [...root.filter((entry) => !replaced.has(runtimeToolName(entry))), ...own];
}

/**
 * The container for a service with `runtime:` and a `command` but no Docker config, in Docker and Kubernetes mode:
 * an image Portler builds from the runtime, the project and the setup steps (src/runtime/dockerfile.ts), running the command.
 */
export function generatedDockerConfig(config: PortlerConfig, service: ServiceConfig): DockerConfig | undefined {
  if (!service.runtime?.length || (!service.command && !service.prod?.command)) return undefined;
  return {
    image: defaultDockerImage(config.projectDir, service.name),
    build: { context: '.', dockerfile: generatedDockerfilePath(config.projectDir, service.name), args: {}, generated: true },
    containerName: defaultDockerContainer(config.projectDir, service.name),
    volumes: [],
    env: {},
    ...(service.command === undefined ? {} : { command: service.command }),
    commandFromService: true,
    fromRuntime: true,
  };
}
