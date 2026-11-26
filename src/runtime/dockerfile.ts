/**
 * The image `up docker` and `up k8s` build for a service that has `runtime:` and no Docker config of its own:
 * the tools, the project, and the setup steps run inside it. See docs/guide/runtimes.md.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { portlerDir } from '../state/index.ts';
import type { PortlerConfig, ServiceConfig, SetupStep } from '../types/index.ts';

const BASE_IMAGE = 'debian:13-slim';
/** The image the mise binary is copied from; pinned so one Portler version builds the same way everywhere. */
const MISE_IMAGE = 'ghcr.io/jdx/mise:2026.11.14';
const APP_DIR = '/app';
/** A login shell (`sh -l`, which `docker run` also gets) reads this file, so steps and the command see the tools. */
const PROFILE = '/etc/profile.d/portler-runtime.sh';

export function generatedDockerfilePath(projectDir: string, serviceName: string): string {
  return path.join(portlerDir(projectDir), 'build', `${serviceName}.Dockerfile`);
}

/** BuildKit reads `<Dockerfile>.dockerignore` next to the Dockerfile in place of the context's `.dockerignore`. */
export function dockerfileIgnorePath(projectDir: string, serviceName: string): string {
  return `${generatedDockerfilePath(projectDir, serviceName)}.dockerignore`;
}

// Relative to the project root with `/` separators, or undefined for a path outside it.
function insideProject(projectDir: string, target: string): string | undefined {
  const relative = path.relative(projectDir, path.resolve(projectDir, target));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep).join('/');
}

// A .dockerignore line is a Go filepath.Match pattern, and a leading `!` or `#` negates or comments: a literal path escapes them.
function ignoreLiteral(relativePath: string): string {
  return relativePath.replace(/[\\*?[\]]/g, '\\$&').replace(/^[!#]/, '\\$&');
}

/** The service's cwd inside the image; undefined when it lies outside the project, which the image cannot hold. */
export function containerWorkdir(config: PortlerConfig, service: ServiceConfig): string | undefined {
  const relative = insideProject(config.projectDir, service.cwd);
  if (relative === undefined) return undefined;
  return relative === '' ? APP_DIR : `${APP_DIR}/${relative}`;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

// Exec form with JSON: the step reaches the shell as written, whatever quotes or line breaks it has.
function runStep(step: SetupStep): string {
  const script = step.ifMissing === undefined ? step.run : `if [ ! -e ${quote(step.ifMissing)} ]; then\n${step.run}\nfi`;
  return `RUN ${JSON.stringify(['sh', '-lc', script])}`;
}

export function renderDockerfile(config: PortlerConfig, service: ServiceConfig): string {
  const tools = service.runtime ?? [];
  const workdir = containerWorkdir(config, service);
  if (workdir === undefined) throw new Error(`service "${service.name}": cwd "${service.cwd}" is outside the project, so it cannot be copied into an image`);
  const install = (entries: readonly string[]): string => `mise --no-config install ${entries.join(' ')}`;
  const activate = (entries: readonly string[]): string => `mise --no-config env --shell bash ${entries.join(' ')} > ${PROFILE}`;
  // Top-level steps run with the top-level tools and the service's steps with its own, as on this machine.
  const rootSteps = config.setup ?? [];
  const rootTools = config.runtime ?? [];
  const switchTools = rootSteps.length > 0 && rootTools.join(' ') !== tools.join(' ');
  // Every install comes before the project is copied in, so a source change does not download the tools again.
  const beforeCopy = switchTools
    ? [install([...new Set([...rootTools, ...tools])]), ...(rootTools.length > 0 ? [activate(rootTools)] : [])]
    : [install(tools), activate(tools)];
  const lines = [
    `# Written by Portler for service "${service.name}" from its runtime, setup and cwd in the Portler config.`,
    '# Portler overwrites this file on every build.',
    `FROM ${BASE_IMAGE}`,
    'RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/*',
    `COPY --from=${MISE_IMAGE} /usr/local/bin/mise /usr/local/bin/mise`,
    'ENV MISE_DATA_DIR=/mise MISE_CACHE_DIR=/mise/cache',
    `RUN ${beforeCopy.join(' && ')}`,
    `WORKDIR ${APP_DIR}`,
    'COPY . .',
    ...rootSteps.map(runStep),
    ...(switchTools ? [`RUN ${activate(tools)}`] : []),
    ...(workdir === APP_DIR ? [] : [`WORKDIR ${workdir}`]),
    ...(service.setup ?? []).map(runStep),
  ];
  return `${lines.join('\n')}\n`;
}

/** `.env` files first, so the project's own `.dockerignore` (next) can bring one back; then Portler's state, `node_modules`,
 * what a setup step creates (`if_missing` paths) and the use_env files, which nothing below re-includes. */
export function renderDockerignore(config: PortlerConfig, service: ServiceConfig, existing: string | undefined): string {
  const created = [
    ...(config.setup ?? []).map((step) => step.ifMissing && insideProject(config.projectDir, step.ifMissing)),
    ...(service.setup ?? []).map((step) => step.ifMissing && insideProject(config.projectDir, path.resolve(config.projectDir, service.cwd, step.ifMissing))),
  ];
  const envFiles = config.useEnv.map((file) => insideProject(config.projectDir, file));
  const listed = [...created, ...envFiles].filter((entry): entry is string => Boolean(entry)).map(ignoreLiteral);
  const lines = [
    '# Added by Portler: env files an app reads by itself stay out; the container gets its env when it starts.',
    '**/.env',
    '**/.env.*',
    '!**/.env.example',
    ...(existing === undefined ? [] : ['', existing.trimEnd(), '']),
    '# Added by Portler: a setup step creates these inside the image, and the use_env files stay out of it.',
    ...new Set(['.git', '.portler', '**/node_modules', ...listed]),
  ];
  return `${lines.join('\n')}\n`;
}

/** Writes the Dockerfile and its ignore file for every named service with a generated build. Caller holds the lifecycle lock. */
export async function writeGeneratedDockerfiles(config: PortlerConfig, serviceNames: readonly string[]): Promise<void> {
  const generated = serviceNames.map((name) => config.services[name]!).filter((service) => service.docker?.build?.generated);
  if (generated.length === 0) return;
  let existing: string | undefined;
  try {
    existing = await fs.readFile(path.join(config.projectDir, '.dockerignore'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const service of generated) {
    const dockerfile = generatedDockerfilePath(config.projectDir, service.name);
    await fs.mkdir(path.dirname(dockerfile), { recursive: true });
    await fs.writeFile(dockerfile, renderDockerfile(config, service));
    await fs.writeFile(dockerfileIgnorePath(config.projectDir, service.name), renderDockerignore(config, service, existing));
  }
}
