// Checkouts can share `@` volumes (`worktrees.volumes: share`, a volume a tool mounts), and two database servers on one
// data directory corrupt it.
// `up` checks this before setup and again under a lock right before each container starts; the `docker run` script
// checks it once more (ensureVolumeCommands in src/process/docker.ts) for starts that bypass this lock.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { engineCommandHint } from '../process/engine.ts';
import { VOLUME_SET_SEPARATOR, volumeFullName, volumeScope } from '../config/index.ts';
import { shellQuote } from '../process/docker.ts';
import { ownedContainerLiveness, PROJECT_LABEL, SERVICE_LABEL } from '../process/ownership.ts';
import { globalStatePath } from '../ports/locations.ts';
import { withDirLock } from '../util/lock.ts';
import { sleep } from '../util/sleep.ts';
import { runDocker } from './docker.ts';
import { assertVolumesOwned, managedVolumesFor } from './manager.ts';
import type { PortlerConfig } from '../types/index.ts';

export interface VolumeUser {
  container: string;
  /** The `portler.project` label: the checkout that started it. Undefined when Portler did not start it. */
  checkout?: string;
  service?: string;
}

export interface BusyVolume {
  name: string;
  fullName: string;
  users: VolumeUser[];
}

// Held from the last in-use check until the container runs, which can include an image pull, or during a copy.
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 120_000;
// A holder touches the lock this often, so a copy or image pull that takes longer than LOCK_WAIT_MS is waited for,
// up to LOCK_FOLLOW_MAX_MS in all (several checkouts copying 10 GB each, one after another, take minutes).
const LOCK_HEARTBEAT_MS = 5_000;
const LOCK_FOLLOW_MAX_MS = 30 * 60_000;
// The wait can cover an image pull or build: every 200 ms for the first second, then less often, up to every 2 s.
const CONTAINER_POLL_FIRST_MS = 200;
const CONTAINER_POLL_FAST_FOR_MS = 1_000;
const CONTAINER_POLL_MAX_MS = 2_000;

function dockerServiceNames(config: PortlerConfig, serviceNames: readonly string[]): string[] {
  return serviceNames.filter((name) => config.services[name]?.docker !== undefined);
}

/** `@` volumes of the services that a running container of another checkout, or of no Portler checkout, mounts.
 * Throws when Docker cannot say: no answer is no proof that nothing uses them. */
export async function volumesBusyElsewhere(config: PortlerConfig, serviceNames: readonly string[]): Promise<BusyVolume[]> {
  const busy: BusyVolume[] = [];
  for (const name of managedVolumesFor(config, dockerServiceNames(config, serviceNames))) {
    const fullName = volumeFullName(volumeScope(config).prefix, name, config.volumeSet);
    const result = await runDocker(['ps', '--filter', `volume=${fullName}`, '--format', `{{.Names}}\t{{.Label "${PROJECT_LABEL}"}}\t{{.Label "${SERVICE_LABEL}"}}`]);
    if (result.code !== 0) {
      const detail = result.stderr.trim().split('\n')[0] || `docker ps exited ${result.code}`;
      throw new Error(`could not check whether another checkout uses volume ${fullName}: ${detail}`);
    }
    const users = result.stdout
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line): VolumeUser => {
        const [container = '', checkout = '', service = ''] = line.split('\t');
        return { container: container.trim(), ...(checkout ? { checkout } : {}), ...(service ? { service } : {}) };
      })
      .filter((user) => user.checkout !== config.projectDir);
    if (users.length > 0) busy.push({ name, fullName, users });
  }
  return busy;
}

/** What uses each volume and the exact commands that free it. */
export function busyVolumeMessage(config: PortlerConfig, busy: readonly BusyVolume[]): string {
  const lines: string[] = [];
  const stopCommands = new Set<string>();
  const servicesByCheckout = new Map<string, string[]>();
  for (const volume of busy) {
    lines.push(`volume @${volume.name} (${volume.fullName}) is in use by:`);
    for (const user of volume.users) {
      if (user.checkout === undefined) {
        lines.push(`  - container ${user.container}, which Portler did not start (see "${engineCommandHint()} inspect ${user.container}")`);
      } else if (!existsSync(user.checkout)) {
        lines.push(`  - container ${user.container} of ${user.checkout}, a folder that no longer exists`);
        stopCommands.add(`${engineCommandHint()} stop ${shellQuote(user.container)}`);
      } else {
        lines.push(`  - ${user.service ? `service ${user.service}` : `container ${user.container}`} of the checkout ${user.checkout}`);
        if (user.service) servicesByCheckout.set(user.checkout, [...(servicesByCheckout.get(user.checkout) ?? []), user.service]);
        else stopCommands.add(`${engineCommandHint()} stop ${shellQuote(user.container)}`);
      }
    }
  }
  for (const [checkout, services] of servicesByCheckout) {
    stopCommands.add(`cd ${shellQuote(checkout)} && portler down ${[...new Set(services)].sort().map(shellQuote).join(' ')}`);
  }
  const example = busy[0]!.fullName.slice(volumeScope(config).prefix.length);
  const configFile = path.relative(config.projectDir, config.filePath);
  const fileArg = ['portler.yml', 'portler.yaml'].includes(configFile) ? '' : ` --file ${shellQuote(configFile)}`;
  lines.push(
    'Two servers on one data directory corrupt it, so this checkout cannot use it at the same time.',
    ...(stopCommands.size > 0 ? ['Stop the other one:', ...[...stopCommands].map((command) => `  ${command}`)] : []),
    'Or give this checkout its own copy of the data (the other one must be stopped while it copies):',
    `  portler volumes fork${fileArg} ${shellQuote(example)} <name> && portler up${fileArg} --volume-set <name>`,
    ...(config.volumeRoot === config.projectDir ? [] : ['  or remove "worktrees: { volumes: share }" from portler.yml: each worktree then gets its own copy on its first up']),
  );
  return lines.join('\n');
}

/** Throws with busyVolumeMessage when another checkout's running container mounts one of the services' `@` volumes.
 * Development only: under --prod the check in the `docker run` script applies. */
export async function assertVolumesFree(config: PortlerConfig, serviceNames: readonly string[]): Promise<void> {
  if (config.production) return;
  const busy = await volumesBusyElsewhere(config, serviceNames);
  if (busy.length > 0) throw new Error(busyVolumeMessage(config, busy));
}

/**
 * Runs `fn` under the lock of one volume scope (`prefix`, from volumeScope) and set, shared by every checkout and by
 * copies out of it (seedCheckoutVolumes). Per set: checkouts on different sets never share a volume.
 */
export function withVolumeLock<T>(prefix: string, volumeSet: string | undefined, purpose: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const scope = prefix.replace(/-$/, '');
  const lockDir = globalStatePath('volume-locks', `${scope}${volumeSet ? `${VOLUME_SET_SEPARATOR}${volumeSet}` : ''}.lock`);
  return withDirLock(
    lockDir,
    {
      staleMs: LOCK_STALE_MS,
      waitMs: LOCK_WAIT_MS,
      heartbeatMs: LOCK_HEARTBEAT_MS,
      followMaxMs: LOCK_FOLLOW_MAX_MS,
      description: `volumes ${prefix}* (another checkout is starting a container on them or copying them)`,
      purpose,
      signal,
    },
    fn,
  );
}

/**
 * Starts a Docker service with `@` volumes under a lock shared by every checkout of the volume scope and set, so two
 * checkouts cannot both pass the in-use check before either container runs. Checks again under the lock and runs
 * `start`; resolves once `start` has, while the lock stays held in the background until `untilRunning` settles (the
 * caller's wait for the container, as an image pull or build can take long), so the next service need not wait for it.
 * `signal` ends the wait for the lock, never `start`. Under --prod it only runs `start`.
 */
export function startWithVolumesLocked<T>(
  config: PortlerConfig,
  serviceName: string,
  start: () => Promise<T>,
  untilRunning: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const docker = config.services[serviceName]?.docker;
  if (config.production || !docker || managedVolumesFor(config, [serviceName]).length === 0) return start();
  return new Promise<T>((resolve, reject) => {
    let started = false;
    withVolumeLock(volumeScope(config).prefix, config.volumeSet, `starting ${serviceName} of ${config.projectDir}`, async () => {
      await assertVolumesFree(config, [serviceName]);
      // A `volumes fork-set` into this set may have been cut short since the check before setup.
      await assertVolumesOwned(config, [serviceName]);
      const value = await start();
      started = true;
      resolve(value);
      await untilRunning();
    }, signal).catch((error: unknown) => {
      // After `start`, only the wait for the container is left; its errors change nothing.
      if (!started) reject(error);
    });
  });
}

// Docker answers an inspect at once when it can; failures this long in a row mean it cannot say.
const CONTAINER_INSPECT_FAILING_MS = 30_000;

/** Resolves true once this service's own container runs, other than `staleId` (one that was there before the start,
 * until the `docker run` script removes it), and false once `ended()` turns true first. Throws once every inspect has
 * failed for CONTAINER_INSPECT_FAILING_MS. */
export async function waitForContainerRunning(
  container: string,
  projectDir: string,
  serviceName: string,
  ended: () => boolean,
  staleId?: string,
): Promise<boolean> {
  const startedAt = Date.now();
  let failingSince: number | undefined;
  for (let delay = CONTAINER_POLL_FIRST_MS; !ended(); delay = Date.now() - startedAt < CONTAINER_POLL_FAST_FOR_MS ? delay : Math.min(delay * 2, CONTAINER_POLL_MAX_MS)) {
    const liveness = await ownedContainerLiveness(container, projectDir, serviceName).catch((error: Error) => ({ status: 'error' as const, message: error.message }));
    if (liveness.status === 'running' && liveness.id !== staleId) return true;
    if (liveness.status !== 'error') failingSince = undefined;
    else if (failingSince === undefined) failingSince = Date.now();
    else if (Date.now() - failingSince >= CONTAINER_INSPECT_FAILING_MS) {
      throw new Error(`could not ask ${engineCommandHint()} whether the container ${container} of ${serviceName} runs: ${liveness.message}`);
    }
    await sleep(delay);
  }
  return false;
}
