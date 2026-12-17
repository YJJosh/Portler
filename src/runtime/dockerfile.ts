/**
 * The image `up docker` and `up k8s` build for a service that has `runtime:` and no Docker config of its own:
 * the tools, the project, and the setup steps run inside it. See docs/guide/runtimes.md.
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { containerEngine } from '../process/engine.ts';
import { hostTarget, IMAGE_TARGETS } from './platform.ts';
import { caBundle, extraCaFiles } from '../net/ca.ts';
import { loginFor, netrcFile, rewriteUrl } from '../net/mirrors.ts';
import { userConfigPath } from '../net/settings.ts';
import { checkUrl, displayUrl } from './http.ts';
import { isLoopbackHost } from '../net/proxy.ts';
import { lockedArtifacts, lockedVersion, projectLock, type RuntimeLock } from './lock.ts';
import { exactRelease, planVersion, type Plan } from './store.ts';
import { NoDownloadError, runtimeTool, splitEntry, toolFolder, type Artifact, type ToolEnv } from './tools.ts';
import { IMAGE_UID } from '../constants.ts';
import { projectStatePath } from '../state/index.ts';
import type { PortlerConfig, ServiceConfig, SetupStep } from '../types/index.ts';
import { mirroredImage } from '../net/images.ts';
import { assertElixirFits } from './elixir-fit.ts';

// Fully named, as Podman does not read a bare name as Docker Hub without a terminal.
const BASE_IMAGE = 'docker.io/library/debian:13-slim';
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
  downloads: Partial<Record<keyof typeof IMAGE_TARGETS, Artifact[]>>;
  /** Files the install must have, relative to its folder. */
  bins: readonly string[];
  links: Readonly<Record<string, string>>;
  /** The tool's setup command (RuntimeTool.setup), run in the install folder. */
  setup: readonly string[];
  /** Debian packages the install and the tool need. */
  aptPackages: string[];
  env: ToolEnv;
}

/**
 * What the build needs from this machine's network setup, which `docker build` hands in as BuildKit secrets
 * (src/k8s/build.ts): the extra CA files, and the hosts the downloads need a login for, in secret-id order.
 */
export interface ImageNetwork {
  caFiles: string[];
  loginHosts: string[];
  /** Debian's sources and the mirror a rule sends each to; none when no rule matches them. */
  apt: AptMirror[];
  /** The apt mirror hosts with a login, which apt reads from a secret auth.conf. */
  aptLoginHosts: string[];
}

export interface AptMirror {
  /** As the base image's debian.sources writes it. */
  from: string;
  to: string;
}

export const NO_IMAGE_NETWORK: ImageNetwork = { caFiles: [], loginHosts: [], apt: [], aptLoginHosts: [] };
/** The base image's sources: the security one first, as the other is a prefix of it. */
const DEBIAN_SOURCES = ['http://deb.debian.org/debian-security', 'http://deb.debian.org/debian'];
export const APT_CA_SECRET = 'portler-apt-ca';
export const APT_LOGIN_SECRET = 'portler-apt-login';

/** Where mirror rules send Debian's package sources (a rule for `http://deb.debian.org/debian/`, say). apt checks
 * the packages' signatures, so plain http is fine for it, but a login only goes over https. */
export function aptMirrors(): { apt: AptMirror[]; aptLoginHosts: string[] } {
  const apt: AptMirror[] = [];
  const hosts = new Set<string>();
  for (const from of DEBIAN_SOURCES) {
    const rewritten = rewriteUrl(`${from}/`);
    if (rewritten === `${from}/`) continue;
    const url = new URL(rewritten);
    // As for every download: a login in the URL would end up in the Dockerfile and in messages.
    if (url.username !== '' || url.password !== '') throw new Error(`${displayUrl(rewritten)}: the apt mirror's URL cannot carry a login; put it in ~/.portler/config.yml or ~/.netrc`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`the mirror rule for ${from}/ leads to ${rewritten}, which apt cannot read; use an https or http URL`);
    reachableFromBuild(url);
    const host = url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
    const login = loginFor(host);
    if (login) {
      if (url.protocol !== 'https:') throw new Error(`the apt mirror ${url.origin} has a login, which apt would send unencrypted; use https`);
      if (login.username === undefined) throw new Error(`the login for the apt mirror ${host} is a token; apt needs a username and password`);
      if (login.username === '' || login.password === '') throw new Error(`the login for the apt mirror ${host} has an empty username or password`);
      if (/\s/.test(login.username + login.password)) throw new Error(`the login for the apt mirror ${host} has a space, which apt's auth.conf cannot hold`);
      // Basic auth splits at the first `:`, so it cannot be part of the username.
      if (login.username.includes(':')) throw new Error(`the login for the apt mirror ${host} has a ":" in its username, which Basic auth cannot send`);
      hosts.add(host);
    }
    // As parsed: `HTTPS://` would pass, but apt and the https checks below want it lowercase.
    apt.push({ from, to: url.href.replace(/\/+$/, '') });
  }
  return { apt, aptLoginHosts: [...hosts].sort() };
}
const warnedLoopback = new Set<string>();

/** Inside a build, `localhost` is the build container: a mirror on this machine is not there. A warning, as for a
 * proxy on this machine, so the build's own error comes with the reason. */
function reachableFromBuild(url: URL): URL {
  if (isLoopbackHost(url.hostname) && !warnedLoopback.has(url.host)) {
    warnedLoopback.add(url.host);
    process.stderr.write(`[portler] warning: the mirror ${url.host} is on this machine, which an image build cannot reach (it runs in its own container); give the mirror an address the build can reach\n`);
  }
  return url;
}

/** The secret ids the Dockerfile mounts. */
export const CA_SECRET = 'portler-ca';
export function loginSecret(index: number): string {
  return `portler-login-${index}`;
}
const CA_IN_IMAGE = '/usr/local/share/ca-certificates/portler-ca.crt';

function downloadHost(url: string): string {
  return new URL(rewriteUrl(url)).hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
}

/** The network setup for an image that downloads `runtimes`: the CA files, and the hosts with a login. */
export function imageNetwork(runtimes: Iterable<ImageRuntime>): ImageNetwork {
  const hosts = new Set<string>();
  for (const runtime of runtimes) {
    for (const artifact of Object.values(runtime.downloads).flat()) {
      const host = downloadHost(artifact.url);
      if (loginFor(host)) hosts.add(host);
    }
  }
  return { caFiles: extraCaFiles(), loginHosts: [...hosts].sort(), ...aptMirrors() };
}

export function generatedDockerfilePath(projectDir: string, serviceName: string): string {
  return projectStatePath(projectDir, 'build', `${serviceName}.Dockerfile`);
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

/** Where a symlink points, so the file itself stays out too; the path as given when it cannot be resolved. */
function realpathOrSelf(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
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

// The container paths of the service's Docker volumes. They exist in the image, owned by the user: a new volume
// takes the owner of the folder it is mounted on, so the service can write to it. Not bind mounts: their target
// may be a file, and the host decides their owner.
function volumeMountPaths(service: ServiceConfig): string[] {
  const paths = (service.docker?.volumes ?? []).flatMap((volume) => {
    const parts = volume.split(':');
    if (parts.length > 1 && /^[/.~]/.test(parts[0]!)) return [];
    const target = parts.length > 1 ? parts[1]! : parts[0]!;
    return target.startsWith('/') && !/[\r\n]/.test(target) ? [target] : [];
  });
  return [...new Set(paths)];
}

// After the runtime installs, so a changed volume does not download them again. mkdir and chown, not install -d (which
// resets the mode of /tmp); the folders mkdir makes above a mount point go to the user too (~/.cache for ~/.cache/x).
function volumeFolders(service: ServiceConfig): string[] {
  // Normalized, so `/opt/x/../../data` walks up from `/data`, never to `/opt` or `/`.
  const paths = [...new Set(volumeMountPaths(service).map((target) => path.posix.normalize(target).replace(/(.)\/+$/, '$1')))].filter((target) => target !== '/');
  if (paths.length === 0) return [];
  const own = `own() { dir=$1; set --; up=$(dirname "$dir"); while [ ! -e "$up" ]; do set -- "$up" "$@"; up=$(dirname "$up"); done; mkdir -p "$dir" && chown ${IMAGE_UID}:${IMAGE_UID} "$dir" "$@"; }`;
  return [run(`${own}; ${paths.map((target) => `own ${quote(target)}`).join(' && ')}`)];
}

// Exec form with JSON: the script reaches the shell as written, whatever quotes or line breaks it has.
function run(script: string, login = false): string {
  return `RUN ${JSON.stringify(['sh', login ? '-lc' : '-c', script])}`;
}

function runStep(step: SetupStep): string {
  return run(step.ifMissing === undefined ? step.run : `if [ ! -e ${quote(step.ifMissing)} ]; then\n${step.run}\nfi`, true);
}

export function imageRuntimeDir(tool: string, version: string): string {
  return `${RUNTIMES_DIR}/${toolFolder(tool)}/${version}`;
}

/** What the install step prints, then the tool and version, when a download fails. */
export const DOWNLOAD_FAILED = 'portler: could not download';

/** Downloads the files for the image's architecture, checks each against the checksum this machine read, unpacks them.
 * A login comes in as a curl config from a BuildKit secret, so it never ends up in a layer; curl sends its
 * Authorization header to that host only, not across a redirect. */
function installStep(projectDir: string, service: ServiceConfig, runtime: ImageRuntime, network: ImageNetwork): { line: string; script: InstallScript } {
  const dir = imageRuntimeDir(runtime.tool, runtime.version);
  const secretOf = (url: string): string | undefined => {
    const index = network.loginHosts.indexOf(downloadHost(url));
    return index >= 0 ? loginSecret(index) : undefined;
  };
  const artifacts = Object.values(runtime.downloads).flat();
  const get = (artifact: Artifact): string => {
    const secret = secretOf(artifact.url);
    // resolveImageRuntimes refuses a tool whose files have no checksum (RuntimeTool.imageLimit).
    if (!artifact.checksum) throw new Error(`${artifact.url} has no checksum an image build could check`);
    const { algorithm, hex } = artifact.checksum;
    // The checks this machine makes: no login in a URL a rule made, no plain http but to localhost.
    const url = reachableFromBuild(checkUrl(rewriteUrl(artifact.url))).href;
    const skip = (artifact.skip ?? []).map((name) => ` ${quote(name)}`).join('');
    // `*?`: the archive's only folder, if that is all it holds (Artifact.hoist).
    const root = artifact.hoist ? '*?' : artifact.root;
    return `get ${quote(url)} ${algorithm} ${quote(hex)} ${artifact.format} ${quote(root)} ${secret ? `/run/secrets/${secret}` : "''"}${skip}`;
  };
  const cases = Object.entries(runtime.downloads).map(([arch, list]) => `  ${arch}) ${list.map(get).join('; ')} ;;`);
  const secrets = [...new Set(artifacts.map((artifact) => secretOf(artifact.url)).filter((secret) => secret !== undefined))];
  const script = [
    'set -eu',
    `dir=${quote(dir)}`,
    // url, checksum algorithm, checksum, format, folder in the archive, curl config with the login, files to leave out
    'get() {',
    // A stalled mirror fails the build instead of hanging it: no connection in 30 s, or under 1 byte/s for 60 s.
    // The line Portler looks for when the build fails, to say what could not be downloaded.
    `  curl -fsSL --retry 3 --connect-timeout 30 --speed-limit 1 --speed-time 60 --proto '=https' --proto-redir '=https' \${6:+-K "$6"} "$1" -o /tmp/runtime.download || { echo ${quote(`${DOWNLOAD_FAILED} ${runtime.tool} ${runtime.version}`)} >&2; exit 1; }`,
    '  echo "$3  /tmp/runtime.download" | "$2sum" -c -',
    // A bare program, named as the folder argument says.
    '  if [ "$4" = file ]; then mkdir -p "$dir" && mv /tmp/runtime.download "$dir/$5" && chmod 755 "$dir/$5"; return; fi',
    '  rm -rf /tmp/runtime.unpacked && mkdir /tmp/runtime.unpacked',
    '  case "$4" in',
    '    zip) unzip -q /tmp/runtime.download -d /tmp/runtime.unpacked ;;',
    '    *) tar -xf /tmp/runtime.download -C /tmp/runtime.unpacked --no-same-owner ;;',
    '  esac',
    '  root=$5',
    // `*` is the archive's top folder, whatever its name.
    '  case "$root" in',
    '    "*?") root=""; if [ "$(ls -A /tmp/runtime.unpacked | wc -l)" -eq 1 ]; then only="$(ls -A /tmp/runtime.unpacked)"; if [ -d "/tmp/runtime.unpacked/$only" ] && [ ! -L "/tmp/runtime.unpacked/$only" ]; then root=$only; fi; fi ;;',
    '    "*"|"*/"*) for top in /tmp/runtime.unpacked/*/; do break; done; top=${top%/}; root="${top##*/}${root#\\*}" ;;',
    '  esac',
    // The archive's files the install leaves out, as on the host.
    '  shift 6; for skip in "$@"; do rm -rf "/tmp/runtime.unpacked/$root/$skip"; done',
    '  mkdir -p "$dir" && cp -a "/tmp/runtime.unpacked/$root/." "$dir/"',
    '  rm -rf /tmp/runtime.download /tmp/runtime.unpacked',
    '}',
    'case "$(dpkg --print-architecture)" in',
    ...cases,
    `  *) echo "portler: ${runtime.tool} ${runtime.version} has no Linux download for $(dpkg --print-architecture)" >&2; exit 1 ;;`,
    'esac',
    ...Object.entries(runtime.links).map(([link, target]) => `ln -s ${quote(target)} "$dir"/${quote(link)}`),
    // The program is a file of the install, not a command on PATH.
    ...(runtime.setup.length > 0
      ? [`(cd "$dir" && ${[quote(`./${runtime.setup[0]}`), ...runtime.setup.slice(1).map((arg) => (arg === '{dir}' ? '"$dir"' : quote(arg)))].join(' ')})`]
      : []),
    ...runtime.bins.map((bin) => `test -x "$dir"/${quote(bin)} || { echo "portler: ${runtime.tool} ${runtime.version} has no ${bin}" >&2; exit 1; }`),
    // Owned by the image user, so a setup step such as `npm install -g pnpm` can write into it, as it can on the host.
    `chown -R ${IMAGE_USER} "$dir"`,
  ];
  const content = `${script.join('\n')}\n`;
  // Named by what it holds, so a changed script changes the step and its build cache, with any engine.
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 12);
  // Letters a file name can hold.
  // Cut, as a tool's name can be long (a nested GitLab project): the hash tells copies apart.
  const name = `${toolFolder(runtime.tool)}-${runtime.version}`.replace(/[^\w.+-]/g, '+').slice(-80);
  const file = `${installScriptsDir(projectDir, service.name)}/${name}-${hash}.sh`;
  const id = installSecret(hash);
  const mounts = [id, ...secrets].map((secret) => `--mount=type=secret,id=${secret},required=true`);
  // The script comes in as a secret, not in the step: Docker prints a failed step several times, and this one stays
  // short. Not from the build context either, which `COPY . .` would put into the image.
  return { line: `RUN ${mounts.map((mount) => `${mount} `).join('')}${JSON.stringify(['sh', `/run/secrets/${id}`])}`, script: { id, file, content } };
}

/** The secret id of an install script: Docker's build cache ignores what a secret holds, so the id has its hash. */
function installSecret(hash: string): string {
  return `portler-install-${hash}`;
}

/** An install step's script: the build gets it as the secret `id`; `file` (relative to the project) is a copy to
 * read. */
export interface InstallScript {
  id: string;
  file: string;
  content: string;
}

/** What a generated build needs from this machine: its network setup and the install steps' scripts. */
export interface GeneratedBuild extends ImageNetwork {
  scripts: readonly InstallScript[];
}

/** The folder of a service's install scripts in `.portler/build`, relative to the project with `/` separators. */
function installScriptsDir(projectDir: string, serviceName: string): string {
  return path.relative(projectDir, projectStatePath(projectDir, 'build', `${serviceName}.install`)).split(path.sep).join('/');
}

/** What the image installs with apt: curl and the CA store for the downloads, git for the project, and what the tools need. */
function aptPackages(runtimes: readonly ImageRuntime[]): string[] {
  return ['ca-certificates', 'curl', 'git', ...[...new Set(runtimes.flatMap((runtime) => runtime.aptPackages))].sort()];
}

/** Installs `packages`, from the mirrors rules name for Debian's sources. The image has no CA store yet, so apt
 * gets this machine's (Node's list and the company CAs) from a secret; a login comes as an auth.conf secret. Both
 * are gone after the step, and so are the mirror's sources: the image keeps Debian's own, as without a rule. */
function aptStep(packages: readonly string[], network: ImageNetwork): string {
  const install = `apt-get update && apt-get install -y --no-install-recommends ${packages.join(' ')} && rm -rf /var/lib/apt/lists/*`;
  if (network.apt.length === 0) return `RUN ${install}`;
  // sed's replacement: `|` ends it, `&` and `\` mean something.
  const sed = network.apt.map(({ from, to }) => `-e ${quote(`s|^URIs: ${from}$|URIs: ${to.replace(/[\\|&]/g, '\\$&')}|`)}`).join(' ');
  const https = network.apt.some(({ to }) => to.startsWith('https:'));
  const options = https ? ` -o Acquire::https::CaInfo=/run/secrets/${APT_CA_SECRET}` : '';
  const mounts = [
    ...(https ? [`--mount=type=secret,id=${APT_CA_SECRET},mode=0444,required=true`] : []),
    ...(network.aptLoginHosts.length > 0 ? [`--mount=type=secret,id=${APT_LOGIN_SECRET},target=/etc/apt/auth.conf.d/portler.conf,required=true`] : []),
  ];
  const sources = '/etc/apt/sources.list.d/debian.sources';
  const script = `cp ${sources} /tmp/debian.sources && sed -i ${sed} ${sources} && ${install.replaceAll('apt-get ', `apt-get${options} `)} && mv /tmp/debian.sources ${sources}`;
  return `RUN ${mounts.map((mount) => `${mount} `).join('')}${JSON.stringify(['sh', '-c', script])}`;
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
export function renderDockerBuild(
  config: PortlerConfig,
  service: ServiceConfig,
  runtimes: ReadonlyMap<string, ImageRuntime>,
  network: ImageNetwork = NO_IMAGE_NETWORK,
): { dockerfile: string; scripts: InstallScript[] } {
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
  const steps = installs.map((runtime) => installStep(config.projectDir, service, runtime, network));
  const lines = [
    `# Written by Portler for service "${service.name}" from its runtime, setup and cwd in the Portler config.`,
    '# Portler overwrites this file on every build.',
    `FROM ${mirroredImage(BASE_IMAGE)}`,
    aptStep(aptPackages(installs), network),
    // The company CA goes into the image for good: the downloads, the setup steps and the app all need it. A CA is
    // no secret; the secret mount only gets the file in without a build context of its own.
    ...(network.caFiles.length > 0
      ? [
          // Docker's build cache ignores what a secret holds, so the CA's hash in the step makes a new CA rebuild it.
          `RUN --mount=type=secret,id=${CA_SECRET},required=true ${JSON.stringify(['sh', '-c', `cp /run/secrets/${CA_SECRET} ${CA_IN_IMAGE} && update-ca-certificates # sha256 ${createHash('sha256').update(caBundle(network.caFiles)).digest('hex')}`])}`,
          // Node.js reads only its own CA list unless told otherwise.
          'ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt',
        ]
      : []),
    // The setup steps and the command run as a user that is not root, as they do on the host, so a cluster that
    // requires runAsNonRoot runs the image. A passwd entry, because some tools look the user up (Node's os.userInfo).
    `RUN groupadd --gid ${IMAGE_UID} app && useradd --uid ${IMAGE_UID} --gid ${IMAGE_UID} --home-dir ${HOME_DIR} --create-home --shell /bin/sh app && install -d -o ${IMAGE_UID} -g ${IMAGE_UID} ${APP_DIR}`,
    ...steps.map((step) => step.line),
    activateStep(switchTools ? rootTools : tools),
    ...volumeFolders(service),
    `ENV HOME=${HOME_DIR}`,
    // Debian has this locale built in; without it, tools read file names and text as ASCII or Latin-1.
    'ENV LANG=C.UTF-8',
    `WORKDIR ${APP_DIR}`,
    `COPY --chown=${IMAGE_USER} . .`,
    `USER ${IMAGE_USER}`,
    ...rootSteps.map(runStep),
    ...(switchTools ? ['USER root', activateStep(tools), `USER ${IMAGE_USER}`] : []),
    // WORKDIR expands `$` variables and reads quotes, and has no exec form: a backslash keeps the path as written.
    ...(workdir === APP_DIR ? [] : [`WORKDIR ${workdir.replace(/[\\$'"]/g, '\\$&')}`]),
    ...(service.setup ?? []).map(runStep),
  ];
  return { dockerfile: `${lines.join('\n')}\n`, scripts: steps.map((step) => step.script) };
}

/** renderDockerBuild's Dockerfile alone. */
export function renderDockerfile(
  config: PortlerConfig,
  service: ServiceConfig,
  runtimes: ReadonlyMap<string, ImageRuntime>,
  network: ImageNetwork = NO_IMAGE_NETWORK,
): string {
  return renderDockerBuild(config, service, runtimes, network).dockerfile;
}

/** Resolves each entry as this machine does (so the image gets the same version), or as `lock` names it, and reads
 * its Linux downloads. */
export async function resolveImageRuntimes(entries: readonly string[], lock: RuntimeLock | undefined, signal?: AbortSignal): Promise<Map<string, ImageRuntime>> {
  const resolved = new Map<string, ImageRuntime>();
  assertImageInstalls(entries);
  for (const entry of new Set(entries)) {
    const plan = lock ? { tool: runtimeTool(splitEntry(entry)[0]), version: lockedVersion(lock, entry) } : await hostPlan(entry, signal);
    const { tool, version } = plan;
    const downloads: ImageRuntime['downloads'] = {};
    for (const [arch, target] of Object.entries(IMAGE_TARGETS) as Array<[keyof typeof IMAGE_TARGETS, (typeof IMAGE_TARGETS)[keyof typeof IMAGE_TARGETS]]>) {
      if (lock) {
        const locked = await lockedArtifacts(entry, lock, target, signal);
        if (locked) downloads[arch] = locked;
        continue;
      }
      // A tool with a list per machine has its own release entry for each.
      const release = await exactRelease(tool, version, target, signal);
      if (!release?.has(target)) continue;
      try {
        downloads[arch] = await release.artifacts(target, signal);
      } catch (error) {
        // One architecture without a build still leaves the other.
        if (!(error instanceof NoDownloadError)) throw error;
      }
    }
    if (Object.keys(downloads).length === 0) throw new Error(`${tool.name} ${version} has no Linux download for amd64 or arm64`);
    const formats = new Set(Object.values(downloads).flat().map((artifact) => artifact.format));
    resolved.set(entry, {
      tool: plan.tool.name,
      version: plan.version,
      downloads,
      bins: plan.tool.bins,
      links: plan.tool.links ?? {},
      setup: plan.tool.setup?.(IMAGE_TARGETS.amd64) ?? [],
      aptPackages: [...(plan.tool.aptPackages ?? []), ...(formats.has('tar.xz') ? ['xz-utils'] : []), ...(formats.has('zip') ? ['unzip'] : [])],
      env: plan.tool.env(imageRuntimeDir(plan.tool.name, plan.version)),
    });
  }
  return resolved;
}

/** The version this machine runs; when it has no build of it (musl, an old release on arm64), the image's. */
async function hostPlan(entry: string, signal?: AbortSignal): Promise<Plan> {
  const host = hostTarget();
  let failure: unknown;
  for (const target of [host, IMAGE_TARGETS[host.arch === 'x64' ? 'amd64' : 'arm64'], IMAGE_TARGETS[host.arch === 'x64' ? 'arm64' : 'amd64']]) {
    try {
      return await planVersion(...splitEntry(entry), target, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      failure ??= error;
    }
  }
  throw failure;
}

/** `.env` files first, so the project's own `.dockerignore` (next) can bring one back; then Portler's state, `node_modules`,
 * what a setup step creates (`if_missing` paths) and the use_env files, which nothing below re-includes. */
export function renderDockerignore(config: PortlerConfig, service: ServiceConfig, existing: string | undefined): string {
  const created = [
    ...(config.setup ?? []).map((step) => step.ifMissing && insideProject(config.projectDir, step.ifMissing)),
    ...(service.setup ?? []).map((step) => step.ifMissing && insideProject(config.projectDir, path.resolve(config.projectDir, service.cwd, step.ifMissing))),
  ];
  const envFiles = config.useEnv.map((file) => insideProject(config.projectDir, file));
  // Logins reach the build as secrets; the files they come from stay out, should they lie in the project.
  const loginFiles = [netrcFile(), userConfigPath()]
    .flatMap((file) => [file, realpathOrSelf(file)])
    .map((file) => insideProject(config.projectDir, file));
  const listed = [...created, ...envFiles, ...loginFiles].filter((entry): entry is string => Boolean(entry)).map(ignoreLiteral);
  const lines = [
    '# Added by Portler: env files an app reads by itself stay out; the container gets its env when it starts.',
    '**/.env',
    '**/.env.*',
    '!**/.env.example',
    ...(existing === undefined ? [] : ['', existing.trimEnd(), '']),
    '# Added by Portler: a setup step creates these inside the image, and the use_env and login files stay out of it.',
    ...new Set(['.git', '.portler', '**/node_modules', ...listed]),
  ];
  return `${lines.join('\n')}\n`;
}

/** Throws for an entry a generated image cannot install (RuntimeTool.imageLimit, mise: entries). */
function assertImageInstalls(entries: readonly string[]): void {
  for (const entry of entries) {
    const [name, selector] = splitEntry(entry);
    const limit = runtimeTool(name).imageLimit?.(selector);
    if (limit) throw new Error(`${entry}: ${limit}`);
    if (runtimeTool(name).install) {
      throw new Error(`${entry}: a generated image cannot install mise: entries yet; give the service its own image, or run it without Docker or Kubernetes mode`);
    }
  }
}

/** Throws when an entry runs on a tool (RuntimeTool.needs) the list lacks: the image has nothing else, unlike this machine. */
export function assertNeedsListed(entries: readonly string[], owner: string): void {
  const listed = new Set(entries.map((entry) => splitEntry(entry)[0]));
  for (const entry of entries) {
    const needed = runtimeTool(splitEntry(entry)[0]).needs;
    if (needed && !listed.has(needed)) {
      throw new Error(`${owner}: ${entry} runs on ${needed}, and a generated image has no ${needed} of its own; list ${needed}@<version> next to it`);
    }
  }
}

/** The `runtime:` entries the named services' generated builds install. Throws, without reading any release list,
 * when one cannot go into an image, so a render that builds nothing still refuses an image that cannot be built. */
export function generatedEntries(config: PortlerConfig, serviceNames: readonly string[]) {
  const generated = serviceNames.map((name) => config.services[name]!).filter((service) => service.docker?.build?.generated);
  // The top-level entries are only used by top-level setup steps, which the image runs too.
  const rootTools = generated.length > 0 && config.setup?.length ? (config.runtime ?? []) : [];
  assertNeedsListed(rootTools, 'the top-level runtime');
  for (const service of generated) assertNeedsListed(service.runtime ?? [], `service "${service.name}"`);
  const entries = [...rootTools, ...generated.flatMap((service) => service.runtime ?? [])];
  assertImageInstalls(entries);
  return { generated, rootTools, entries };
}

/** Resolves the `runtime:` entries of the named services' generated builds, as writeGeneratedDockerfiles does, without
 * writing anything. Throws when an entry cannot go into an image. */
export async function resolveGeneratedRuntimes(config: PortlerConfig, serviceNames: readonly string[], signal?: AbortSignal) {
  const { generated, rootTools, entries } = generatedEntries(config, serviceNames);
  if (generated.length === 0) return { generated, rootTools: [], runtimes: new Map<string, ImageRuntime>() };
  const runtimes = await resolveImageRuntimes(entries, entries.length > 0 ? await projectLock(config) : undefined, signal);
  // Each list on its own, as each runs in its own image (or step).
  for (const [owner, list] of [['the top-level runtime', rootTools], ...generated.map((service) => [`service "${service.name}"`, service.runtime ?? []] as const)] as const) {
    const versions = new Map(list.map((entry) => [runtimes.get(entry)!.tool, runtimes.get(entry)!.version]));
    try {
      await assertElixirFits(list, versions, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error(`${owner}: ${(error as Error).message}`);
    }
  }
  return { generated, rootTools, runtimes };
}

/** Writes the Dockerfile and its ignore file for every named service with a generated build, and returns what each
 * build needs from this machine's network setup. Caller holds the lifecycle lock. */
export async function writeGeneratedDockerfiles(config: PortlerConfig, serviceNames: readonly string[], signal?: AbortSignal): Promise<Map<string, GeneratedBuild>> {
  const networks = new Map<string, GeneratedBuild>();
  const { generated, rootTools, runtimes } = await resolveGeneratedRuntimes(config, serviceNames, signal);
  if (generated.length === 0) return networks;
  // The ignore file written next to the Dockerfile replaces the project's own, which for Podman is .containerignore
  // when there is one.
  let existing: string | undefined;
  for (const name of containerEngine() === 'podman' ? ['.containerignore', '.dockerignore'] : ['.dockerignore']) {
    try {
      existing = await fs.readFile(path.join(config.projectDir, name), 'utf8');
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  for (const service of generated) {
    const dockerfile = generatedDockerfilePath(config.projectDir, service.name);
    await fs.mkdir(path.dirname(dockerfile), { recursive: true, mode: 0o700 });
    const own = imageNetwork([...new Set([...rootTools, ...(service.runtime ?? [])])].map((entry) => runtimes.get(entry)).filter((runtime) => runtime !== undefined));
    const build = renderDockerBuild(config, service, runtimes, own);
    // A copy of each install script to read, as the Dockerfile; only this build's.
    const scriptsDir = projectStatePath(config.projectDir, 'build', `${service.name}.install`);
    await fs.rm(scriptsDir, { recursive: true, force: true });
    if (build.scripts.length > 0) await fs.mkdir(scriptsDir, { recursive: true, mode: 0o700 });
    for (const script of build.scripts) await fs.writeFile(path.join(config.projectDir, script.file), script.content);
    await fs.writeFile(dockerfile, build.dockerfile);
    await fs.writeFile(dockerfileIgnorePath(config.projectDir, service.name), renderDockerignore(config, service, existing));
    networks.set(service.name, { ...own, scripts: build.scripts });
  }
  return networks;
}
