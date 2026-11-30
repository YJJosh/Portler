import { generatedDockerfilePath } from '../runtime/dockerfile.ts';
import { RUNTIME_TOOLS } from '../runtime/tools.ts';
import { defaultDockerContainer, defaultDockerImage } from './naming.ts';
import type { DockerConfig, PortlerConfig, ServiceConfig } from '../types/index.ts';

// A version goes into folder names and a generated Dockerfile: digits first, then only characters that need no quoting.
const VERSION = /^\d[A-Za-z0-9.+-]*$/;

/** `node` for `node@24`. */
export function runtimeToolName(entry: string): string {
  return entry.slice(0, entry.lastIndexOf('@'));
}

/** `runtime` is `tool@version` or a list of them, for the tools in RUNTIME_TOOLS. */
export function normalizeRuntime(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string')) {
    throw new Error(`${name} must be a tool with its version, such as node@24, or a list of them`);
  }
  const supported = Object.keys(RUNTIME_TOOLS).join(' and ');
  const seen = new Set<string>();
  for (const entry of list as string[]) {
    const at = entry.lastIndexOf('@');
    const toolName = at <= 0 ? entry : entry.slice(0, at);
    const tool = Object.hasOwn(RUNTIME_TOOLS, toolName) ? RUNTIME_TOOLS[toolName] : undefined;
    if (!tool) throw new Error(`${name}: Portler cannot install "${toolName}"; it installs ${supported}. Install other tools in a setup step.`);
    if (at <= 0) throw new Error(`${name}: "${entry}" needs a version, such as "${toolName}@${toolName === 'go' ? '1.27' : '24'}". Portler does not pick one.`);
    const version = entry.slice(at + 1);
    if ((!VERSION.test(version) || version.includes('..')) && !tool.validSelector(version)) {
      throw new Error(`${name}: "${entry}" has no version Portler understands; ${tool.name} versions are ${tool.selectorHelp}`);
    }
    if (seen.has(toolName)) throw new Error(`${name} lists "${toolName}" twice; keep one version`);
    seen.add(toolName);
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
