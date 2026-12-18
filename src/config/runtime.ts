import { generatedDockerfilePath } from '../runtime/dockerfile.ts';
import { findTool, SUPPORTED_TOOLS } from '../runtime/tools.ts';
import { UnknownConfigError } from '../update/hint.ts';
import { defaultDockerContainer, defaultDockerImage } from './naming.ts';
import type { DockerConfig, PortlerConfig, ServiceConfig } from '../types/index.ts';

// A version goes into folder names and a generated Dockerfile: digits first, then only characters that need no quoting.
const VERSION = /^\d[A-Za-z0-9.+-]*$/;

/** `node` for `node@24`. */
export function runtimeToolName(entry: string): string {
  return entry.slice(0, entry.lastIndexOf('@'));
}

/** `ruby@3.4` for `ruby:3.4`, `ruby 3.4`, `go-1.27`, `Ruby@3.4` or `node:lts`: a known tool, then a version, in another
 * form. A version without a digit first (`lts`, `zulu-17`) only after `:`, `=` or a space, as `-` can be part of a name. */
function entryGuess(entry: string): string | undefined {
  const match = /^([A-Za-z][A-Za-z0-9]*)(?:@|[\s:=-]+)(\d\S*)$/.exec(entry.trim()) ?? /^([A-Za-z][A-Za-z0-9]*)(?:@|[\s:=]+)([A-Za-z]\S*)$/.exec(entry.trim());
  if (!match) return undefined;
  const toolName = match[1]!.toLowerCase();
  const tool = findTool(toolName);
  const version = match[2]!;
  // Only an entry that would load: `go:latest` gets the plain refusal.
  if (!tool || ((!VERSION.test(version) || version.includes('..')) && !tool.validSelector(version))) return undefined;
  return `${toolName}@${version}`;
}

/** `runtime` is `tool@version` or a list of them, for the tools Portler installs (findTool). */
export function normalizeRuntime(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string')) {
    throw new Error(`${name} must be a tool with its version, such as node@24, or a list of them`);
  }
  const seen = new Set<string>();
  for (const entry of list as string[]) {
    const at = entry.lastIndexOf('@');
    const toolName = at <= 0 ? entry : entry.slice(0, at);
    const tool = findTool(toolName);
    if (!tool) {
      const guess = entryGuess(entry);
      if (guess !== undefined) throw new Error(`${name}: "${entry}" is not an entry Portler reads; did you mean "${guess}"? An entry is tool@version`);
      throw new UnknownConfigError(`${name}: Portler cannot install "${toolName}"; it installs ${SUPPORTED_TOOLS}. Install other tools in a setup step.`);
    }
    if (at <= 0) throw new Error(`${name}: "${entry}" needs a version: ${tool.selectorHelp}. Portler does not pick one.`);
    const version = entry.slice(at + 1);
    if ((!VERSION.test(version) || version.includes('..')) && !tool.validSelector(version)) {
      throw new UnknownConfigError(`${name}: "${entry}" has no version Portler understands; ${tool.name} versions are ${tool.selectorHelp}`);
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
 * `docker` for a service with `runtime:`: Docker config that names no image and no build (only `volumes`, `env`,
 * a container name or a command) still runs the image Portler builds from the runtime.
 */
export function withRuntimeImage(config: Pick<PortlerConfig, 'projectDir'>, service: ServiceConfig, docker: DockerConfig | undefined): DockerConfig | undefined {
  if (!docker || docker.imageExplicit || docker.build || !service.runtime?.length) return docker;
  if (!service.command && !service.prod?.command && !docker.command) return docker;
  const generated = runtimeImage(config, service);
  return {
    ...docker,
    image: generated.image,
    build: generated.build,
    ...(docker.command === undefined ? { ...(service.command === undefined ? {} : { command: service.command }), commandFromService: true as const } : {}),
    fromRuntime: true,
  };
}

function runtimeImage(config: Pick<PortlerConfig, 'projectDir'>, service: ServiceConfig): Pick<DockerConfig, 'image' | 'build'> {
  return {
    image: defaultDockerImage(config.projectDir, service.name),
    build: { context: '.', dockerfile: generatedDockerfilePath(config.projectDir, service.name), args: {}, generated: true },
  };
}

/**
 * The container for a service with `runtime:` and a `command` but no Docker config, in Docker and Kubernetes mode:
 * an image Portler builds from the runtime, the project and the setup steps (src/runtime/dockerfile.ts), running the command.
 */
export function generatedDockerConfig(config: Pick<PortlerConfig, 'projectDir'>, service: ServiceConfig): DockerConfig | undefined {
  if (!service.runtime?.length || (!service.command && !service.prod?.command)) return undefined;
  return {
    ...runtimeImage(config, service),
    containerName: defaultDockerContainer(config.projectDir, service.name),
    volumes: [],
    env: {},
    ...(service.command === undefined ? {} : { command: service.command }),
    commandFromService: true,
    fromRuntime: true,
  };
}
