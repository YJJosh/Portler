/**
 * The image `up docker` and `up k8s` build for a service that has `runtime:` and no Docker config of its own:
 * the tools, the project, and the setup steps run inside it. See docs/guide/runtimes.md.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { hostTarget, IMAGE_TARGETS } from './platform.ts';
import { planVersion, releaseIndex, type Plan } from './store.ts';
import { splitEntry, type Artifact, type ToolEnv } from './tools.ts';
import { IMAGE_UID } from '../constants.ts';
import { portlerDir } from '../state/index.ts';
import type { PortlerConfig, ServiceConfig, SetupStep } from '../types/index.ts';

const BASE_IMAGE = 'debian:13-slim';
const APP_DIR = '/app';
const HOME_DIR = '/home/app';
const IMAGE_USER = `${IMAGE_UID}:${IMAGE_UID}`;
const RUNTIMES_DIR = '/opt/portler/runtimes';
/** A login shell (`sh -l`, which `docker run` also gets) reads this file, so steps and the command see the tools. */
const PROFILE = '/etc/profile.d/portler-runtime.sh';

/** One `runtime` entry as the image installs it: the version this machine resolves it to, and its Linux downloads. */
export interface ImageRuntime {
  tool: string;
  version: string;
  downloads: Partial<Record<keyof typeof IMAGE_TARGETS, Artifact>>;
  env: ToolEnv;
}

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

// Exec form with JSON: the script reaches the shell as written, whatever quotes or line breaks it has.
function run(script: string, login = false): string {
  return `RUN ${JSON.stringify(['sh', login ? '-lc' : '-c', script])}`;
}

function runStep(step: SetupStep): string {
  return run(step.ifMissing === undefined ? step.run : `if [ ! -e ${quote(step.ifMissing)} ]; then\n${step.run}\nfi`, true);
}

export function imageRuntimeDir(tool: string, version: string): string {
  return `${RUNTIMES_DIR}/${tool}/${version}`;
}

/** Downloads the build for the image's architecture, checks it against the checksum this machine read, unpacks it. */
function installStep(runtime: ImageRuntime): string {
  const dir = imageRuntimeDir(runtime.tool, runtime.version);
  const cases = Object.entries(runtime.downloads).map(
    ([arch, artifact]) => `  ${arch}) url=${quote(artifact.url)}; sum=${artifact.sha256} ;;`,
  );
  const script = [
    'set -eu',
    'arch="$(dpkg --print-architecture)"',
    'case "$arch" in',
    ...cases,
    `  *) echo "portler: ${runtime.tool} ${runtime.version} has no Linux download for $arch" >&2; exit 1 ;;`,
    'esac',
    "curl -fsSL --retry 3 --proto '=https' --proto-redir '=https' \"$url\" -o /tmp/runtime.tar.gz",
    'echo "$sum  /tmp/runtime.tar.gz" | sha256sum -c -',
    `mkdir -p ${quote(dir)}`,
    `tar -xzf /tmp/runtime.tar.gz -C ${quote(dir)} --strip-components=1 --no-same-owner`,
    // Owned by the image user, so a setup step such as `npm install -g pnpm` can write into it, as it can on the host.
    `chown -R ${IMAGE_USER} ${quote(dir)}`,
    'rm /tmp/runtime.tar.gz',
  ];
  return run(script.join('\n'));
}

/** Writes the profile that puts `runtimes` first on PATH, in their order. */
function activateStep(runtimes: readonly ImageRuntime[]): string {
  const lines = runtimes.flatMap((runtime) => [
    ...Object.entries(runtime.env.defaults).map(([key, value]) => `export ${key}="\${${key}-${value}}"`),
    ...Object.entries(runtime.env.env).map(([key, value]) => `export ${key}=${quote(value)}`),
  ]);
  const paths = runtimes.flatMap((runtime) => runtime.env.paths);
  if (paths.length > 0) lines.push(`export PATH=${quote(paths.join(':'))}:"$PATH"`);
  return run(`cat > ${PROFILE} <<'EOF'\n${lines.join('\n')}\nEOF`);
}

/**
 * `runtimes` holds every entry of the top-level and the service's `runtime`, as resolveImageRuntimes returns them.
 * Top-level setup steps run with the top-level tools and the service's steps with its own, as on this machine.
 */
export function renderDockerfile(config: PortlerConfig, service: ServiceConfig, runtimes: ReadonlyMap<string, ImageRuntime>): string {
  const pick = (entries: readonly string[]): ImageRuntime[] =>
    entries.map((entry) => {
      const runtime = runtimes.get(entry);
      if (!runtime) throw new Error(`service "${service.name}": ${entry} was not resolved for the image`);
      return runtime;
    });
  const tools = pick(service.runtime ?? []);
  const workdir = containerWorkdir(config, service);
  if (workdir !== undefined && /[\r\n]/.test(workdir)) throw new Error(`service "${service.name}": cwd "${service.cwd}" has a line break, which a Dockerfile cannot hold`);
  if (workdir === undefined) throw new Error(`service "${service.name}": cwd "${service.cwd}" is outside the project, so it cannot be copied into an image`);
  const rootSteps = config.setup ?? [];
  const switchTools = rootSteps.length > 0 && (config.runtime ?? []).join(' ') !== (service.runtime ?? []).join(' ');
  const rootTools = switchTools ? pick(config.runtime ?? []) : [];
  // One install per version, before the project is copied in, so a source change does not download the tools again.
  const installs = [...new Map([...(switchTools ? rootTools : []), ...tools].map((runtime) => [`${runtime.tool}@${runtime.version}`, runtime])).values()];
  const lines = [
    `# Written by Portler for service "${service.name}" from its runtime, setup and cwd in the Portler config.`,
    '# Portler overwrites this file on every build.',
    `FROM ${BASE_IMAGE}`,
    // libatomic1: Node.js 25 and later link libatomic.so.1, which the slim image lacks.
    'RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git libatomic1 && rm -rf /var/lib/apt/lists/*',
    // The setup steps and the command run as a user that is not root, as they do on the host, so a cluster that
    // requires runAsNonRoot runs the image. A passwd entry, because some tools look the user up (Node's os.userInfo).
    `RUN groupadd --gid ${IMAGE_UID} app && useradd --uid ${IMAGE_UID} --gid ${IMAGE_UID} --home-dir ${HOME_DIR} --create-home --shell /bin/sh app && install -d -o ${IMAGE_UID} -g ${IMAGE_UID} ${APP_DIR}`,
    ...installs.map(installStep),
    activateStep(switchTools ? rootTools : tools),
    `ENV HOME=${HOME_DIR}`,
    `WORKDIR ${APP_DIR}`,
    `COPY --chown=${IMAGE_USER} . .`,
    `USER ${IMAGE_USER}`,
    ...rootSteps.map(runStep),
    ...(switchTools ? ['USER root', activateStep(tools), `USER ${IMAGE_USER}`] : []),
    // WORKDIR expands `$` variables and reads quotes, and has no exec form: a backslash keeps the path as written.
    ...(workdir === APP_DIR ? [] : [`WORKDIR ${workdir.replace(/[\\$'"]/g, '\\$&')}`]),
    ...(service.setup ?? []).map(runStep),
  ];
  return `${lines.join('\n')}\n`;
}

/** Resolves each entry as this machine does (so the image gets the same version) and reads its Linux downloads. */
export async function resolveImageRuntimes(entries: readonly string[], signal?: AbortSignal): Promise<Map<string, ImageRuntime>> {
  const resolved = new Map<string, ImageRuntime>();
  for (const entry of new Set(entries)) {
    // The version this machine runs; when it has no build of it (musl, an old release on arm64), the image's.
    const host = hostTarget();
    let plan: Plan | undefined;
    let failure: unknown;
    for (const target of [host, IMAGE_TARGETS[host.arch === 'x64' ? 'amd64' : 'arm64'], IMAGE_TARGETS[host.arch === 'x64' ? 'arm64' : 'amd64']]) {
      try {
        plan = await planVersion(...splitEntry(entry), target, signal);
        break;
      } catch (error) {
        if (signal?.aborted) throw error;
        failure ??= error;
      }
    }
    if (!plan) throw failure;
    const release = plan.release ?? (await releaseIndex(plan.tool, signal)).releases.find((candidate) => candidate.version === plan.version);
    if (!release) throw new Error(`${plan.tool.name} ${plan.version} is not in its release list, so its Linux download is unknown`);
    const downloads: ImageRuntime['downloads'] = {};
    for (const [arch, target] of Object.entries(IMAGE_TARGETS) as Array<[keyof typeof IMAGE_TARGETS, (typeof IMAGE_TARGETS)[keyof typeof IMAGE_TARGETS]]>) {
      if (release.has(target)) downloads[arch] = await release.artifact(target, signal);
    }
    if (Object.keys(downloads).length === 0) throw new Error(`${plan.tool.name} ${plan.version} has no Linux download for amd64 or arm64`);
    resolved.set(entry, { tool: plan.tool.name, version: plan.version, downloads, env: plan.tool.env(imageRuntimeDir(plan.tool.name, plan.version)) });
  }
  return resolved;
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
export async function writeGeneratedDockerfiles(config: PortlerConfig, serviceNames: readonly string[], signal?: AbortSignal): Promise<void> {
  const generated = serviceNames.map((name) => config.services[name]!).filter((service) => service.docker?.build?.generated);
  if (generated.length === 0) return;
  // The top-level entries are only used by top-level setup steps, which the image runs too.
  const rootTools = config.setup?.length ? (config.runtime ?? []) : [];
  const runtimes = await resolveImageRuntimes([...rootTools, ...generated.flatMap((service) => service.runtime ?? [])], signal);
  let existing: string | undefined;
  try {
    existing = await fs.readFile(path.join(config.projectDir, '.dockerignore'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const service of generated) {
    const dockerfile = generatedDockerfilePath(config.projectDir, service.name);
    await fs.mkdir(path.dirname(dockerfile), { recursive: true, mode: 0o700 });
    await fs.writeFile(dockerfile, renderDockerfile(config, service, runtimes));
    await fs.writeFile(dockerfileIgnorePath(config.projectDir, service.name), renderDockerignore(config, service, existing));
  }
}
