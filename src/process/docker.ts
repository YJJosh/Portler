import fs from 'node:fs';
import path from 'node:path';
import { managedVolumeMount, managedVolumeName, normalizeVolumeToken, volumeFullName, volumeLabelArgs, volumeScope } from '../config/index.ts';
import { buildGeneratedEnv, exportEnvReader, isHostEnvKey, PORTLER_INTERNAL_ENV_KEYS, resolveEnvValue, serviceViewer } from '../env/index.ts';
import { serviceTransport, transportProtocols } from '../ports/transport.ts';
import { CONTAINER_LOG_OPTIONS, IMAGE_UID } from '../constants.ts';
import { containerEngine, containerEngineCommand, engineImage, selinuxRelabel } from './engine.ts';
import { CONTAINER_STOP_SECONDS, dockerLabelArgs, PROJECT_LABEL, SERVICE_LABEL } from './ownership.ts';
import type { Assignments, DockerConfig, EnvMap, PortlerConfig, ServiceAssignment, ServiceConfig } from '../types/index.ts';
import { mirroredImage, pinnedByDigest } from '../net/images.ts';
import { containerShellCommand } from '../util/container-command.ts';

export function shellQuote(value: string): string {
  if (value === '') return "''";
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

// The engine command as a shell word.
function cli(): string {
  return shellQuote(containerEngineCommand());
}

// Only keys Portler composed (env files, root/service env, generated PORTLER_*, port_env)
// get `-e`: the inherited host env (PATH, HOME, ...) would break the container.
function dockerEnvEntries(env: EnvMap, explicitEnvKeys: ReadonlySet<string>): [string, string][] {
  const entries: [string, string][] = [];

  for (const [key, value] of Object.entries(env)) {
    // Defaults that keep local child processes non-interactive; a container owns
    // its own package-manager policy.
    if (PORTLER_INTERNAL_ENV_KEYS.has(key)) continue;

    // The PORTLER_ prefix alone never forwards a key: host controls (PORTLER_HOME, Kubernetes
    // safety overrides, ...) and host secrets belong to the Portler process, not the container.
    if (explicitEnvKeys.has(key)) entries.push([key, value]);
  }

  return entries.sort(([left], [right]) => left.localeCompare(right));
}

function containerEnvCarrier(key: string): string {
  return `PORTLER_CONTAINER_ENV_${key}`;
}

// Docker and Podman read an env file with a line scanner that stops at 64 KiB.
const ENV_FILE_LINE_BYTES = 64 * 1024 - 1;
const ENV_FILE_FD = '/dev/fd/3';
const ENV_FILE_END = 'PORTLER_CONTAINER_ENV';

/** What this machine has for each env name without portler.yml (`hostOwnEnv`). */
export type OwnEnv = Readonly<Record<string, string | undefined>>;

/** Throws when the service's env holds a value Portler cannot hand to its container: before anything is stopped or started. */
export function assertContainerEnv(service: ServiceConfig, env: EnvMap, explicitEnvKeys: ReadonlySet<string>, own: OwnEnv): void {
  carriedEnvEntries(service, env, explicitEnvKeys, own);
}

// The entries whose value cannot sit in the wrapper's env under its own name: the shell replaces it (SHELL_SET_NAMES), or the
// shell and the docker command read it themselves and this machine has another value for it. They go through an env file.
function carriedEnvEntries(service: ServiceConfig, env: EnvMap, explicitEnvKeys: ReadonlySet<string>, own: OwnEnv): [string, string][] {
  const carried = dockerEnvEntries(env, explicitEnvKeys).filter(([key, value]) => SHELL_SET_NAMES.has(key) || (isHostEnvKey(key) && own[key] !== value));
  for (const [key, value] of carried) {
    const reader = isHostEnvKey(key) ? 'the docker command on this machine reads' : 'the shell that starts docker sets';
    const reason = `Portler hands ${key} to the container in an env file, because ${reader} a variable of that name itself`;
    if (/[\r\n]/.test(value)) throw new Error(`service "${service.name}": env key ${key} has a line break in its value, and an env file holds one line per value (${reason})`);
    if (Buffer.byteLength(`${key}=${value}`) > ENV_FILE_LINE_BYTES) {
      throw new Error(`service "${service.name}": env key ${key} is longer than the ${ENV_FILE_LINE_BYTES} bytes a line of an env file can hold (${reason})`);
    }
    if (explicitEnvKeys.has(containerEnvCarrier(key)) && Object.hasOwn(env, containerEnvCarrier(key))) {
      throw new Error(`service "${service.name}": env key ${containerEnvCarrier(key)} is the name Portler hands ${key} to docker under; rename it`);
    }
  }
  return carried;
}

/** The wrapper shell's env: the service's, but for each carried key what this machine has (`own`, the same one
 * `dockerShellCommand` got), or nothing, and the container's value under the carrier name that command reads. */
export function dockerHostEnv(service: ServiceConfig, env: EnvMap, explicitEnvKeys: ReadonlySet<string>, own: OwnEnv): EnvMap {
  const output = { ...env };
  for (const [key, value] of carriedEnvEntries(service, env, explicitEnvKeys, own)) {
    output[containerEnvCarrier(key)] = value;
    const ownValue = own[key];
    if (ownValue === undefined) delete output[key];
    else output[key] = ownValue;
  }
  return output;
}

function isInside(dir: string, target: string): boolean {
  const relative = path.relative(dir, target);
  return path.isAbsolute(target) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// `target` with symlinks resolved, through its nearest folder that exists; undefined when that cannot be known
// (a symlink that leads nowhere, a folder this user cannot read).
function realPath(target: string): string | undefined {
  let current = target;
  let rest = '';
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), rest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return undefined;
    } catch {
      // Not there at all: its parent decides.
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    rest = path.join(path.basename(current), rest);
    current = parent;
  }
}

function normalizeVolume(config: PortlerConfig, volume: string): string {
  const parts = volume.split(':');
  if (parts.length < 2) return volume;

  const source = parts[0]!;
  if (source.startsWith('.')) {
    parts[0] = path.resolve(config.projectDir, source);
  } else if (source.startsWith('@')) {
    const volumeName = source.slice(1);
    if (!volumeName) throw new Error(`invalid Docker volume "${volume}": @ shorthand requires a name`);
    parts[0] = volumeFullName(volumeScope(config).prefix, volumeName, config.volumeSet);
  }
  // Only inside the project, after symlinks: relabeling a system or home directory for a container breaks the host's
  // own use of it.
  const realProject = selinuxRelabel() && path.isAbsolute(parts[0]!) ? realPath(config.projectDir) : undefined;
  const realSource = realProject === undefined ? undefined : realPath(parts[0]!);
  if (realProject !== undefined && realSource !== undefined && isInside(realProject, realSource)) {
    const options = parts.length > 2 ? parts[2]!.split(',') : [];
    if (!options.includes('z') && !options.includes('Z')) parts[2] = [...options.filter(Boolean), 'z'].join(',');
  }

  return parts.join(':');
}

// Docker creates a missing bind-mount folder; Podman refuses to start, so Portler creates it first.
function bindSourceCommands(config: PortlerConfig, docker: DockerConfig): string[] {
  if (containerEngine() !== 'podman') return [];
  const sources = docker.volumes.map((volume) => normalizeVolume(config, volume).split(':')[0]!).filter((source) => path.isAbsolute(source));
  return [...new Set(sources)].map((source) => `[ -e ${shellQuote(source)} ] || mkdir -p ${shellQuote(source)}`);
}

// Pre-creates `@name` volumes with portler.* labels so `portler volumes` finds them:
// `docker run -v` would create them unlabelled.
function ensureVolumeCommands(config: PortlerConfig, docker: DockerConfig): string[] {
  const commands: string[] = [];
  const template = shellQuote(`{{if .Labels}}{{index .Labels "${PROJECT_LABEL}"}}{{end}}`);
  const expectedOwner = shellQuote(volumeScope(config).owner);

  for (const volumeEntry of docker.volumes) {
    const rawName = managedVolumeName(volumeEntry);
    if (rawName === undefined) continue;
    const name = normalizeVolumeToken(rawName, `volume name in "${volumeEntry}"`);
    const fullNameValue = volumeFullName(volumeScope(config).prefix, name, config.volumeSet);
    const fullName = shellQuote(fullNameValue);
    const labels = volumeLabelArgs(volumeScope(config).owner, name, config.volumeSet, config.checkoutSource).map(shellQuote).join(' ');
    const foreignMessage = shellQuote(
      `[portler] error: Docker volume "${fullNameValue}" exists but is not managed by this project; refusing to mount it`,
    );
    const inUseMessage = shellQuote(
      `[portler] error: Docker volume "${fullNameValue}" is in use by a running container of another checkout or tool; ` +
        'two servers on one data directory corrupt it. Stop that stack first, or give this checkout its own data ' +
        'with --volume-set <name> or "portler volumes fork". In use by:',
    );
    const usersTemplate = shellQuote(`{{.Names}} {{.Label "${PROJECT_LABEL}"}}`);

    // A create can lose a race to another creator: `docker volume create <existing>` exits zero, Podman's fails.
    // Either way the re-inspect and the label check decide.
    commands.push(
      `if ! volume_owner=$(${cli()} volume inspect --format ${template} ${fullName} 2>/dev/null); then ` +
        `${cli()} volume create ${labels} ${fullName} >/dev/null || true; ` +
        `volume_owner=$(${cli()} volume inspect --format ${template} ${fullName}) || exit 1; fi; ` +
        `if [ "$volume_owner" != ${expectedOwner} ]; then printf '%s\\n' ${foreignMessage} >&2; exit 1; fi; ` +
        // Git worktrees share volumes (volumeScope): only one checkout's containers may run on one at a time.
        `volume_users=$(${cli()} ps --filter volume=${fullName} --format ${usersTemplate}) || exit 1; ` +
        `volume_others=$(printf '%s\\n' "$volume_users" | while IFS= read -r user; do ` +
        `[ -z "$user" ] || [ "\${user#* }" = ${shellQuote(config.projectDir)} ] || printf '%s\\n' "\${user%% *}"; done); ` +
        `if [ -n "$volume_others" ]; then printf '%s %s\\n' ${inUseMessage} "$volume_others" >&2; exit 1; fi`,
    );
  }

  return commands;
}

/**
 * An image built from `runtime:` runs as IMAGE_UID. A managed volume that an image running as root filled (an earlier
 * build of the service, or a new `nocopy` volume) belongs to root, so the service could not write to it: Portler gives
 * its root-owned files to IMAGE_UID (files
 * of another user, such as a database sharing the volume, keep theirs). Only `@name` volumes, whose label
 * ensureVolumeCommands checked, and only when the volume's top folder belongs to root. The top folder changes last, so
 * a stopped change goes on at the next start. A new volume
 * takes the owner of its mount folder in the image, which already is IMAGE_UID. One container checks and changes
 * the owner, so both see the same volume; it carries the project label, which the in-use check of a sibling service
 * on the same volume accepts.
 */
function runtimeVolumeOwnerCommands(config: PortlerConfig, docker: DockerConfig): string[] {
  const labels = dockerLabelArgs(config.projectDir).map(shellQuote).join(' ');
  const script = 'set -e; uid=$(stat -c %u "$1"); [ "$uid" != 0 ] || { printf \'%s\\n\' "$2" >&2; find "$1" -depth -xdev -uid 0 -exec chown -h "$3" {} +; }';
  return ownerCheckedVolumes(config, docker).map(({ fullName, destination, nocopy }) => {
    // nocopy as in the service's mount: the check must not copy the image's files into a new volume.
    const volume = shellQuote(`${fullName}:${destination}${nocopy ? ':nocopy' : ''}`);
    return `${cli()} run --rm --init --network none --user 0 --entrypoint sh ${labels} -v ${volume} ${shellQuote(docker.image)} ` +
      `-c ${shellQuote(script)} sh ${shellQuote(destination)} ${shellQuote(volumeOwnerNotice(fullName))} ${IMAGE_UID}:${IMAGE_UID}`;
  });
}

function ownerCheckedVolumes(config: PortlerConfig, docker: DockerConfig): Array<{ fullName: string; destination: string; nocopy: boolean }> {
  // Not for a pinned --image, which may run as another user or lack sh, stat and find.
  if (!docker.build?.generated) return [];
  return docker.volumes.flatMap((volumeEntry) => {
    const mount = managedVolumeMount(volumeEntry);
    const options = volumeEntry.split(':').slice(2).join(',').split(',');
    // A read-only mount needs no write access.
    if (!mount || !mount.destination.startsWith('/') || options.includes('ro')) return [];
    return [{ fullName: volumeFullName(volumeScope(config).prefix, mount.name, config.volumeSet), destination: mount.destination, nocopy: options.includes('nocopy') }];
  });
}

function volumeOwnerNotice(fullName: string): string {
  return `[portler] volume "${fullName}" belongs to root; giving it to user ${IMAGE_UID}, which the image built from runtime: runs as`;
}

/** The owner notices the `docker run` script of `service` can print before its container starts, as printed. */
export function volumeOwnerNotices(config: PortlerConfig, docker: DockerConfig): string[] {
  return [...new Set(ownerCheckedVolumes(config, docker).map(({ fullName }) => volumeOwnerNotice(fullName)))];
}

function buildArgCarrier(key: string): string {
  return `PORTLER_BUILD_ARG_${key}`;
}

/**
 * Env the service shell needs besides the service's own: the build arg values that `dockerShellCommand` reads by name.
 * On the command line they would show in `ps` and /proc/<pid>/cmdline to every local user while the service runs.
 */
export function dockerShellEnv(config: PortlerConfig, service: ServiceConfig, assignments: Assignments, baseEnv: EnvMap = {}): EnvMap {
  const build = service.docker?.build;
  if (!build || build.generated) return {};
  // Build args resolve as the image runs (`${db.address}` is the project-network alias). Exports
  // read the exporter's effective env, not the config alone (no shell, .env or mode overrides).
  const resolveOptions = { config, viewer: serviceViewer(config, service), self: service.name,
    exportEnv: exportEnvReader(config, baseEnv, buildGeneratedEnv(assignments, config), assignments) };
  return Object.fromEntries(
    Object.entries(build.args).map(([key, value]) => [buildArgCarrier(key), resolveEnvValue(value, assignments, { ...resolveOptions, envValue: true })]),
  );
}

function dockerBuildCommand(config: PortlerConfig, service: ServiceConfig): string | undefined {
  const docker = service.docker;
  const build = docker?.build;
  // A generated image is built before the service starts, outside its readiness timeout.
  if (!docker || !build || build.generated || build.prebuilt) return undefined;

  const args = [containerEngineCommand(), 'build', '-t', docker.image];

  if (build.dockerfile) {
    const dockerfilePath = path.isAbsolute(build.dockerfile)
      ? build.dockerfile
      : path.resolve(config.projectDir, build.context, build.dockerfile);
    args.push('-f', dockerfilePath);
  }
  if (build.target) args.push('--target', build.target);

  const keys = Object.keys(build.args);
  for (const key of keys) args.push('--build-arg', key);
  args.push(path.resolve(config.projectDir, build.context));

  const command = args.map(shellQuote).join(' ');
  if (keys.length === 0) return command;
  const set = (key: string) => `${key}="$${buildArgCarrier(key)}"`;
  // `sh` may refuse or ignore an assignment to a name it sets itself (bash: `UID: readonly variable`), so `env` sets
  // those. Its command line holds the value only until it execs docker.
  const shellOwned = (key: string) => SHELL_SET_NAMES.has(key) || SHELL_IGNORED_EXPORTS.has(key);
  const exported = keys.filter((key) => !shellOwned(key));
  const viaEnv = keys.filter(shellOwned);
  const exports = exported.length > 0 ? `export ${exported.map(set).join(' ')}; ` : '';
  const envPrefix = viaEnv.length > 0 ? `env ${viaEnv.map(set).join(' ')} ` : '';
  // A subshell, so a build arg does not replace the service env value of the same name that `docker run` reads.
  return `( ${exports}exec ${envPrefix}${command} )`;
}

// Limits what the engine keeps of the container's output. Docker refuses to start a container when its log driver does
// not know the options, so the host's driver decides, and a host that logs elsewhere keeps doing so. Podman takes
// max-size with every driver and has no max-file.
function logLimitWord(): string {
  if (containerEngine() === 'podman') return `--log-opt max-size=${CONTAINER_LOG_OPTIONS['max-size']}`;
  const flags = Object.entries(CONTAINER_LOG_OPTIONS).map(([key, value]) => `--log-opt ${key}=${value}`).join(' ');
  const template = `{{if or (eq .LoggingDriver "json-file") (eq .LoggingDriver "local")}}${flags}{{end}}`;
  return `$(${cli()} info --format ${shellQuote(template)} 2>/dev/null)`;
}

function dockerRunCommand(
  config: PortlerConfig,
  service: ServiceConfig,
  env: EnvMap,
  explicitEnvKeys: ReadonlySet<string>,
  assignment: ServiceAssignment | undefined,
  own: OwnEnv,
): string {
  const docker = service.docker;
  if (!docker) throw new Error(`service "${service.name}" is not a Docker service`);

  // Tools that wrap the engine command match on this start; every other option comes after it.
  const start = [containerEngineCommand(), 'run', '--rm', '--name', docker.containerName];
  const args = [
    ...dockerLabelArgs(config.projectDir, service.name),
    '--network',
    config.dockerNetwork,
    '--network-alias',
    service.name,
    // Docker on Linux has no host.docker.internal unless added (Docker Desktop defines it); Podman adds it itself.
    ...(process.platform === 'linux' && containerEngine() === 'docker' ? ['--add-host', 'host.docker.internal:host-gateway'] : []),
  ];

  if (assignment && service.port !== undefined) {
    for (const protocol of transportProtocols(serviceTransport(service))) {
      // Docker publishes TCP when no protocol is given; keep that spelling for TCP.
      args.push('-p', `${assignment.host}:${assignment.port}:${service.port}${protocol === 'udp' ? '/udp' : ''}`);
    }
  }

  // Names only: Docker copies each value from the environment Portler spawns this command with. A value on the
  // command line would show in `ps` and /proc/<pid>/cmdline to every local user while the container runs.
  const carried = new Map(carriedEnvEntries(service, env, explicitEnvKeys, own));
  // An empty value is written out: Podman 4.7.0 reads an empty env-file line as "take the value from my own env".
  const inFile = [...carried].filter(([, value]) => value !== '').map(([key]) => key);
  for (const [key] of dockerEnvEntries(env, explicitEnvKeys)) {
    if (!carried.has(key)) args.push('-e', key);
    else if (carried.get(key) === '') args.push('-e', `${key}=`);
  }
  if (inFile.length > 0) args.push('--env-file', ENV_FILE_FD);

  for (const volume of docker.volumes) {
    args.push('-v', normalizeVolume(config, volume));
  }

  // A shell as PID 1 ignores SIGTERM, so `docker stop` would always wait its full timeout; Docker's init
  // passes the signal on. An image's own entrypoint (a database) stays PID 1 and shuts down cleanly.
  if (docker.command) args.push('--init');

  // A name pinned by digest runs under the mirror's name: Docker cannot tag it as written, and the digest is the same.
  args.push(engineImage(!docker.build && pinnedByDigest(docker.image) ? mirroredImage(docker.image) : docker.image, docker.build !== undefined));

  if (docker.command) {
    args.push('sh', '-lc', containerShellCommand(docker.command));
  }

  const command = [...start.map(shellQuote), logLimitWord(), ...args.map(shellQuote)].join(' ');
  if (inFile.length === 0) return command;
  // A here-document, so the shell writes the values itself: no file stays behind, and the command line holds only names.
  // Docker and Podman take the rest of a `KEY=value` line as the value, unchanged (Podman 4.7.0 alone reads quotes and `#` as syntax).
  const lines = inFile.map((key) => `${key}=\${${containerEnvCarrier(key)}}`);
  return `${command} 3<<${ENV_FILE_END}\n${lines.join('\n')}\n${ENV_FILE_END}`;
}

// An image Docker pulls, through the registry mirror a rule names: pulled under the mirror's name and tagged with its
// own, only when Docker does not have it. An image only this machine has (`docker build -t`, `docker load`) runs as it is,
// and `ps` shows the name as written.
function mirrorPull(image: string): string | undefined {
  const mirrored = mirroredImage(image);
  if (mirrored === image || pinnedByDigest(image)) return undefined;
  // Podman tags a bare name as localhost/…; the run asks for engineImage's name, so the tag is that one.
  const [own, from] = [shellQuote(engineImage(image)), shellQuote(mirrored)];
  return `{ ${cli()} image inspect ${own} >/dev/null 2>&1 || { ${cli()} pull ${from} && ${cli()} tag ${from} ${own}; }; }`;
}

// "<id> <owner label>" from one inspect, so the removed ID is the one whose label was
// checked: a name can be re-pointed between two commands, an ID cannot. The owner label is printed only when the
// service label names this service: another service's container of the same name (a container_name moved in
// portler.yml while it ran) counts as foreign, so its volumes stay. `or`: Docker prints a missing label as `<no value>`.
function containerIdentityTemplate(serviceName: string): string {
  return `{{.Id}} {{if .Config.Labels}}{{if eq (or (index .Config.Labels "${SERVICE_LABEL}") "") ${JSON.stringify(serviceName)}}}{{index .Config.Labels "${PROJECT_LABEL}"}}{{end}}{{end}}`;
}

// Network labels sit at the top level, not under .Config.
function networkOwnerTemplate(): string {
  return `{{if .Labels}}{{index .Labels "${PROJECT_LABEL}"}}{{end}}`;
}

// Splits containerIdentityTemplate's output; owner may be empty.
const SPLIT_IDENTITY = 'cid=${info%% *}; owner=${info#* }';

// Stops, then removes a leftover container of our name by ID, only if labelled ours; a foreign one aborts
// the start. `-v` drops its anonymous volumes, as `--rm` would. A stopped `--rm` container removes itself,
// so the name is only free once it is gone (up to 10 s).
function preflightRemoveContainer(config: PortlerConfig, serviceName: string, containerName: string): string {
  const name = shellQuote(containerName);
  const template = shellQuote(containerIdentityTemplate(serviceName));

  return (
    `if info=$(${cli()} inspect --type container --format ${template} ${name} 2>/dev/null); then ` +
    `${SPLIT_IDENTITY}; ` +
    `if [ "$owner" != ${shellQuote(config.projectDir)} ]; then ` +
    `printf '%s\\n' ${shellQuote(
      `[portler] error: container "${containerName}" exists but is not managed by this service; refusing to remove it. ` +
        'If it is another service\'s of this project, stop that one with "portler down <service>"; otherwise rename it, ' +
        'remove it yourself, or set container_name.',
    )} >&2; ` +
    'exit 1; fi; ' +
    `${cli()} stop -t ${CONTAINER_STOP_SECONDS} "$cid" >/dev/null 2>&1; ` +
    `${cli()} rm -f -v "$cid" >/dev/null 2>&1; ` +
    `n=0; while [ "$n" -lt 100 ]; do ${cli()} inspect --type container "$cid" >/dev/null 2>&1 || break; sleep 0.1; n=$((n + 1)); done; fi`
  );
}

// Exit trap: stops, then removes our own container by ID, never a foreign one.
function trapRemoveContainer(config: PortlerConfig, serviceName: string, containerName: string): string {
  const name = shellQuote(containerName);
  const template = shellQuote(containerIdentityTemplate(serviceName));

  return (
    `if info=$(${cli()} inspect --type container --format ${template} ${name} 2>/dev/null); then ` +
    `${SPLIT_IDENTITY}; ` +
    `if [ "$owner" = ${shellQuote(config.projectDir)} ]; then ${cli()} stop -t ${CONTAINER_STOP_SECONDS} "$cid" >/dev/null 2>&1; ` +
    `${cli()} rm -f -v "$cid" >/dev/null 2>&1 || true; fi; fi`
  );
}

// A foreign network aborts the start. Re-inspect after a create: a parallel `docker network
// create` may have won the race; a failing final inspect exits with docker's error.
function ensureNetwork(config: PortlerConfig): string {
  const network = shellQuote(config.dockerNetwork);
  const project = shellQuote(config.projectDir);
  const template = shellQuote(networkOwnerTemplate());
  const labels = dockerLabelArgs(config.projectDir).map(shellQuote).join(' ');

  return (
    `if ! net_owner=$(${cli()} network inspect --format ${template} ${network} 2>/dev/null); then ` +
    `${cli()} network create ${labels} ${network} >/dev/null 2>&1 || true; ` +
    `net_owner=$(${cli()} network inspect --format ${template} ${network}) || exit 1; ` +
    'fi; ' +
    `if [ "$net_owner" != ${project} ]; then ` +
    `printf '%s\\n' ${shellQuote(
      `[portler] error: Docker network "${config.dockerNetwork}" exists but is not managed by this project; ` +
        'refusing to use it. Set docker_network in portler.yml, or remove it.',
    )} >&2; ` +
    'exit 1; fi'
  );
}

/** Names `sh` (dash, or bash as sh) overwrites in its own environment, whatever it inherited. Exact names only:
 * any other one, a `BASH_API_TOKEN` too, keeps its value off the command line. */
const SHELL_SET_NAMES: ReadonlySet<string> = new Set([
  'BASH',
  'BASHOPTS',
  'BASHPID',
  'BASH_ARGV0',
  'BASH_COMMAND',
  'BASH_EXECUTION_STRING',
  'BASH_MONOSECONDS',
  'BASH_SUBSHELL',
  'BASH_VERSINFO',
  'BASH_VERSION',
  'COMP_WORDBREAKS',
  'EPOCHREALTIME',
  'EPOCHSECONDS',
  'HISTCMD',
  'IFS',
  'LINENO',
  'OLDPWD',
  'OPTERR',
  'OPTIND',
  'PPID',
  'PS1',
  'PS2',
  'PWD',
  'RANDOM',
  'SHELLOPTS',
  'SHLVL',
  'SRANDOM',
  '_',
]);

/** Names bash refuses (UID, EUID: readonly) or keeps for itself on `export NAME=value`, though it passes an inherited value on. */
const SHELL_IGNORED_EXPORTS: ReadonlySet<string> = new Set([
  'BASH_ALIASES',
  'BASH_ARGC',
  'BASH_ARGV',
  'BASH_CMDS',
  'BASH_LINENO',
  'BASH_SOURCE',
  'DIRSTACK',
  'EUID',
  'FUNCNAME',
  'GROUPS',
  'SECONDS',
  'UID',
]);

/** Build (if set), owned network and volumes, stale-container removal, then the run with a cleanup trap. */

export function dockerShellCommand(
  config: PortlerConfig,
  service: ServiceConfig,
  env: EnvMap,
  explicitEnvKeys: ReadonlySet<string>,
  assignment: ServiceAssignment | undefined,
  // The same one `dockerHostEnv` gets: the two must agree on which names go through the env file.
  own: OwnEnv,
): string {
  const docker = service.docker;
  if (!docker) throw new Error(`service "${service.name}" is not a Docker service`);

  const build = dockerBuildCommand(config, service);
  const run = dockerRunCommand(config, service, env, explicitEnvKeys, assignment, own);
  // Each check in a subshell: `docker run` takes env values by name from this shell, so a variable a check
  // sets (`info`, `net_owner`) must not replace a service's env value of that name.
  const checks = [ensureNetwork(config), ...ensureVolumeCommands(config, docker), ...bindSourceCommands(config, docker), ...runtimeVolumeOwnerCommands(config, docker), preflightRemoveContainer(config, service.name, docker.containerName)];
  const commands = [
    build,
    docker.build ? undefined : mirrorPull(docker.image),
    ...checks.map((check) => `( ${check} )`),
    `trap ${shellQuote(trapRemoveContainer(config, service.name, docker.containerName))} EXIT INT TERM`,
    run,
  ].filter((command): command is string => Boolean(command));

  return commands.join(' && ');
}
