import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  managedVolumeName,
  normalizeVolumeSet,
  normalizeVolumeToken,
  VOLUME_SET_SEPARATOR,
  volumeFullName,
  volumeLabelArgs,
  volumeScope,
} from '../config/index.ts';
import { CONFIG_FILE_NAMES } from '../config/loader.ts';
import { ownershipVerdict, parseInspectLabels, PROJECT_LABEL } from '../process/ownership.ts';
import type { OwnershipVerdict } from '../process/ownership.ts';
import { shellQuote } from '../process/docker.ts';
import { mirroredImage } from '../net/images.ts';
import { globalStatePath } from '../ports/locations.ts';
import { dockerOrThrow, ensureDockerRunning, runDocker } from './docker.ts';
import type { DockerCommandOptions } from './docker.ts';
import { containerEngine, containerEngineCommand, engineCommandHint, engineImage } from '../process/engine.ts';
import type { PortlerConfig } from '../types/index.ts';
import { sleep } from '../util/sleep.ts';

const COPY_IMAGE = 'alpine:3';
const KILL_RETRY_MS = 500;

// Random per fork attempt: the project label cannot tell concurrent forks apart, and `docker volume create`
// succeeds for an existing name, so only this proves the attempt created the target and may roll it back.
export const FORK_ATTEMPT_LABEL = 'portler.fork-attempt';

export interface ProjectVolume {
  fullName: string;
  /** Short name as declared in portler.yml. */
  name: string;
  volumeSet?: string;
  driver?: string;
  /** Human-readable size from `docker system df -v` (or Podman's), when available. */
  size?: string;
  usedBy: string[];
  /** Services declaring this volume in portler.yml (empty for undeclared leftovers). */
  services: string[];
  /** False for volumes declared in portler.yml that Docker has not created yet. */
  exists: boolean;
}

export interface ForkResult {
  source: string;
  target: string;
  volumeSet: string;
}

export function parseProjectVolumeName(
  config: PortlerConfig,
  fullName: string,
): { name: string; volumeSet?: string } | undefined {
  const prefix = volumeScope(config).prefix;
  if (!fullName.startsWith(prefix)) return undefined;

  const rest = fullName.slice(prefix.length);
  const separatorIndex = rest.indexOf(VOLUME_SET_SEPARATOR);
  if (separatorIndex === -1) return { name: rest };

  return {
    name: rest.slice(0, separatorIndex),
    volumeSet: rest.slice(separatorIndex + VOLUME_SET_SEPARATOR.length),
  };
}

/** Accepts the full name, the portler.yml short name (`postgres-data`, `@` optional) or one with a set
 * (`postgres-data--migration`). Bare short names follow the active volume set. */
export function resolveVolumeName(config: PortlerConfig, volumeArg: string): string {
  const prefix = volumeScope(config).prefix;
  if (volumeArg.startsWith(prefix)) return volumeArg;
  if (volumeArg.startsWith('portler-')) {
    throw new Error(`volume "${volumeArg}" does not belong to this project (expected prefix "${prefix}")`);
  }

  const short = volumeArg.startsWith('@') ? volumeArg.slice(1) : volumeArg;
  const separatorIndex = short.indexOf(VOLUME_SET_SEPARATOR);

  if (separatorIndex === -1) {
    return volumeFullName(volumeScope(config).prefix, normalizeVolumeToken(short, 'volume name'), config.volumeSet);
  }

  const name = normalizeVolumeToken(short.slice(0, separatorIndex), 'volume name');
  const writtenSet = short.slice(separatorIndex + VOLUME_SET_SEPARATOR.length);
  // An empty set would name the base volume, not the set someone forgot to type.
  if (!writtenSet.trim()) throw new Error(`the volume set must not be empty in "${volumeArg}"; write ${name}--<set>, or ${name} alone`);
  const volumeSet = normalizeVolumeSet(writtenSet);
  return volumeFullName(volumeScope(config).prefix, name, volumeSet);
}

function declaredServicesFor(config: PortlerConfig, volumeName: string): string[] {
  return config.volumes.find((volume) => volume.name === volumeName)?.services ?? [];
}

/** The sizes in the "Local Volumes" part of `podman system df -v`, which takes no --format with -v. */
export function podmanVolumeSizes(text: string): Map<string, string> {
  const sizes = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  // The last part: a container's command, printed earlier, may hold the same words.
  const start = lines.findLastIndex((line) => line.trim() === 'Local Volumes space usage:');
  if (start < 0 || lines[start + 2]?.trim().split(/\s{2,}/).join('|') !== 'VOLUME NAME|LINKS|SIZE') return sizes;
  // One line per volume up to a blank line.
  for (const line of lines.slice(start + 3)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 3) break;
    sizes.set(fields[0]!, fields[2]!);
  }
  return sizes;
}

/** The engine command that prints volume sizes; `parseVolumeSizes` reads its output. */
export function volumeSizesCommand(): string[] {
  return containerEngine() === 'podman' ? ['system', 'df', '-v'] : ['system', 'df', '-v', '--format', '{{ json .Volumes }}'];
}

export function parseVolumeSizes(stdout: string): Map<string, string> {
  if (containerEngine() === 'podman') return podmanVolumeSizes(stdout);
  const sizes = new Map<string, string>();
  try {
    const entries: unknown = JSON.parse(stdout);
    if (!Array.isArray(entries)) return sizes;
    for (const entry of entries) {
      if (typeof entry === 'object' && entry !== null) {
        const { Name, Size } = entry as { Name?: unknown; Size?: unknown };
        if (typeof Name === 'string' && typeof Size === 'string') sizes.set(Name, Size);
      }
    }
  } catch {
    // Older Docker versions render this format differently; sizes stay blank.
  }
  return sizes;
}

async function volumeSizes(): Promise<Map<string, string>> {
  const result = await runDocker(volumeSizesCommand());
  return result.code === 0 ? parseVolumeSizes(result.stdout) : new Map();
}

// A failed query throws: it is no proof that nothing uses the volume, so fork and remove refuse.
// `bestEffort` (the `volumes` listing) shows nobody instead.
export async function containersUsing(fullName: string, bestEffort = false): Promise<string[]> {
  const query = ['ps', '--filter', `volume=${fullName}`, '--format', '{{.Names}}'];
  let output: string;
  if (bestEffort) {
    const result = await runDocker(query);
    if (result.code !== 0) return [];
    output = result.stdout;
  } else {
    output = await dockerOrThrow(query);
  }
  return output.split('\n').map((line) => line.trim()).filter(Boolean);
}

/** Existing volumes with the project prefix, plus declared ones Docker has not created yet (exists: false). */
export async function listProjectVolumes(config: PortlerConfig): Promise<ProjectVolume[]> {
  await ensureDockerRunning();

  const scope = volumeScope(config);
  const prefix = scope.prefix;
  // A named production project lists only volumes labelled as its own, not every prefix
  // match. Development matches the prefix, so it also shows unlabelled volumes `remove` refuses.
  const labelFilter = config.production && config.name ? ['--filter', `label=${PROJECT_LABEL}=${scope.owner}`] : [];
  const output = await dockerOrThrow(['volume', 'ls', ...labelFilter, '--format', '{{.Name}}\t{{.Driver}}']);
  const sizes = await volumeSizes();
  const volumes: ProjectVolume[] = [];

  for (const line of output.split('\n')) {
    const [fullName, driver] = line.trim().split('\t');
    if (!fullName) continue;
    const parsed = parseProjectVolumeName(config, fullName);
    if (!parsed) continue;

    volumes.push({
      fullName,
      name: parsed.name,
      volumeSet: parsed.volumeSet,
      driver,
      size: sizes.get(fullName),
      usedBy: await containersUsing(fullName, true),
      services: declaredServicesFor(config, parsed.name),
      exists: true,
    });
  }

  for (const declared of config.volumes) {
    const fullName = volumeFullName(volumeScope(config).prefix, declared.name, config.volumeSet);
    if (volumes.some((volume) => volume.fullName === fullName)) continue;

    volumes.push({
      fullName,
      name: declared.name,
      volumeSet: config.volumeSet,
      usedBy: [],
      services: declared.services,
      exists: false,
    });
  }

  return volumes.sort(
    (left, right) => left.name.localeCompare(right.name) || (left.volumeSet ?? '').localeCompare(right.volumeSet ?? ''),
  );
}

async function volumeExists(fullName: string): Promise<boolean> {
  const result = await runDocker(['volume', 'inspect', fullName]);
  return result.code === 0;
}

/** Copies a volume into a new `--<set>` variant. Refuses a source a running container mounts unless `force`;
 * rolls back the target if the copy fails. */
export async function forkVolume(config: PortlerConfig, volumeArg: string, rawNewSet: string, force = false): Promise<ForkResult> {
  refuseUnlinkedWorktree(config);
  await ensureDockerRunning();

  const newSet = normalizeVolumeSet(rawNewSet);
  if (!newSet) throw new Error('fork requires a new volume set name, e.g. "portler volumes fork postgres-data migration"');

  const source = resolveVolumeName(config, volumeArg);
  const parsed = parseProjectVolumeName(config, source)!;
  const target = volumeFullName(volumeScope(config).prefix, parsed.name, newSet);

  if (target === source) throw new Error(`volume "${volumeArg}" already is the "${newSet}" variant`);
  if (!(await volumeExists(source))) {
    throw new Error(`volume not found: ${source}. Run "portler volumes" to see this project's volumes.`);
  }
  if ((await volumeOwnership(source, volumeScope(config).owner)) !== 'owned') {
    throw new Error(
      `source volume ${source} is not labelled as this project's (${PROJECT_LABEL}=${volumeScope(config).owner}); refusing to read or copy it`,
    );
  }
  if (await volumeExists(target)) {
    throw new Error(`target volume already exists: ${target}. Remove it first with "portler volumes remove ${parsed.name}${VOLUME_SET_SEPARATOR}${newSet}"`);
  }

  // A file copy of a running database's volume can be silently broken.
  const users = await containersUsing(source);
  if (users.length > 0 && !force) {
    throw new Error(
      `volume ${source} is in use by ${users.join(', ')}, and a copy of a running database can be broken. ` +
        'Stop the services that use it (portler down) or pass --force to copy it anyway.',
    );
  }
  if (users.length > 0) {
    process.stderr.write(`[portler] warning: volume ${source} is mounted by ${users.join(', ')}; the copy may be inconsistent.\n`);
  }

  await ensureCopyImage();
  await copyIntoNewVolume(source, target, volumeScope(config).owner, volumeLabelArgs(volumeScope(config).owner, parsed.name, newSet, config.checkoutSource));
  return { source, target, volumeSet: newSet };
}

/** A linked checkout's copy in progress, by target volume (seedCheckoutVolumes): one still there after the copy
 * ended was interrupted, and its target holds part of the data. */
export function copyRecordPath(target: string): string {
  return globalStatePath('copies', `${target}.json`);
}

/** Exists while a batch of copies runs; removing it marks all of them done at once. Never a volume's name. */
export function copyBatchPath(batch: string): string {
  return globalStatePath('copies', `batch-${batch}`);
}

/** Removes a target's record, and its batch marker once no record names that batch. */
export async function dropCopyRecord(target: string): Promise<void> {
  let batch: unknown;
  try {
    batch = (JSON.parse(await fs.readFile(copyRecordPath(target), 'utf8')) as { batch?: unknown }).batch;
  } catch {
    batch = undefined;
  }
  await fs.rm(copyRecordPath(target), { force: true });
  if (typeof batch !== 'string') return;
  // When unsure whether another record names the batch, the marker stays: without it, that record would count as done.
  const dir = path.dirname(copyRecordPath(target));
  const others = await fs.readdir(dir).catch(() => undefined);
  if (others === undefined) return;
  for (const name of others.filter((entry) => entry.endsWith('.json'))) {
    const text = await fs.readFile(path.join(dir, name), 'utf8').catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? '' : undefined));
    if (text === undefined || text.includes(`"${batch}"`)) return;
  }
  await fs.rm(copyBatchPath(batch), { force: true });
}

/** Pulls the image of the copy container now, so a pull does not happen while containers are paused for the copy.
 * Through the registry mirror an image rule names, tagged as `alpine:3`, as `up` does for an `image:` service. */
export async function ensureCopyImage(signal?: AbortSignal): Promise<void> {
  // The name the copy runs with: Podman would store a bare tag as localhost/alpine:3.
  const image = engineImage(COPY_IMAGE);
  if ((await runDocker(['image', 'inspect', image])).code === 0) return;
  const mirrored = mirroredImage(COPY_IMAGE);
  try {
    await dockerOrThrow(['pull', mirrored === COPY_IMAGE ? image : mirrored], { signal });
    if (mirrored !== COPY_IMAGE) await dockerOrThrow(['tag', mirrored, image], { signal });
  } catch (error) {
    if (signal?.aborted) throw new Error(`interrupted (${String(signal.reason)}) while pulling ${COPY_IMAGE}`);
    throw error;
  }
}

/** Creates `target` with `labelArgs` (which must make it `owner`'s) and copies `source` into it with `cp -a` in a
 * throwaway container. Refuses a target that exists or that another attempt created; rolls back only its own.
 * `signal` kills the copy container (then rolls back). */
export async function copyIntoNewVolume(
  source: string,
  target: string,
  owner: string,
  labelArgs: string[],
  attempt = randomUUID(),
  signal?: AbortSignal,
): Promise<void> {
  const created = await runDocker([
    'volume',
    'create',
    ...labelArgs,
    '--label',
    `${FORK_ATTEMPT_LABEL}=${attempt}`,
    target,
  ], { detached: true });

  // A failed inspect counts as not ours.
  const createdByThisAttempt = async (): Promise<boolean> => {
    const labels = await volumeLabels(target, { detached: true }).catch(() => null);
    return labels !== null && ownershipVerdict(labels, owner) === 'owned' && labels[FORK_ATTEMPT_LABEL] === attempt;
  };
  // Re-check right before removing: the name can be recreated between Docker calls,
  // and a concurrent fork's target carries the project label too.
  const rollback = async (): Promise<boolean> => {
    if (!(await createdByThisAttempt())) return false;
    return (await runDocker(['volume', 'rm', target], { detached: true })).code === 0;
  };

  // `docker volume create` succeeds for an existing volume and keeps its labels, so a
  // volume that won the race (foreign or another fork's) is never copied into or rolled back.
  const labels = await volumeLabels(target, { detached: true });
  if (labels !== null && ownershipVerdict(labels, owner) !== 'owned') {
    throw new Error(`target volume ${target} appeared during creation but is not owned by this project; refusing to overwrite it`);
  }
  if (labels !== null && labels[FORK_ATTEMPT_LABEL] !== attempt) {
    throw new Error(
      `another fork created target volume ${target} at the same time; refusing to copy into it. ` +
        `Check it with "portler volumes" once that fork has finished.`,
    );
  }
  if (created.code !== 0) {
    await rollback();
    const detail = created.stderr.trim() || created.stdout.trim() || `exit code ${created.code}`;
    throw new Error(`"${containerEngineCommand()} volume create" failed: ${detail}`);
  }
  if (labels === null) throw new Error(`target volume ${target} disappeared right after it was created; refusing to continue`);

  // The container started just below in this process, named by this attempt: `cp` runs as its PID 1 and ignores
  // SIGINT, so only `docker kill` stops it. Retried until `docker run` returns, as the container may not exist yet.
  const container = `portler-copy-${attempt}`;
  let copying = true;
  const kill = async (): Promise<void> => {
    while (copying) {
      await runDocker(['kill', container], { detached: true }).catch(() => undefined);
      await sleep(KILL_RETRY_MS);
    }
  };
  const onAbort = (): void => void kill();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    await dockerOrThrow([
      'run',
      '--rm',
      '--name',
      container,
      '-v',
      `${source}:/from:ro`,
      '-v',
      `${target}:/to`,
      engineImage(COPY_IMAGE),
      'sh',
      '-c',
      'cd /from && cp -a . /to',
    ], { detached: true });
    copying = false;
    // A signal that came too early for `docker kill` still stops the copy here.
    signal?.throwIfAborted();
  } catch (error) {
    copying = false;
    const removed = await rollback();
    if (signal?.aborted) {
      throw new Error(`copying volume data was interrupted (${String(signal.reason)}); ${removed ? 'the partial copy is removed' : `the partial copy ${target} is left, and the next up copies again`}`);
    }
    throw new Error(`copying volume data failed: ${(error as Error).message}`);
  } finally {
    copying = false;
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Decided by the project label; a volume's name alone is not proof of ownership. */
export async function volumeOwnership(fullName: string, volumeRoot: string): Promise<OwnershipVerdict> {
  const labels = await volumeLabels(fullName);
  return labels === null ? 'absent' : ownershipVerdict(labels, volumeRoot);
}

// Empty when unlabelled, null when the volume does not exist.
export async function volumeLabels(fullName: string, options: DockerCommandOptions = {}): Promise<Record<string, string> | null> {
  const result = await runDocker(['volume', 'inspect', '--format', '{{json .Labels}}', fullName], options);
  if (result.code !== 0) {
    // Not a bare "not found": docker says "context … not found" when it cannot reach a daemon at all.
    if (/no such volume/i.test(result.stderr)) return null;
    throw new Error(
      `could not determine ownership of Docker volume ${fullName}: ` +
        (result.stderr.trim().split('\n')[0] || `${containerEngineCommand()} volume inspect exited ${result.code}`),
    );
  }

  return parseInspectLabels(result.stdout);
}

/** The set a `volumes fork-set` copies into `target` while its batch is not done, from its copy record, when `labels`
 * (the target's) carry that copy's attempt: a volume `up` made later under the name is not that copy. */
export async function unfinishedForkSet(target: string, labels: Record<string, string>): Promise<string | undefined> {
  let record: { attempt?: unknown; batch?: unknown; forkSet?: unknown };
  try {
    record = JSON.parse(await fs.readFile(copyRecordPath(target), 'utf8')) as typeof record;
  } catch {
    return undefined;
  }
  if (typeof record.forkSet !== 'string' || typeof record.batch !== 'string' || labels[FORK_ATTEMPT_LABEL] !== record.attempt) return undefined;
  return existsSync(copyBatchPath(record.batch)) ? record.forkSet : undefined;
}

/** `portler volumes <rest>` with the `--file` and `--prod` that give `config`'s volume scope. */
export function scopedVolumesCommand(config: PortlerConfig, rest: string): string {
  // Without --file, Portler reads the first of these that exists; any other file must be named again.
  const found = CONFIG_FILE_NAMES.map((name) => path.join(config.projectDir, name)).find((filePath) => existsSync(filePath));
  const file = config.filePath === found ? [] : ['--file', shellQuote(path.relative(config.projectDir, config.filePath))];
  return ['portler', 'volumes', rest, ...file, ...(config.production ? ['--prod'] : [])].join(' ');
}

/** Throws for a git worktree whose link git cannot follow, while its volumes would be named for its own folder: one
 * made now would never carry the source's label, so after the repair no checkout lists it and `volumes prune` never
 * deletes it. Under --prod on a server copy the volumes are named for the main checkout's path, which is fine. */
export function refuseUnlinkedWorktree(config: PortlerConfig): void {
  const unlinked = config.unlinkedWorktree;
  if (unlinked === undefined || volumeScope(config).owner !== config.projectDir) return;
  // Its development volumes; with `share` and under --prod they were the main checkout's.
  const earlier = unlinked.from !== undefined && !config.production && config.worktreeVolumes !== 'share';
  throw new Error(earlier ? `${unlinked.reason} Its data from before the move stays in the volumes made for ${unlinked.from}.` : unlinked.reason);
}

/** Throws, naming each volume, its `portler.project` label and the owner expected, when an `@` volume of the services
 * exists in the active set but is not labelled as this project's: the `docker run` script would refuse it and the
 * service would die at once, or when one holds part of a `volumes fork-set` copy, and for a moved git worktree before
 * `git worktree repair`. Volumes that do not exist yet pass. */
export async function assertVolumesOwned(config: PortlerConfig, serviceNames: readonly string[]): Promise<void> {
  const dockerNames = serviceNames.filter((name) => config.services[name]?.docker !== undefined);
  if (managedVolumesFor(config, dockerNames).length > 0) refuseUnlinkedWorktree(config);
  const { prefix, owner } = volumeScope(config);
  const foreign: Array<{ name: string; fullName: string; label: string | undefined }> = [];
  for (const name of managedVolumesFor(config, dockerNames)) {
    const fullName = volumeFullName(prefix, name, config.volumeSet);
    const labels = await volumeLabels(fullName);
    if (labels === null) continue;
    if (ownershipVerdict(labels, owner) !== 'owned') {
      foreign.push({ name, fullName, label: labels[PROJECT_LABEL] });
      continue;
    }
    const forkSet = await unfinishedForkSet(fullName, labels);
    if (forkSet !== undefined) {
      throw new Error(
        `volume @${name} (${fullName}) holds only part of a copy by "portler volumes fork-set", which is still running or was ` +
          `cut short. Once it is not running, remove the set with "${scopedVolumesCommand(config, `remove-set ${shellQuote(forkSet)} --yes`)}" and fork it again.`,
      );
    }
  }
  if (foreign.length === 0) return;

  const engine = engineCommandHint();
  const lines = foreign.map((volume) =>
    `volume @${volume.name} (${volume.fullName}) is ${volume.label === undefined ? `not labelled ${PROJECT_LABEL}` : `labelled ${PROJECT_LABEL}=${volume.label}`}, ` +
      `but this checkout expects ${PROJECT_LABEL}=${owner}, so Portler does not mount it.`);
  lines.push('To run this checkout on its own new, empty data, add --volume-set <name> to the same command.');
  const namesOf = (label: string | undefined): string =>
    foreign.filter((volume) => volume.label === label).map((volume) => shellQuote(volume.fullName)).join(' ');
  const byHand = (names: string): string =>
    `Deleting it destroys its data: only once its owner agrees, check it with "${engine} volume inspect ${names}" and remove it with "${engine} volume rm ${names}".`;
  for (const other of new Set(foreign.map((volume) => volume.label))) {
    if (other === undefined) {
      lines.push(`${namesOf(other)} was made by hand, by another tool or by an old Portler. ${byHand(namesOf(other))}`);
    } else if (!path.isAbsolute(other)) {
      // A production volume's owner is the project's `name:`, not a folder.
      lines.push(`${namesOf(other)} holds the data of the production project "${other}".`);
    } else if (existsSync(other)) {
      lines.push(`${namesOf(other)} holds the data of ${other}: run Portler there to use it.`);
    } else {
      lines.push(`${namesOf(other)} holds the data of ${other}, which no longer exists. ${byHand(namesOf(other))}`);
    }
  }
  throw new Error(lines.join('\n'));
}

/** In development, a worktree with `worktrees.volumes: share` uses the main checkout's volumes: throws, naming `what`
 * and the command that deletes it from the main checkout (`portler volumes <rest>`). */
export function refuseSharedRemoval(config: PortlerConfig, what: string, rest: string, dockerNames: string): void {
  if (config.production || config.volumeRoot === config.projectDir) return;
  const configFile = path.relative(config.projectDir, config.filePath);
  const mainHasConfig = existsSync(path.join(config.volumeRoot, configFile));
  const fileArg = ['portler.yml', 'portler.yaml'].includes(configFile) ? '' : `--file ${shellQuote(configFile)} `;
  throw new Error(
    `${what} shared with ${config.volumeRoot} and all its worktrees, so Portler does not delete it ` +
      'from this worktree. ' +
      (mainHasConfig
        ? `To delete it, run: cd ${shellQuote(config.volumeRoot)} && portler volumes ${fileArg}${rest}`
        : `There is no ${path.basename(config.filePath)} there to run Portler in. Check with "${engineCommandHint()} volume inspect ` +
          `${dockerNames}" that it is labelled ${PROJECT_LABEL}=${config.volumeRoot} and that no worktree needs it, then run: ${engineCommandHint()} volume rm ${dockerNames}`),
  );
}

/** Refuses while a running container mounts the volume, unless `force`. In development, refuses in a worktree
 * with `worktrees.volumes: share` even with `force`: its volumes are the main checkout's. */
export async function removeVolume(config: PortlerConfig, volumeArg: string, force: boolean): Promise<string> {
  const fullName = resolveVolumeName(config, volumeArg);
  refuseSharedRemoval(config, `volume ${fullName} is`, `remove ${shellQuote(fullName)}`, shellQuote(fullName));
  await ensureDockerRunning();

  if (!(await volumeExists(fullName))) {
    throw new Error(`volume not found: ${fullName}. Run "portler volumes" to see this project's volumes.`);
  }

  // Deleting destroys data for good, so require the label even with --force, which
  // skips only the in-use check. Older Portler versions left unlabelled volumes under managed names.
  if ((await volumeOwnership(fullName, volumeScope(config).owner)) !== 'owned') {
    throw new Error(
      `volume ${fullName} is not labelled as this project's (${PROJECT_LABEL}=${volumeScope(config).owner}), so Portler ` +
        `cannot confirm it created it and will not delete it, even with --force. Inspect it with "${containerEngineCommand()} volume inspect ` +
        `${fullName}"; if it is a legacy volume you intend to discard, remove it manually with "${containerEngineCommand()} volume rm ${fullName}".`,
    );
  }

  const users = await containersUsing(fullName);
  if (users.length > 0 && !force) {
    throw new Error(`volume ${fullName} is in use by ${users.join(', ')}. Stop the services that use it (portler down), then try again.`);
  }

  // The volume can be recreated during the in-use query, so re-check right before removing.
  if ((await volumeOwnership(fullName, volumeScope(config).owner)) !== 'owned') {
    throw new Error(
      `ownership of volume ${fullName} changed while preparing to remove it; refusing to delete it. ` +
        `Inspect it with "${containerEngineCommand()} volume inspect ${fullName}" and remove it manually only if you can confirm it is safe.`,
    );
  }

  // Podman's -f also removes every container that uses the volume, this project's or not.
  await dockerOrThrow(['volume', 'rm', ...(force && containerEngine() !== 'podman' ? ['-f'] : []), fullName]);
  await dropCopyRecord(fullName);
  return fullName;
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);

  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }

  return previous[right.length]!;
}

function didYouMean(input: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Math.max(2, Math.floor(input.length / 4)) + 1;

  for (const candidate of candidates) {
    const distance = editDistance(input, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }

  return best;
}

export function managedVolumesFor(config: PortlerConfig, serviceNames: readonly string[]): string[] {
  const names = new Set<string>();

  for (const serviceName of serviceNames) {
    for (const volumeEntry of config.services[serviceName]?.docker?.volumes ?? []) {
      const rawName = managedVolumeName(volumeEntry);
      if (rawName !== undefined) names.add(normalizeVolumeToken(rawName, `volume name in "${volumeEntry}"`));
    }
  }

  return [...names].sort();
}

/** Managed volumes the services would create in the active set. `undefined` when Docker cannot be asked. */
export async function missingManagedVolumes(config: PortlerConfig, serviceNames: readonly string[]): Promise<string[] | undefined> {
  const managed = managedVolumesFor(config, serviceNames);
  if (managed.length === 0) return [];
  const result = await runDocker(['volume', 'ls', '--format', '{{.Name}}']);
  if (result.code !== 0) return undefined;
  const existing = new Set(result.stdout.split('\n').map((line) => line.trim()).filter(Boolean));
  return managed.filter((name) => !existing.has(volumeFullName(volumeScope(config).prefix, name, config.volumeSet)));
}

/** A mistyped `--volume-set` creates an empty variant, which looks like data loss: warns when the variant is missing
 * but the default or other sets exist. Never throws on Docker errors; they surface when the services start. */
export async function warnMissingVolumeSetVariants(config: PortlerConfig, serviceNames: readonly string[]): Promise<void> {
  if (!config.volumeSet) return;
  // A linked checkout copies a missing set from its source first (seedCheckoutVolumes), which says when there is none.
  if (!config.production && config.checkoutSource !== undefined && (config.worktreeVolumes ?? 'fork') === 'fork') return;

  const managed = managedVolumesFor(config, serviceNames);
  if (managed.length === 0) return;

  const result = await runDocker(['volume', 'ls', '--format', '{{.Name}}']);
  if (result.code !== 0) return;
  const existing = new Set(result.stdout.split('\n').map((line) => line.trim()).filter(Boolean));

  for (const name of managed) {
    if (existing.has(volumeFullName(volumeScope(config).prefix, name, config.volumeSet))) continue;

    const otherSets = [...existing]
      .map((fullName) => parseProjectVolumeName(config, fullName))
      .filter((parsed) => parsed?.name === name && parsed.volumeSet !== undefined)
      .map((parsed) => parsed!.volumeSet!)
      .sort();
    const hasBase = existing.has(volumeFullName(volumeScope(config).prefix, name));
    if (otherSets.length === 0 && !hasBase) continue; // brand-new volume: empty is expected

    const suggestion = didYouMean(config.volumeSet, otherSets);
    process.stderr.write(
      `[portler] warning: volume set "${config.volumeSet}" does not exist for "${name}" — creating a new EMPTY volume. ` +
        `Existing sets: ${[...otherSets, ...(hasBase ? ['the base set (no --volume-set)'] : [])].join(', ')}.` +
        (suggestion ? ` Did you mean "${suggestion}"?` : '') +
        (hasBase && config.volumeSet === 'base'
          ? ' "base" names a set of its own: for the base set, leave out --volume-set (and unset PORTLER_VOLUME_SET).'
          : '') +
        ` Fork one first with "portler volumes fork-set" (or "portler volumes fork") if you wanted its data.\n`,
    );
  }
}
