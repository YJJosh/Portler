import fs from 'node:fs/promises';
import { writeFileAtomic } from '../../util/json-file.ts';
import { applyImageOverrides, assertServiceCwd, configForRunMode, loadBaseEnv, loadConfig, managedVolumeName, proxyServiceConfig, type RunMode } from '../../config/index.ts';
import { applyProduction, productionServices } from '../../config/production.ts';
import { buildProjectEnv, forgetVolumeSetupReceipts, pruneSetupReceipts, runSetupStep, setupCommands, setupModeKey, type SetupReferences } from '../../setup/index.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { assertEnvRequirements, buildGeneratedEnv, buildServiceEnv, hostOwnEnv, hostResolveOptions, resolveEnvValue, type ResolveOptions } from '../../env/index.ts';
import type { ServiceEnv } from '../../env/index.ts';
import { allocateAssignments, predictAssignments, releasePorts, servicesToAllocate } from '../../ports/index.ts';
import { readNeighbours } from '../../neighbours/index.ts';
import { assertContainerEnv, dockerHostEnv, shellQuote, volumeOwnerNotices } from '../../process/docker.ts';
import { assertEngineReachable } from '../../process/ownership.ts';
import { clearStarting, processGroupAlive } from '../../process/pids.ts';
import {
  forgetStopped,
  isPidAlive,
  liveServiceNames,
  ownedContainerLiveness,
  pidInfoFor,
  readPids,
  serviceLogPath,
  serviceLiveness,
  spawnService,
  stopOwnChildren,
  stopServices,
  updatePids,
  waitForForegroundServices,
} from '../../process/index.ts';
import type { ForegroundTeardownOptions, ServiceLiveness, StopResult } from '../../process/index.ts';
import { proxyListening, proxyPidInfoFor, spawnProxy } from '../../proxy/index.ts';
import { DOCKER_TCP_HOLD_MS, exitStatus, logLocationHint, serviceExitedError, waitForServiceReady } from '../../readiness/index.ts';
import { projectStatePath, readState, statePath, writeRuntimeEnv, writeState } from '../../state/index.ts';
import { UP_PURPOSE, withLifecycleLock, withLifecycleLockForTeardown } from '../../state/lock.ts';
import { assertVolumesFree, assertVolumesOwned, missingManagedVolumes, seedCheckoutVolumes, startWithVolumesLocked, waitForContainerRunning, warnMissingVolumeSetVariants } from '../../volumes/index.ts';
import { applyShare, chooseShare } from '../../share/settings.ts';
import { buildServiceImages } from '../../k8s/index.ts';
import { resolveGeneratedRuntimes, withOwnerRuntime, writeGeneratedDockerfiles } from '../../runtime/index.ts';
import { reportShare } from '../../share/report.ts';
import { readinessProvesListening, waitForSharedPort } from '../../share/ready.ts';
import { shareForwardSpec } from '../../share/command.ts';
import type { Assignments, EnvMap, PidServiceInfo, PidsFile, PortlerConfig, ServiceConfig, ShareSettings } from '../../types/index.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { recordKnownProject } from '../known-projects.ts';
import { portUseReader, reportMovedPorts } from '../moved-ports.ts';
import { restartAccepts, type RestartRequest } from './restart.ts';
import { portlerDirGone, startWatcher, type RunWatcher } from '../reap.ts';
import { commandUpK8s } from './up-k8s.ts';
import { printPortTable } from '../table.ts';
import {
  assertImageTargets,
  dependencyLevels,
  endOfLifeWarnings,
  ensureNoOverlap,
  expandAndOrderServices,
  parseRunMode,
  reportImageOverrides,
  selectServiceNames,
  servicesNeedingReadiness,
  recordedRunMode,
  servicesWithPorts,
  validateDockerMode,
  validateGeneratedBuilds,
  validateImages,
  validateImageOverrideTargets,
} from '../services.ts';

// The `docker run` script prints its notices before the container starts, so the start of the log holds them.
const LOG_START_BYTES = 64 * 1024;

// Best effort: a log that cannot be read only means no notice is relayed, never a failed start.
async function readLogStart(logFilePath: string): Promise<string> {
  const file = await fs.open(logFilePath, 'r').catch(() => undefined);
  if (!file) return '';
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(LOG_START_BYTES), 0, LOG_START_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    await file.close().catch(() => {});
  }
}

// After this long without its container, a start says it still waits (an image pull, most often).
const CONTAINER_WAIT_NOTICE_MS = 10_000;

function warnMissingPortEnv(config: PortlerConfig, selectedNames: string[]): void {
  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    if (!service.docker && service.port !== undefined && service.portEnv.length === 0) {
      process.stderr.write(
        `[portler] warning: service "${serviceName}" declares a port but no port_env, so the assigned port is not passed to its process. ` +
          `Add e.g. "port_env: PORT" to services.${serviceName} if the app reads its port from an env var.\n`,
      );
    }
  }
}

function validateCommands(config: PortlerConfig, selectedNames: string[]): void {
  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    if (!service.command && !service.docker) {
      throw new Error(
        `service "${serviceName}" has no "command" and no Docker config. ` +
          `Add "command: <shell command>" (or image/build/dockerfile for Docker) to services.${serviceName}.`,
      );
    }
  }
}

function validateServiceDirectories(config: PortlerConfig, selectedNames: string[]): void {
  for (const serviceName of selectedNames) assertServiceCwd(config, config.services[serviceName]!);
}

function validateDockerContainerNames(config: PortlerConfig): void {
  const serviceByContainer = new Map<string, string>();

  for (const service of Object.values(config.services)) {
    const containerName = service.docker?.containerName;
    if (!containerName) continue;
    const existing = serviceByContainer.get(containerName);
    if (existing) {
      throw new Error(
        `services "${existing}" and "${service.name}" both use Docker container name "${containerName}"; ` +
          'container names must be unique within a run mode',
      );
    }
    serviceByContainer.set(containerName, service.name);
  }
}

// A typo like `backend.urll` fails before any service starts, not mid-poll.
export function validateHealthcheckReferences(service: ServiceConfig, assignments: Assignments, options: ResolveOptions): void {
  const healthcheck = service.healthcheck;
  if (!healthcheck) return;

  try {
    if (healthcheck.url) resolveEnvValue(healthcheck.url, assignments, options);
    if (healthcheck.command) resolveEnvValue(healthcheck.command, assignments, options);
  } catch (error) {
    throw new Error(`services.${service.name}.healthcheck: ${(error as Error).message}`);
  }
}

// Written after every spawn, so a crash mid-startup leaves a pids.json `down` can clean up. The merge
// runs under the project lock, so entries another invocation writes survive.
async function recordPidEntry(config: PortlerConfig, serviceName: string, info: PidServiceInfo): Promise<void> {
  await updatePids(config.projectDir, (pids) => {
    pids.services[serviceName] = info;
  });
}


/** Clears the starting marks of one run, one write at a time (best effort: a mark counts only while its run holds the
 * lifecycle lock). `stop` waits for the write under way and drops later ones, for a rollback. */
export function readyMarks(projectDir: string): { record: (serviceName: string, info: PidServiceInfo) => Promise<void>; stop: () => Promise<void> } {
  let writes: Promise<void> = Promise.resolve();
  let stopped = false;
  return {
    record: (serviceName, info) => {
      writes = writes.then(() => (stopped ? undefined : clearStarting(projectDir, serviceName, (entry) => sameEntry(entry, info)).catch(() => {})));
      return writes;
    },
    stop: async () => {
      stopped = true;
      await writes;
    },
  };
}

/** Says what a teardown could not stop, since silence reads as "everything is down". Returns whether
 * it was incomplete, so the caller can exit non-zero as `down` does. */
export function reportIncompleteTeardown(result: StopResult): boolean {
  if (result.unverified.length > 0) {
    process.stderr.write(
      `[portler] warning: could not stop: ${result.unverified.join(', ')} (identity not verified — see the warnings ` +
        'above). Those processes are still running and their PID entries were kept.\n',
    );
  }

  for (const failure of result.failures) {
    process.stderr.write(`[portler] warning: teardown failure: ${failure}\n`);
  }

  return result.unverified.length > 0 || result.failures.length > 0;
}

/** The teardown ran, and something it was supposed to stop is still running. */
export class IncompleteTeardownError extends Error {
  constructor(result: StopResult) {
    const stuck = [...result.unverified, ...result.failures];
    super(`did not finish stopping this run's services: ${stuck.join('; ')}`);
    this.name = 'IncompleteTeardownError';
  }
}

/** startPhase found other services to start than its caller planned for; nothing was started. */
export class StartSetChangedError extends Error {
  constructor(planned: readonly string[], found: readonly string[]) {
    const names = (list: readonly string[]): string => (list.length > 0 ? list.join(', ') : 'none');
    super(`the services to start changed after they were planned (planned ${names(planned)}, found ${names(found)})`);
    this.name = 'StartSetChangedError';
  }
}

export interface StartOptions {
  prod?: boolean;
  setup?: boolean;
  /** Start services in the background instead of attaching to them. */
  detach: boolean;
  /** Foreground startup cancellation; rollback runs before the lifecycle lock is released. */
  signal?: AbortSignal;
  /** Skip already-running services instead of failing (used by restart). */
  skipRunning?: boolean;
  /** `--image <service>=<image>`: run these Docker services from pinned images instead of building them. */
  images?: Readonly<Record<string, string>>;
  /** `--share <target>` (or `none`); without it a running stack's share is kept. */
  share?: string;
  /** PORTLER_SHARE: used only when nothing runs yet. */
  shareDefault?: string;
  /** restart: the share its stopped services were started with. */
  replayShare?: ShareSettings;
  /** restart: the services its plan covers. If what is not running differs, startPhase throws
   * StartSetChangedError before starting anything. */
  expectStart?: readonly string[];
  /** restart: the services it stops before this start; a failure before anything starts names them. */
  stoppedBefore?: readonly string[];
  /** restart: the ports its services had, so a start on another one says so. */
  portsBefore?: Readonly<Record<string, number>>;
  /** The --file given, for a command this start suggests. */
  file?: string;
  /** restart: the builds and setup steps it ran before its stop, skipped here while the ports are the same. */
  earlySetup?: EarlySetup;
  /** up: the `restart` a refusal over running services suggests; undefined when that restart would not
   * do what was asked. */
  restartHint?: (serviceNames: string[], pidsBefore: PidsFile | null, runningNames: ReadonlySet<string>) => Promise<string | undefined>;
  /** Foreground up: told what this run plans and records, so it can tear the run down if this process dies. */
  watcher?: RunWatcher;
}

/** Carries this invocation's mode, file and launch options: a service with no PID entry has nothing
 * to replay, so a pinned image or another portler.yml would be lost. */
export function restartSuggestion(
  args: Pick<ParsedArgs, 'file' | 'prod' | 'setup' | 'images' | 'volumeSet'>,
  mode: RunMode,
  serviceNames: readonly string[],
): string {
  const parts = ['portler', 'restart'];
  if (mode === 'docker') parts.push('docker');
  parts.push(...serviceNames.map(shellQuote));
  if (args.file) parts.push('--file', shellQuote(args.file));
  if (args.prod) parts.push('--prod');
  if (args.setup === true) parts.push('--setup');
  if (args.setup === false) parts.push('--no-setup');
  for (const [service, image] of Object.entries(args.images ?? {})) parts.push('--image', shellQuote(`${service}=${image}`));
  if (args.volumeSet !== undefined) parts.push('--volume-set', shellQuote(args.volumeSet));
  return parts.join(' ');
}

/** A started stack, handed back so the caller can wait on it OUTSIDE the lifecycle lock. */
export interface StartedStack {
  children: Map<string, ReturnType<typeof spawnService>>;
  /** Stops this run's services and releases its ports. UNLOCKED: startPhase's failure path already
   * holds the non-reentrant lock; the foreground caller takes it again. Returns the services kept
   * because another run's service depends on them; `keepAdopted: false` stops those too. */
  teardown: (options?: ForegroundTeardownOptions) => Promise<string[]>;
  /** Whether every other run's service the last teardown kept something for is alive. Nothing reports
   * their exit, so the attached supervisor asks; the first exit means another teardown pass. */
  dependentsAlive: () => Promise<boolean>;
  detached: boolean;
}

type EntryLiveness = { status: 'alive' | 'unknown'; reason: string } | { status: 'dead' };

// An uninspectable container is 'unknown' and treated as alive: stopServices would remove a
// container another run may be serving through.
async function entryLiveness(projectDir: string, serviceName: string, info: PidServiceInfo): Promise<EntryLiveness> {
  const liveness = await serviceLiveness(projectDir, serviceName, info);
  if (liveness.status === 'running' && liveness.via === 'pid') return { status: 'alive', reason: 'its PID entry belongs to another run' };
  if (liveness.status === 'running' && liveness.via === 'group') return { status: 'alive', reason: liveness.message };
  if (liveness.status === 'running') {
    return { status: 'alive', reason: `its container "${info.dockerContainer}" is still running under another run` };
  }
  if (liveness.status === 'unknown') {
    return { status: 'unknown', reason: `its container "${info.dockerContainer}" could not be inspected (${liveness.message})` };
  }
  return { status: 'dead' };
}

// As each entry recorded at start, whichever portler.yml its run read; `unrecorded` answers for an entry without one.
async function recordedDependencyClosure(
  pids: PidsFile,
  roots: string[],
  unrecorded: (serviceName: string) => Promise<string[]>,
): Promise<Set<string>> {
  const closure = new Set<string>();
  const queue = [...roots];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const dependency of pids.services[next]?.dependsOn ?? (await unrecorded(next))) {
      if (closure.has(dependency)) continue;
      closure.add(dependency);
      queue.push(dependency);
    }
  }
  return closure;
}

// An entry without a record uses the config on disk now; a file that no longer loads means none.
function configDependencies(config: PortlerConfig): (serviceName: string) => Promise<string[]> {
  let fallback: Promise<PortlerConfig | null> | undefined;
  return async (serviceName) => {
    fallback ??= loadConfig(config.projectDir, config.filePath, { volumeSet: config.volumeSet }).catch(() => null);
    return (await fallback)?.services[serviceName]?.dependsOn.map((dependency) => dependency.service) ?? [];
  };
}

/** Whether `entry` is still the one a run recorded. startedAt too: two entries without a captured start identity would
 * otherwise match on the pid alone. */
export function sameEntry(entry: PidServiceInfo | undefined, recorded: PidServiceInfo): boolean {
  return (
    entry !== undefined &&
    entry.pid === recorded.pid &&
    entry.startToken === recorded.startToken &&
    entry.startTime === recorded.startTime &&
    entry.startedAt === recorded.startedAt
  );
}

/** What a foreground run started: enough to tear it down here or from its watcher (`portler __reap`). */
export interface ForegroundRun {
  projectDir: string;
  /** The services this run selected, and those it reserved a port for (the proxy too). */
  selected: readonly string[];
  reserve: readonly string[];
  /** The entries it recorded, by service. */
  started: ReadonlyMap<string, PidServiceInfo>;
  /** Whether this process started and watched the entry's group in the startup now rolled back (StopOptions.startedHere). */
  startedHere?: (name: string, info: PidServiceInfo) => boolean;
  /** The dependencies of another run's entry that recorded none. */
  unrecordedDependencies: (serviceName: string) => Promise<string[]>;
}

export interface ForeignRoot {
  name: string;
  info: PidServiceInfo;
}

/**
 * Stops a foreground run's services and releases its ports; the caller holds the lifecycle lock. Returns the services
 * kept because another run's service depends on them (`keepAdopted: false` stops those too); `onForeignRoots` gets the
 * other runs' live services. An incomplete teardown is an error, as in `down`: a foreground `up` exiting 0 while its
 * service still holds a port misleads scripts. Safe reservations are still released first.
 */
export async function teardownRun(
  run: ForegroundRun,
  keepAdopted: boolean,
  onForeignRoots: (roots: ForeignRoot[]) => void = () => {},
): Promise<string[]> {
  // The lifecycle lock is held here, but restart may have replaced an entry
  // while this foreground run was waiting. Names alone do not prove ownership.
  const current = await readPids(run.projectDir);
  const stopNames: string[] = [];
  const own = new Set<string>();
  const replaced = new Set<string>();
  // Every selected service is examined, port or not: a stale portless entry is this run's to prune too.
  // A Docker entry is alive while its labelled container runs, even with the shell's pid gone, since
  // stopServices removes a selected service's container by label. Each entry is inspected once.
  const liveness = new Map<string, Promise<EntryLiveness>>();
  const livenessOf = (serviceName: string, info: PidServiceInfo): Promise<EntryLiveness> => {
    let pending = liveness.get(serviceName);
    if (!pending) {
      pending = entryLiveness(run.projectDir, serviceName, info);
      liveness.set(serviceName, pending);
    }
    return pending;
  };
  for (const serviceName of new Set([...run.selected, ...run.reserve, ...run.started.keys()])) {
    const info = current?.services[serviceName];
    if (!info) continue;
    const started = run.started.get(serviceName);
    if (started && sameEntry(info, started)) {
      stopNames.push(serviceName);
      own.add(serviceName);
      continue;
    }
    const alive = await livenessOf(serviceName, info);
    if (alive.status === 'dead') {
      // A dead entry is nobody's (a stale one this run never spawned, or a restart's exited replacement):
      // prune it. A live entry with another identity, or an uninspectable container, is left alone.
      stopNames.push(serviceName);
    } else {
      replaced.add(serviceName);
      process.stderr.write(`[portler] leaving service "${serviceName}" alone: ${alive.reason}.\n`);
    }
  }
  // What a later run adopted stays up: `restart api` keeps this run's db and proxy for the new api.
  // Walk the dependencies each entry recorded, not this config (the restart may have read a newer
  // portler.yml). What a live foreign service depends on, and the proxy while one remains, stays.
  const foreignLive: string[] = [];
  for (const [serviceName, info] of Object.entries(current?.services ?? {})) {
    if (serviceName === PROXY_SERVICE_NAME || stopNames.includes(serviceName)) continue;
    if ((await livenessOf(serviceName, info)).status !== 'dead') foreignLive.push(serviceName);
  }
  onForeignRoots(foreignLive.map((serviceName) => ({ name: serviceName, info: current!.services[serviceName]! })));
  let toStop = stopNames;
  let kept: string[] = [];
  if (keepAdopted && foreignLive.length > 0) {
    const adopted = await recordedDependencyClosure(current!, foreignLive, run.unrecordedDependencies);
    if (run.started.has(PROXY_SERVICE_NAME)) adopted.add(PROXY_SERVICE_NAME);
    // Only a live entry is kept: one of this run's that died (db crashed) is pruned and
    // its port released.
    for (const serviceName of stopNames) {
      if (!adopted.has(serviceName)) continue;
      if ((await livenessOf(serviceName, current!.services[serviceName]!)).status !== 'dead') kept.push(serviceName);
    }
    toStop = stopNames.filter((serviceName) => !kept.includes(serviceName));
    for (const serviceName of kept) {
      replaced.add(serviceName);
      process.stderr.write(`[portler] leaving service "${serviceName}" alone: a service another run started depends on it.\n`);
    }
  }
  const startedHere = run.startedHere;
  const result = await stopServices(run.projectDir, toStop, startedHere ? { startedHere: (name, info) => own.has(name) && startedHere(name, info) } : {});
  const incomplete = reportIncompleteTeardown(result);
  // Also release what was stopped or pruned: a restart can give a portless service of this
  // run a port, and a dead replacement's reservation would block it until the next prune.
  const remaining = new Set([...result.remaining, ...replaced]);
  await releasePorts(
    run.projectDir,
    [...new Set([...run.reserve, ...toStop])].filter((serviceName) => !remaining.has(serviceName)),
  );
  if (incomplete) throw new IncompleteTeardownError(result);
  return kept;
}

/** Applies prod.services, the run mode, pinned images and production overrides, in that order. `raw`
 * is narrowed to prod.services, `modeConfig` is its run-mode view before images are pinned. */
export function launchConfig(
  rawConfig: PortlerConfig,
  mode: RunMode,
  options: { prod?: boolean; images?: Readonly<Record<string, string>> },
): { raw: PortlerConfig; modeConfig: PortlerConfig; config: PortlerConfig } {
  const raw = productionServices(rawConfig, options.prod);
  const modeConfig = configForRunMode(raw, mode);
  const config = applyProduction(applyImageOverrides(modeConfig, options.images ?? {}), options.prod);
  return { raw, modeConfig, config };
}

/** startPhase's checks before it allocates or spawns. restart runs them before it stops anything, so
 * a launch that could not start is refused while the services are still up. */
export function checkLaunch(config: PortlerConfig, mode: RunMode, selectedNames: string[]): void {
  if (mode === 'docker') validateDockerMode(config, selectedNames);
  else validateGeneratedBuilds(config, selectedNames);
  validateImages(config, selectedNames, { fromBlock: mode !== 'local', imageFlag: true });
  validateCommands(config, selectedNames);
  validateServiceDirectories(config, selectedNames);
  validateDockerContainerNames(config);
}

function usesHostRuntime(service: ServiceConfig, setup: boolean | undefined): boolean {
  const runsHostSetup = setup !== false && (service.setup?.length ?? 0) > 0 && !service.docker?.fromRuntime;
  return service.runtime !== undefined && service.runtime.length > 0 && (!service.docker || runsHostSetup);
}

function runsTopLevelSetup(config: PortlerConfig, setup: boolean | undefined): boolean {
  return setup !== false && (config.setup?.length ?? 0) > 0;
}

/** Resolves the `runtime:` entries startPhase uses for `names`, installing what is missing, so `restart` can refuse a
 * bad or unlocked entry before it stops anything. Throws as startPhase would. `hostEnvs` and `projectEnv` are the envs
 * startPhase gives the tools (a container service's host view), so a check that reads PATH (Elixir's erl) sees its PATH. */
export async function prepareRuntimes(
  config: PortlerConfig,
  names: readonly string[],
  setup: boolean | undefined,
  hostEnvs: ReadonlyMap<string, EnvMap>,
  projectEnv: EnvMap,
): Promise<void> {
  for (const name of names) {
    const service = config.services[name]!;
    if (usesHostRuntime(service, setup)) await withOwnerRuntime(hostEnvs.get(name) ?? {}, service.runtime, `service "${name}"`, config);
  }
  if (runsTopLevelSetup(config, setup)) await withOwnerRuntime(projectEnv, config.runtime, 'top-level setup', config);
  await resolveGeneratedRuntimes(config, names.filter((name) => config.services[name]!.docker?.build?.generated));
}

/** restart: what it ran before its stop. The start after the stop skips it while ports, setup mode and dependencies
 * are the ones it saw; else it puts the setup receipts back as they were and runs it all again. */
export interface EarlySetup {
  ports: Readonly<Record<string, number>>;
  setupMode: string;
  baseEnv: EnvMap;
  project: boolean;
  services: ReadonlySet<string>;
  /** `runtime:` images, built before any setup step. */
  builds: ReadonlySet<string>;
  /** Plain `build:` images, built after their service's setup steps: the service shell does not build them again. */
  plainBuilds: ReadonlySet<string>;
  /** `.portler/setup.json` before the early steps ran (null: there was none). */
  receipts: string | null;
  /** Set once the start found it matches: its receipts then hold. */
  confirmed?: boolean;
}

/** Puts the setup receipts back as they were before `early` ran, as its steps may have seen other ports or another
 * copy of a dependency than the start gets: those steps run again. Says why when `reason` is given. */
export async function forgetEarlySetup(projectDir: string, early: EarlySetup, reason?: string): Promise<void> {
  if (early.confirmed) return;
  const receipts = projectStatePath(projectDir, 'setup.json');
  await (early.receipts === null ? fs.rm(receipts, { force: true }) : writeFileAtomic(receipts, early.receipts));
  if (reason !== undefined) process.stdout.write(`[portler] ${reason}: setup steps and image builds run again\n`);
}

/** Runs, before `restart` stops anything, the image builds and setup steps its start would run, with the ports the
 * services have now, so a failing one leaves the old copies running. Returns why not when that start could differ: a
 * port not known for sure, another mode or volume set, a volume still to be made. A service with a dependency that this
 * restart starts, or that is not running, keeps its setup (and its plain build after it) for after the stop, as before. */
export async function setupBeforeStop(
  rawConfig: PortlerConfig,
  mode: RunMode,
  names: readonly string[],
  runningNow: ReadonlySet<string>,
  /** The running services this restart stops, as pids.json records them. */
  stopping: ReadonlyMap<string, PidServiceInfo>,
  /** What runs on after the stop, as startPhase sees it then. */
  keptEntries: readonly PidServiceInfo[],
  options: {
    prod?: boolean;
    setup?: boolean;
    images?: Readonly<Record<string, string>>;
    replayShare?: ShareSettings;
    signal?: AbortSignal;
    /** pids.json's services, the last port fallback of a kept service, as startPhase gives allocateAssignments. */
    recorded?: Readonly<Record<string, PidServiceInfo>>;
  },
): Promise<{ done: EarlySetup } | { skipped: string | undefined }> {
  const { config: launched } = launchConfig(rawConfig, mode, { prod: options.prod, images: options.images });
  const stepsFor = (service: ServiceConfig): boolean => options.setup !== false && !service.docker?.fromRuntime && (service.setup?.length ?? 0) > 0;
  const anyWork = runsTopLevelSetup(launched, options.setup) || names.some((name) => launched.services[name]!.docker?.build || stepsFor(launched.services[name]!));
  if (!anyWork) return { skipped: undefined };
  const config = applyShare(launched, await chooseShare(keptEntries, undefined, options.replayShare));
  const stateFile = await readState(config.projectDir);
  const state = stateFile?.services ?? {};
  const allocatable = servicesToAllocate(config);
  const kept = (name: string): boolean => runningNow.has(name) && !names.includes(name);
  // The ports the start will get, as allocateAssignments picks them once the stopping copies freed theirs.
  const keptNames = new Set([...runningNow].filter(kept));
  const reserveNames = servicesWithPorts(config, [...names]);
  if (config.proxy && !keptNames.has(PROXY_SERVICE_NAME)) reserveNames.push(PROXY_SERVICE_NAME);
  const held = new Map([...stopping].flatMap(([name, info]) => {
    const port = state[name]?.port ?? info.port;
    return port === undefined ? [] : [[name, port] as const];
  }));
  const assignments = await predictAssignments(config, stateFile, reserveNames, keptNames, held, {
    signal: options.signal,
    ...(options.recorded !== undefined ? { recorded: options.recorded } : {}),
  });
  const baseEnv = await loadBaseEnv(config, { allowMissing: options.prod });
  await readNeighbours(config);
  const generatedEnv = buildGeneratedEnv(assignments, config);
  const references = (service: ServiceConfig | null): SetupReferences => ({
    assignments,
    options: hostResolveOptions(config, service, baseEnv, generatedEnv, assignments),
  });
  // Every step's references, also of steps that wait for the stop: a typo must not take a service down.
  if (runsTopLevelSetup(config, options.setup)) setupCommands(config, null, references(null));
  for (const name of names) if (stepsFor(config.services[name]!)) setupCommands(config, config.services[name]!, references(config.services[name]!));

  const anySteps = runsTopLevelSetup(config, options.setup) || names.some((name) => stepsFor(config.services[name]!));
  const deferred = anySteps ? 'setup runs after the stop' : 'image builds run after the stop';
  for (const service of allocatable) {
    const before = state[service.name]?.port;
    const port = assignments[service.name]?.port;
    if (before !== undefined && port !== before) return { skipped: `${deferred}: the port of ${service.name} changes from ${before} to ${port}` };
  }
  const localConfig = configForRunMode(rawConfig, 'local');
  for (const [name, info] of stopping) {
    // An older Portler did not record the mode: told apart as restart's plan does.
    const ranIn = recordedRunMode(localConfig, name, info);
    if (ranIn !== undefined && ranIn !== mode) return { skipped: `${deferred}: ${name} changes to ${mode === 'docker' ? 'Docker' : 'local'} mode` };
    if ((info.prod === true) !== (options.prod === true)) return { skipped: `${deferred}: ${name} changes ${options.prod ? 'to' : 'from'} --prod` };
    const mountsSet = info.dockerContainer !== undefined && (config.services[name]?.docker?.volumes ?? []).some((volume) => managedVolumeName(volume) !== undefined);
    // A missing field: an older Portler started it, and which set it mounts is not known here.
    if (mountsSet && info.volumeSet === undefined) return { skipped: `${deferred}: the volume set ${name} runs on is not recorded` };
    if (info.volumeSet !== undefined && (info.volumeSet || undefined) !== (config.volumeSet || undefined)) {
      return { skipped: `${deferred}: ${name} changes to another volume set` };
    }
  }
  if (((await missingManagedVolumes(config, names)) ?? []).length > 0) return { skipped: `${deferred}: a volume is made first` };
  options.signal?.throwIfAborted();

  const receiptsPath = projectStatePath(config.projectDir, 'setup.json');
  const receipts = await fs.readFile(receiptsPath, 'utf8').catch(() => null);
  // As startPhase: `runtime:` images first, which run their service's setup steps in the build.
  const generated = names.filter((name) => config.services[name]!.docker?.build?.generated);
  if (generated.length > 0) {
    const networks = await writeGeneratedDockerfiles(config, generated, options.signal);
    await buildServiceImages(config, generated, assignments, options.signal, baseEnv, networks);
  }
  const setupMode = setupModeKey(config, mode, options.prod);
  await pruneSetupReceipts(config, setupMode);
  let project = false;
  if (runsTopLevelSetup(config, options.setup)) {
    const projectEnv = await withOwnerRuntime(buildProjectEnv(config, baseEnv, assignments, generatedEnv), config.runtime, 'top-level setup', config, options.signal);
    await runSetupStep(config, null, projectEnv, setupMode, options.setup, options.signal, references(null));
    project = true;
  }
  const services = new Set<string>();
  const plainBuilds = new Set<string>();
  // Services whose setup waits for the stop: a build that may use what it writes waits too.
  const deferredSetup = new Set<string>();
  // An image tag that more than one service builds: each build replaces the one before, and the start builds each
  // right before its service runs. Built early, every service would run the last one, so those builds wait.
  const builders = new Map<string, number>();
  for (const other of Object.values(config.services)) {
    if (other.docker?.build) builders.set(other.docker.image, (builders.get(other.docker.image) ?? 0) + 1);
  }
  for (const name of names) {
    const service = config.services[name]!;
    const dependencies = expandAndOrderServices(config, [name]).filter((other) => other !== name);
    // Its setup may need them (a migration needs its database): it waits for the start, as before, and so does a build
    // that may use what that setup writes. A build alone needs no running dependency, only their setup's output.
    const waits = dependencies.some((other) => !kept(other));
    if (waits && stepsFor(service)) {
      deferredSetup.add(name);
      continue;
    }
    if (dependencies.some((other) => deferredSetup.has(other))) continue;
    if (stepsFor(service)) {
      const hostEnv = buildServiceEnv(config, service, baseEnv, generatedEnv, assignments, { viewer: 'host' }).env;
      const env = usesHostRuntime(service, options.setup)
        ? await withOwnerRuntime(hostEnv, service.runtime, `service "${name}"`, config, options.signal) : hostEnv;
      await runSetupStep(config, service, env, setupMode, options.setup, options.signal, references(service));
      services.add(name);
    }
    // After its setup steps, as the service shell builds it.
    if (service.docker?.build && !service.docker.build.generated && builders.get(service.docker.image) === 1) {
      // With the environment the service shell would have built it with: DOCKER_CONFIG or a proxy from a use_env file.
      const built = buildServiceEnv(config, service, baseEnv, generatedEnv, assignments);
      const hostEnv = dockerHostEnv(service, built.env, built.explicitKeys, hostOwnEnv(baseEnv, process.env, config.production === true));
      await buildServiceImages(config, [name], assignments, options.signal, baseEnv, undefined, new Map([[name, hostEnv]]));
      plainBuilds.add(name);
    }
  }
  const ports = Object.fromEntries(Object.entries(assignments).map(([name, assignment]) => [name, assignment.port]));
  return { done: { ports, setupMode, baseEnv, project, services, builds: new Set(generated), plainBuilds, receipts } };
}

/** `early` while the start matches what it saw; else undefined, with its setup receipts put back and the reason said. */
async function earlySetupFor(
  early: EarlySetup | undefined,
  config: PortlerConfig,
  assignments: Assignments,
  setupMode: string,
  newVolumes: readonly string[] | undefined,
): Promise<EarlySetup | undefined> {
  if (early === undefined) return undefined;
  const moved = Object.keys({ ...early.ports, ...assignments }).find((name) => early.ports[name] !== assignments[name]?.port);
  const reason = moved !== undefined
    ? `the port of ${moved} is ${assignments[moved]?.port ?? 'gone'}, not ${early.ports[moved] ?? 'none'} as before the stop`
    : newVolumes?.length ? `volume ${newVolumes.join(', ')} is new` : early.setupMode !== setupMode ? 'the setup mode changed' : undefined;
  if (reason === undefined) {
    early.confirmed = true;
    return early;
  }
  // Receipts the early steps wrote held for the other ports: those steps run again too.
  await forgetEarlySetup(config.projectDir, early, reason);
  return undefined;
}

/** Behind `up` and `restart`: allocates ports and spawns in dependency order. The caller holds the
 * lifecycle lock, so `restart` can keep one lock across its stop and start. */
export async function startPhase(
  rawConfig: PortlerConfig,
  mode: RunMode,
  requestedRootNames: string[],
  options: StartOptions,
): Promise<StartedStack> {
  options.signal?.throwIfAborted();
  // Under --prod only prod.services run; dependencies on left-out services are dropped.
  const { raw, modeConfig, config: launched } = launchConfig(rawConfig, mode, { prod: options.prod, images: options.images });
  const orderedNames = expandAndOrderServices(raw, requestedRootNames);
  const images = options.images ?? {};
  const pidsBefore = await readPids(rawConfig.projectDir);
  // Before the checks below, which read a failed inspect as "running" or blame a volume. restart asks before its stop,
  // for only what it starts: a container it leaves running may be one Docker cannot be asked about.
  if (!options.skipRunning && orderedNames.some((serviceName) => launched.services[serviceName]?.docker)) await assertEngineReachable(options.signal);
  // Running as `ps` reports it: starting a Docker service whose container outlived its `docker run`
  // shell would remove that container. One that cannot be inspected counts as running too.
  const runningNames = new Set(
    await liveServiceNames(rawConfig.projectDir, pidsBefore, (serviceName, message) => {
      process.stderr.write(`[portler] warning: ${serviceName}: ${message}; treating it as running\n`);
    }),
  );

  // Before the overlap check, whose restart hint would keep the running share.
  const liveEntries = [...runningNames].flatMap((name) => pidsBefore?.services[name] ?? []);
  const request = options.share ?? (liveEntries.length === 0 ? options.shareDefault : undefined);
  const share = await chooseShare(liveEntries, request, options.replayShare);
  if (share && options.prod) {
    throw new Error(`this stack is running with --share ${share.target}, which does not apply with --prod; run "portler down" first`);
  }

  let selectedNames: string[];
  if (options.skipRunning) {
    selectedNames = orderedNames.filter((serviceName) => !runningNames.has(serviceName));
  } else {
    // `up worker` with redis running usually means "bring worker back": suggest restarting the requested
    // services not running (all, if every one runs), unless that restart would refuse or differ from this.
    const notRunning = requestedRootNames.filter((serviceName) => !runningNames.has(serviceName));
    const restartNames = notRunning.length > 0 ? notRunning : requestedRootNames;
    const overlap = orderedNames.some((serviceName) => runningNames.has(serviceName));
    const restart = overlap && options.restartHint ? await options.restartHint(restartNames, pidsBefore, runningNames) : undefined;
    ensureNoOverlap(runningNames, orderedNames, restart, restart && !options.detach ? 'restart starts them in the background' : undefined);
    selectedNames = orderedNames;
  }
  if (options.expectStart !== undefined) {
    const planned = new Set(options.expectStart);
    if (selectedNames.length !== planned.size || selectedNames.some((name) => !planned.has(name))) {
      throw new StartSetChangedError(options.expectStart, selectedNames);
    }
  }
  // Only now is it known which services this run starts; a pinned image for any other
  // service would be accepted and never used.
  validateImageOverrideTargets(images, selectedNames, runningNames);
  reportImageOverrides(modeConfig, images);

  const config = applyShare(launched, share);
  checkLaunch(config, mode, selectedNames);
  // Before ports and setup: a worktree's setup must not run while another checkout's database holds the shared volume.
  await assertVolumesFree(config, selectedNames);
  await assertVolumesOwned(config, selectedNames);

  // A proxy that is already running keeps its port, and takes its targets' new ports from state.json;
  // only start (and later stop) it when it is not up yet.
  const proxy = config.proxy;
  const startProxy = proxy !== undefined && !runningNames.has(PROXY_SERVICE_NAME);

  const state = await readState(config.projectDir);
  const reserveNames = servicesWithPorts(config, selectedNames);
  if (startProxy) reserveNames.push(PROXY_SERVICE_NAME);
  options.watcher?.plan(selectedNames, reserveNames);
  const readinessNames = servicesNeedingReadiness(config, selectedNames, requestedRootNames);
  // Before any port is reserved: a missing use_env file must not leave one behind.
  // restart's early setup read it: one snapshot, so a setup step that edits a use_env file changes neither half alone.
  const baseEnv = options.earlySetup?.baseEnv ?? await loadBaseEnv(config, { allowMissing: options.prod });
  await readNeighbours(config);
  // Ctrl-C may end the wait for another project's hold on the port registry: nothing
  // is reserved or started yet. Later waits are not cancellable on purpose: the pid
  // entry written after each spawn is how the rollback finds what to stop.
  const assignments = await allocateAssignments(config, state, reserveNames, runningNames, {
    signal: options.signal,
    recorded: pidsBefore?.services,
  });
  const generatedEnv = buildGeneratedEnv(assignments, config);

  let newVolumes: Awaited<ReturnType<typeof missingManagedVolumes>>;
  try {
    await writeState(config.projectDir, assignments);
    await writeRuntimeEnv(config.projectDir, generatedEnv);
    // Once its ports and state are written: a project whose start failed before that (a folder Portler cannot
    // write, a path too long) is not listed by ps --all.
    await recordKnownProject(config.projectDir, config.filePath);

    printPortTable(assignments, proxy ? [...selectedNames, PROXY_SERVICE_NAME] : selectedNames);
    const running = Object.fromEntries(Object.entries(pidsBefore?.services ?? {}).filter(([name]) => runningNames.has(name)));
    await reportMovedPorts(config, mode, running, reserveNames, assignments, options.portsBefore ?? {}, options.file);
    reportShare(config, startProxy ? [...selectedNames, PROXY_SERVICE_NAME] : selectedNames, assignments);
    warnMissingPortEnv(config, selectedNames);
    if (config.volumeSet && config.volumes.length > 0) {
      process.stdout.write(`[portler] volume set: ${config.volumeSet}\n`);
    }
    // Fires exactly when a set variant is about to be created empty (typo guard).
    await warnMissingVolumeSetVariants(config, selectedNames);
    // Asked before anything spawns: starting a Docker service creates its volumes.
    newVolumes = await missingManagedVolumes(config, selectedNames);
  } catch (error) {
    // Nothing runs yet, so the ports reserved above are this run's alone (no docker CLI, a full disk).
    await releasePorts(config.projectDir, reserveNames).catch((releaseError: Error) => {
      process.stderr.write(`[portler] warning: could not release the ports of ${reserveNames.join(', ')}: ${releaseError.message}\n`);
    });
    throw error;
  }

  const startedEntries = new Map<string, PidServiceInfo>();
  const ready = readyMarks(config.projectDir);
  const children = new Map<string, ReturnType<typeof spawnService>>();
  // A leader that exits leaves its group id reserved only while members remain. So until startup ends, the group of a
  // service whose leader exited is watched: never seen empty since, it is still this run's to stop in a rollback.
  const groups = new Map<string, { pid: number; lost: boolean; timer?: NodeJS.Timeout }>();
  const followGroup = (group: { pid: number; lost: boolean; timer?: NodeJS.Timeout }): void => {
    const check = (): void => {
      if (group.lost || processGroupAlive(group.pid)) return;
      group.lost = true;
      clearInterval(group.timer);
    };
    check();
    if (!group.lost) group.timer = setInterval(check, 50).unref();
  };
  const stopFollowingGroups = (): void => {
    for (const group of groups.values()) {
      clearInterval(group.timer);
      group.lost = true;
    }
  };
  // The live services of other runs the last teardown pass found, as their
  // entries read then: what it kept, it kept for them.
  let foreignRoots: ForeignRoot[] = [];
  // An incomplete teardown is an error, as in `down`: a foreground `up` exiting 0 while its service
  // still holds a port misleads scripts. Safe reservations are still released first.
  const teardown = async ({ keepAdopted = true, startedHere = false }: ForegroundTeardownOptions = {}): Promise<string[]> => {
    const run: ForegroundRun = {
      projectDir: config.projectDir,
      selected: selectedNames,
      reserve: reserveNames,
      started: startedEntries,
      ...(startedHere ? { startedHere: (name: string, info: PidServiceInfo) => {
        const group = groups.get(name);
        const started = startedEntries.get(name);
        return group !== undefined && !group.lost && group.pid === info.pid && started !== undefined && sameEntry(info, started);
      } } : {}),
      // Read again on each pass, as portler.yml may have changed in between.
      unrecordedDependencies: configDependencies(config),
    };
    // What pids.json no longer records of this run (`.portler` deleted, maybe made again, the folder moved, or the file
    // unreadable) the teardown cannot find, but the children this process holds are still its own. Stop them directly
    // first, or this process waits on them forever; only then does the teardown release their ports. Nothing unlisted can
    // be kept for another run, which only keeps what is listed.
    const listed = await readPids(config.projectDir).catch(() => null);
    const recordLost = ![...startedEntries].some(([serviceName, info]) => sameEntry(listed?.services[serviceName], info));
    const unlisted = [...children].filter(([serviceName]) => recordLost || listed?.services[serviceName] === undefined);
    if (unlisted.length > 0) await stopOwnChildren(new Map(unlisted));
    return teardownRun(run, keepAdopted, (roots) => {
      foreignRoots = roots;
    });
  };

  // False once any root is gone, so api's exit frees db while worker still keeps cache. A replaced
  // entry counts as gone, checked first: a restarted Docker root reuses its container name.
  const dependentsAlive = async (): Promise<boolean> => {
    if (foreignRoots.length === 0) return true;
    const now = await readPids(config.projectDir);
    for (const { name, info } of foreignRoots) {
      const entry = now?.services[name];
      if (!sameEntry(entry, info)) return false;
      if ((await entryLiveness(config.projectDir, name, info)).status === 'dead') return false;
    }
    return true;
  };

  try {
    options.signal?.throwIfAborted();
    // prod.require and `required:` entries: a missing value fails here, before setup runs
    // or anything is spawned, naming every missing key instead of failing inside the app.
    assertEnvRequirements(config, selectedNames, baseEnv, { projectSetup: options.setup !== false });

    // Resolve every reference before anything spawns. A container service also gets its host-side env
    // for setup steps and healthcheck commands: `${db.address}` differs between the two.
    const serviceEnvs = new Map<string, ServiceEnv>();
    const hostEnvs = new Map<string, EnvMap>();
    const portsUsedBy = portUseReader(config, assignments, baseEnv);
    const usesPorts = new Map<string, Record<string, number>>();
    const setupReferences = (service: ServiceConfig | null): SetupReferences => ({
      assignments,
      options: hostResolveOptions(config, service, baseEnv, generatedEnv, assignments),
    });
    if (options.setup !== false) setupCommands(config, null, setupReferences(null));
    for (const serviceName of selectedNames) {
      const service = config.services[serviceName]!;
      const built = buildServiceEnv(config, service, baseEnv, generatedEnv, assignments);
      if (service.docker) assertContainerEnv(service, built.env, built.explicitKeys, hostOwnEnv(baseEnv, process.env, config.production === true));
      serviceEnvs.set(serviceName, built);
      usesPorts.set(serviceName, portsUsedBy(service));
      hostEnvs.set(serviceName, service.docker ? buildServiceEnv(config, service, baseEnv, generatedEnv, assignments, { viewer: 'host' }).env : built.env);
      validateHealthcheckReferences(service, assignments, hostResolveOptions(config, service, baseEnv, generatedEnv, assignments));
      if (options.setup !== false && !service.docker?.fromRuntime) setupCommands(config, service, setupReferences(service));
    }

    // Only build the project view for project steps: shared env may use `self.*`, which
    // means nothing for the project.
    const projectEnv = options.setup !== false && config.setup?.length
      ? buildProjectEnv(config, baseEnv, assignments, generatedEnv) : {};
    // A non-empty template can resolve to empty, so check the composed envs too.
    assertEnvRequirements(config, selectedNames, baseEnv, {
      projectSetup: options.setup !== false,
      projectEnv,
      envs: new Map([...serviceEnvs].map(([name, built]) => [name, built.env])),
    });

    for (const warning of endOfLifeWarnings(config, selectedNames)) process.stderr.write(`[portler] warning: ${warning}\n`);

    // `runtime:` tools go first on PATH for what runs on this machine: a local service's command and healthcheck
    // command, and setup steps (a container service's too). A missing tool is installed here, before anything starts.
    const setupEnvs = new Map<string, EnvMap>();
    for (const serviceName of selectedNames) {
      const service = config.services[serviceName]!;
      if (!usesHostRuntime(service, options.setup)) continue;
      const withTools = await withOwnerRuntime(hostEnvs.get(serviceName)!, service.runtime, `service "${serviceName}"`, config, options.signal);
      setupEnvs.set(serviceName, withTools);
      if (service.docker) continue;
      hostEnvs.set(serviceName, withTools);
      serviceEnvs.set(serviceName, { ...serviceEnvs.get(serviceName)!, env: withTools });
    }
    const projectSetupEnv = runsTopLevelSetup(config, options.setup)
      ? await withOwnerRuntime(projectEnv, config.runtime, 'top-level setup', config, options.signal) : projectEnv;

    const early = await earlySetupFor(options.earlySetup, config, assignments, setupModeKey(config, mode, options.prod), newVolumes);
    // Before setup and before anything starts: a failed build then leaves nothing behind.
    const generatedBuilds = selectedNames.filter((name) => config.services[name]!.docker?.build?.generated && !early?.builds.has(name));
    if (generatedBuilds.length > 0) {
      const networks = await writeGeneratedDockerfiles(config, generatedBuilds, options.signal);
      await buildServiceImages(config, generatedBuilds, assignments, options.signal, baseEnv, networks);
    }
    // Before setup, which then runs against this checkout's copy.
    await seedCheckoutVolumes(config, selectedNames, options.signal);

    const setupMode = setupModeKey(config, mode, options.prod);
    // Receipts are reconciled even with --no-setup: a step removed while setup was skipped
    // must not keep a receipt that a later normal up would trust.
    await pruneSetupReceipts(config, setupMode);
    // A managed volume about to be created is empty, so migration receipts no longer hold for it in
    // either run mode that mounts it. Also with --no-setup, which still creates the volume.
    if (newVolumes?.length) {
      if (await forgetVolumeSetupReceipts(config)) {
        process.stdout.write(`[portler] new volume ${newVolumes.join(', ')}: setup steps run again\n`);
      }
    }
    if (options.setup !== false && !early?.project) {
      await runSetupStep(config, null, projectSetupEnv, setupMode, options.setup, options.signal, setupReferences(null));
    }

    // A member can die after its readiness wait, while a later level or the proxy starts: check after
    // each step. Retained dependencies go by serviceLiveness, not pid (a container can outlive its shell,
    // an unreaped zombie passes kill(pid, 0)); an uninspectable one is not reported dead.
    const retained = orderedNames.filter((name) => runningNames.has(name) && !selectedNames.includes(name));
    const assertMembersAlive = async (): Promise<void> => {
      const retainedInfo = retained.map((name) => pidsBefore?.services[name]);
      const probe = (index: number): Promise<ServiceLiveness | undefined> => {
        const info = retainedInfo[index];
        return info === undefined ? Promise.resolve(undefined) : serviceLiveness(config.projectDir, retained[index]!, info);
      };
      const retainedLiveness = await Promise.all(retained.map((_, index) => probe(index)));
      // A pid-only verdict goes stale if that process exits during another inspect: recheck those pids
      // before reading the children, probing a gone one again (its container may run on) until none is.
      const reprobed = new Set<number>();
      for (;;) {
        const stale = retained
          .map((_, index) => index)
          .filter((index) => {
            const result = retainedLiveness[index];
            return result?.status === 'running' && result.via === 'pid' && !isPidAlive(retainedInfo[index]!.pid);
          });
        if (stale.length === 0) break;
        const again = stale.filter((index) => !reprobed.has(index));
        for (const index of stale) {
          if (reprobed.has(index)) retainedLiveness[index] = { status: 'dead' };
        }
        if (again.length === 0) continue;
        again.forEach((index) => reprobed.add(index));
        const answers = await Promise.all(again.map((index) => probe(index)));
        again.forEach((index, k) => {
          retainedLiveness[index] = answers[k];
        });
      }
      const retainedDied = retained.filter((_, index) => retainedLiveness[index]?.status === 'dead');
      // Read the children after the probes above: a docker inspect can take a while,
      // and a child that exited during it must not slip past the last check of the run.
      const spawnedDied = [...children]
        .filter(([name, child]) => name !== PROXY_SERVICE_NAME && (child.exitCode !== null || child.signalCode !== null))
        .map(([name]) => name);
      const died = [...spawnedDied, ...retainedDied];
      if (died.length === 0) return;
      // A retained service's log file is the best pointer, whether or not its run was detached.
      const logOf = (name: string): string | undefined =>
        options.detach || retainedDied.includes(name) ? serviceLogPath(config.projectDir, name) : undefined;
      const status = (name: string): string => {
        const child = spawnedDied.includes(name) ? children.get(name) : undefined;
        const text = child ? exitStatus(child) : undefined;
        return text ? ` (${text})` : '';
      };
      if (died.length === 1) throw serviceExitedError(died[0]!, `exited${status(died[0]!)} while the stack was still starting`, logOf(died[0]!));
      throw new Error(
        `services ${died.map((name) => `${name}${status(name)}`).join(', ')} exited while the stack was still starting. ` +
          `${died.map((name) => logLocationHint(name, logOf(name))).join('; ')}, then run the same command again.`,
      );
    };
    for (const level of dependencyLevels(config, selectedNames)) {
      const readinessWaits: Array<Promise<void>> = [];

      for (const serviceName of level) {
        options.signal?.throwIfAborted();
        const service = config.services[serviceName]!;
        const { env: serviceEnv, explicitKeys } = serviceEnvs.get(serviceName)!;
        const hostEnv = hostEnvs.get(serviceName)!;
        // An image built from `runtime` runs the service's setup steps in its build.
        const ranEarly = (done: ReadonlySet<string> | undefined): boolean => done?.has(serviceName) === true;
        if (options.setup !== false && !service.docker?.fromRuntime && !ranEarly(early?.services)) {
          await runSetupStep(config, service, setupEnvs.get(serviceName) ?? hostEnv, setupMode, options.setup, options.signal, setupReferences(service));
        }
        options.signal?.throwIfAborted();
        let childExited = false;
        const logFilePath = options.detach ? serviceLogPath(config.projectDir, serviceName) : undefined;
        let containerRunning: Promise<boolean> | undefined;
        let staleId: string | undefined;
        // The healthcheck timeout counts from here: the spawn, or once its container runs, so a pull does not use it up.
        let readyFrom = Date.now();
        const needsReady = readinessNames.has(serviceName);
        await startWithVolumesLocked(config, serviceName, async () => {
          // A container of an earlier run can still run under the name until the `docker run` script removes it.
          const stale = service.docker
            ? await ownedContainerLiveness(service.docker.containerName, config.projectDir, serviceName).catch(() => undefined)
            : undefined;
          staleId = stale?.status === 'running' ? stale.id : undefined;
          readyFrom = Date.now();
          const spawned = ranEarly(early?.plainBuilds) ? { ...service, docker: { ...service.docker!, build: { ...service.docker!.build!, prebuilt: true as const } } } : service;
          const child = spawnService(config, spawned, serviceEnv, explicitKeys, assignments[serviceName], assignments, !options.detach, logFilePath, baseEnv);
          const group = child.pid === undefined ? undefined : { pid: child.pid, lost: false };
          if (group) groups.set(serviceName, group);
          child.once('exit', () => {
            childExited = true;
            if (group) followGroup(group);
          });
          // A spawn that fails emits only 'error', never 'exit'.
          child.once('error', () => {
            childExited = true;
          });
          children.set(serviceName, child);
          if (options.detach) child.unref();
          if (service.docker) {
            // No deadline: an image pull takes as long as it takes, and the volume lock stays held until the
            // container runs or the `docker run` script has ended. Ctrl-C ends both.
            containerRunning = waitForContainerRunning(
              service.docker.containerName,
              config.projectDir,
              serviceName,
              () => childExited || options.signal?.aborted === true,
              staleId,
            );
            // A throw below leaves it unawaited; its own awaiters still see the rejection.
            containerRunning.catch(() => {});
          }

          const info = await pidInfoFor(config, service, child, assignments[serviceName], {
            runMode: mode,
            ...(options.images?.[serviceName] !== undefined ? { image: options.images[serviceName] } : {}),
            ...(options.setup === false ? { setup: false } : {}),
            usesPorts: usesPorts.get(serviceName)!,
          });
          if (needsReady || service.docker) info.startingBy = process.pid;
          startedEntries.set(serviceName, info);
          // Before the entry: the watcher acts only on entries pids.json still holds.
          await options.watcher?.record(serviceName, info);
          await recordPidEntry(config, serviceName, info);
        }, () => containerRunning ?? Promise.resolve(), options.signal);
        // A Docker service has started once its container runs: the `docker run` script can refuse a volume or the
        // container can exit at once, and a readiness check such as `true` must not pass before that.
        const untilContainerRuns = async (): Promise<void> => {
          if (containerRunning === undefined) return;
          const build = service.docker!.build;
          // A generated image is built before this; only a pull or a `build:` runs in the `docker run` script.
          const slowStep = build?.generated || ranEarly(early?.plainBuilds) ? undefined : `${build ? 'an image build' : 'an image pull'} can take a while`;
          const notice = setTimeout(() => {
            const why = [slowStep, options.signal ? 'Ctrl-C stops and rolls back' : undefined].filter(Boolean).join('; ');
            process.stdout.write(`[portler] ${serviceName}: waiting for its container to run${why ? ` (${why})` : ''}\n`);
          }, CONTAINER_WAIT_NOTICE_MS);
          let running: boolean;
          try {
            running = await containerRunning;
          } finally {
            clearTimeout(notice);
            // The `docker run` script writes to the log with -d; a change of owners in the user's volume belongs on the terminal.
            const notices = logFilePath ? volumeOwnerNotices(config, service.docker!) : [];
            if (notices.length > 0) {
              const printed = new Set((await readLogStart(logFilePath!)).split('\n'));
              for (const notice of notices) if (printed.has(notice)) process.stdout.write(`${notice}\n`);
            }
          }
          options.signal?.throwIfAborted();
          if (!running || childExited) {
            const status = exitStatus(children.get(serviceName)!);
            throw serviceExitedError(serviceName, `exited during startup${status ? ` (${status})` : ''}`, logFilePath);
          }
          readyFrom = Date.now();
          if (assignments[serviceName] === undefined) process.stdout.write(`[portler] ${serviceName}: started (container ${service.docker!.containerName})\n`);
        };
        // Started at once, so a later sibling's setup does not count against this service's timeout.
        const wait = needsReady
          ? (async () => {
              await untilContainerRuns();
              await waitForServiceReady(
                config,
                service,
                hostEnv,
                assignments,
                assignments[serviceName],
                () => childExited,
                service.docker ? DOCKER_TCP_HOLD_MS : 0,
                logFilePath,
                options.signal,
                hostResolveOptions(config, service, baseEnv, generatedEnv, assignments),
                readyFrom,
              );
              const assignment = assignments[serviceName];
              if (config.share && assignment && shareForwardSpec(config, service, assignment) && readinessProvesListening(service, assignment)) {
                await waitForSharedPort(config.share, assignment, () => childExited, options.signal);
              }
            })()
          : service.docker ? untilContainerRuns() : undefined;
        if (wait) {
          const marked = wait.then(() => ready.record(serviceName, startedEntries.get(serviceName)!));
          // A later sibling's setup can fail first: this failure must not be an unhandled rejection.
          marked.catch(() => {});
          readinessWaits.push(marked);
        }
      }

      // Promise.all fails on the first without waiting for slower siblings.
      await Promise.all(readinessWaits);
      await assertMembersAlive();
      options.signal?.throwIfAborted();
    }

    // The proxy starts last so every routed service already listens; it
    // tolerates down targets anyway by answering 502.
    options.signal?.throwIfAborted();
    if (proxy && startProxy) {
      let proxyExited = false;
      const follow = { stateFile: statePath(config.projectDir), project: config.projectDir, shared: config.share !== undefined };
      const proxyLog = options.detach ? serviceLogPath(config.projectDir, PROXY_SERVICE_NAME) : undefined;
      const child = spawnProxy(proxy, assignments, !options.detach, config.share, follow, proxyLog);
      // From the spawn on: the message can come while the pid is recorded.
      const listening = proxyListening(child, options.signal);
      listening.catch(() => {});
      child.once('exit', () => {
        proxyExited = true;
      });
      children.set(PROXY_SERVICE_NAME, child);
      if (options.detach) child.unref();

      const info = { ...(await proxyPidInfoFor(config, child, assignments[PROXY_SERVICE_NAME]!)), startingBy: process.pid };
      startedEntries.set(PROXY_SERVICE_NAME, info);
      await options.watcher?.record(PROXY_SERVICE_NAME, info);
      await recordPidEntry(config, PROXY_SERVICE_NAME, info);
      await listening;
      // The synthetic config gives the default TCP wait, so the project URL prints only once
      // the proxy accepts connections.
      await waitForServiceReady(
        config,
        proxyServiceConfig(config, proxy),
        {},
        assignments,
        assignments[PROXY_SERVICE_NAME],
        () => proxyExited,
        0,
        proxyLog,
        options.signal,
      );
      if (config.share) {
        await waitForSharedPort(config.share, assignments[PROXY_SERVICE_NAME]!, () => proxyExited, options.signal);
        if (proxyExited) throw new Error(`the proxy exited while it was opening its shared listeners. ${logLocationHint(PROXY_SERVICE_NAME, proxyLog)}, then run the same command again.`);
      }
      await ready.record(PROXY_SERVICE_NAME, info);
      // The mark can wait a moment for the project lock: the proxy must still run after it.
      if (proxyExited) throw new Error(`the proxy exited while the stack was still starting. ${logLocationHint(PROXY_SERVICE_NAME, proxyLog)}, then run the same command again.`);
      await assertMembersAlive();
      options.signal?.throwIfAborted();
    }
  } catch (error) {
    await ready.stop();
    process.stderr.write(
      startedEntries.size > 0 || children.size > 0
        ? '[portler] startup failed — stopping already-started services and releasing allocated ports\n'
        : options.stoppedBefore?.length
          ? `[portler] startup failed after restart stopped ${options.stoppedBefore.join(', ')} — releasing allocated ports\n`
          : '[portler] startup failed before any service started — releasing allocated ports\n',
    );
    // The rollback reports its own problems and must not replace the startup error. It keeps nothing
    // for another run: this run's services were not running before, and a kept child is unsupervised.
    try {
      await teardown({ keepAdopted: false, startedHere: true });
    } catch (teardownError) {
      process.stderr.write(`[portler] warning: rollback was incomplete: ${(teardownError as Error).message}\n`);
    } finally {
      stopFollowingGroups();
    }
    throw error;
  }

  if (proxy) {
    process.stdout.write(`[portler] project url: ${assignments[PROXY_SERVICE_NAME]!.url}\n`);
  }

  await forgetStopped(config.projectDir, [...selectedNames, PROXY_SERVICE_NAME]);
  stopFollowingGroups();
  // With a signal, startServices says it once a late signal can no longer roll the start back.
  if (options.detach && !options.signal) {
    process.stdout.write('[portler] services started in background\n');
  }

  return { children, teardown, dependentsAlive, detached: options.detach };
}

/** Foreground startup cancellation, as `up` and `up k8s` install it. */
export interface StartupCancellation {
  /** Aborted (with the signal's name as reason) on the first SIGINT/SIGTERM/SIGHUP; none with `detach`. */
  signal: AbortSignal | undefined;
  /** 130, 143 or 129 once a signal arrived. */
  exitCode: () => number | undefined;
  /** Remove the handlers. */
  unlisten: () => void;
  /** Starts the foreground supervisor, then removes these handlers: never none at all, or a Ctrl-C in between would
   * kill this process outright (the default action) and skip the teardown. `supervise` must add its own at once. */
  handOff: <T>(supervise: () => Promise<T>) => Promise<T>;
}

/** `detach` installs no handlers (`up k8s -d`); otherwise they exist before startup can spawn anything. */
export function listenForStartupCancellation(detach: boolean): StartupCancellation {
  if (detach) return { signal: undefined, exitCode: () => undefined, unlisten: () => {}, handOff: (supervise) => supervise() };
  const cancellation = new AbortController();
  let signalCode: number | undefined;
  const cancel = (signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP'): void => {
    if (signalCode !== undefined) return;
    signalCode = signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 129;
    process.stderr.write(`[portler] received ${signal}, stopping services...\n`);
    // Like the running supervisor: a second Ctrl-C during the rollback gets the
    // default handling, so a stuck rollback can still be interrupted. A closed terminal
    // (SIGHUP) stays handled, so it cannot cut the rollback short.
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    // Carry the signal through to an active setup shell, or to the docker/kubectl command a Kubernetes start
    // is waiting on (SIGINT as SIGINT, the others as SIGTERM).
    cancellation.abort(signal);
  };
  const interrupt = (): void => cancel('SIGINT');
  const terminate = (): void => cancel('SIGTERM');
  const hangUp = (): void => cancel('SIGHUP');
  const unlisten = (): void => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    process.off('SIGHUP', hangUp);
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  process.on('SIGHUP', hangUp);
  const handOff = <T>(supervise: () => Promise<T>): Promise<T> => {
    const supervising = supervise();
    unlisten();
    return supervising;
  };
  return { signal: cancellation.signal, exitCode: () => signalCode, unlisten, handOff };
}

/** startPhase under the lifecycle lock. The foreground wait runs outside it, or it would block every
 * command until Ctrl-C, including the `down` meant to stop it. The teardown that ends the wait retakes
 * the lock; startPhase's failure path already holds it and uses the raw teardown, so nothing nests. */
export async function startServices(
  rawConfig: PortlerConfig,
  mode: RunMode,
  requestedRootNames: string[],
  options: StartOptions,
): Promise<number> {
  // `up -d` too: a Ctrl-C while it waits for a service rolls back what it started, like a foreground start.
  const cancellation = listenForStartupCancellation(false);
  const { signal } = cancellation;
  // A foreground run's services outlive it in their own sessions: its watcher stops them if this process dies first.
  const watcher = options.detach ? undefined : startWatcher(rawConfig.projectDir);
  try {
    // The signal also ends a wait for a lock another command holds.
    const stack = await withLifecycleLock(rawConfig.projectDir, async () => {
      const stack = await startPhase(rawConfig, mode, requestedRootNames, {
        ...options,
        ...(signal ? { signal } : {}),
        ...(watcher ? { watcher } : {}),
      });
      // A signal that arrived after the last startup check still rolls back under this lock.
      if (signal?.aborted) {
        try {
          await stack.teardown({ keepAdopted: false });
        } catch (error) {
          process.stderr.write(`[portler] warning: rollback was incomplete: ${(error as Error).message}. Run "portler down" to stop what is left.\n`);
        }
        signal.throwIfAborted();
      }
      return stack;
    }, { signal, purpose: UP_PURPOSE });

    // With `.portler` gone (the folder deleted or moved), the lock would create it again: tear down without it. Nothing is
    // listed then, so the teardown stops the children this process holds directly.
    const foregroundTeardown = async (teardownOptions?: ForegroundTeardownOptions): Promise<string[]> =>
      (await portlerDirGone(rawConfig.projectDir))
        ? stack.teardown(teardownOptions)
        : withLifecycleLockForTeardown(rawConfig.projectDir, () => stack.teardown(teardownOptions));
    if (signal?.aborted) {
      // A signal during the lock's release still belongs to startup; tear down under the lock. With -d nothing supervises
      // what it keeps, so it keeps what another run adopted while the lock was free.
      try {
        await foregroundTeardown({ keepAdopted: stack.detached });
      } catch (error) {
        // The exit code says a signal ended the start; this says what it left.
        process.stderr.write(`[portler] warning: rollback was incomplete: ${(error as Error).message}. Run "portler down" to stop what is left.\n`);
      }
      return cancellation.exitCode()!;
    }
    if (stack.detached) {
      cancellation.unlisten();
      process.stdout.write('[portler] services started in background\n');
      return 0;
    }

    return await cancellation.handOff(() => waitForForegroundServices(stack.children, foregroundTeardown, { dependentsAlive: stack.dependentsAlive }));
  } catch (error) {
    const exitCode = cancellation.exitCode();
    if (exitCode !== undefined) return exitCode;
    throw error;
  } finally {
    cancellation.unlisten();
    // This run's own teardown is over, whatever it did: the watcher leaves the rest to `down`.
    await watcher?.done();
  }
}

/** `--share`, refused with --prod, whose ports belong behind the deployment's own edge. */
export function shareRequest(args: Pick<ParsedArgs, 'share' | 'prod'>): string | undefined {
  if (args.prod && args.share !== undefined && args.share !== 'none') {
    throw new UsageError('--share does not apply with --prod; put a production stack behind its own edge (see "Behind a TLS edge" in the proxy guide)');
  }
  return args.share;
}

/** PORTLER_SHARE: only a default for a stack that is not running yet, and never under --prod. */
export function shareDefault(args: Pick<ParsedArgs, 'prod'>): string | undefined {
  return args.prod ? undefined : process.env.PORTLER_SHARE?.trim() || undefined;
}

export async function commandUp(args: ParsedArgs): Promise<number> {
  const { mode, requested } = parseRunMode(args.positionals);
  if (mode === 'k8s') {
    if (args.prod || args.setup !== undefined) throw new UsageError('--prod, --setup and --no-setup do not apply to k8s mode; build images separately');
    if (args.volumeSet !== undefined) throw new UsageError('--volume-set applies to Docker volumes, not "portler up k8s"');
    return commandUpK8s(args, requested);
  }

  const loadedConfig = await loadConfig(process.cwd(), args.file, { volumeSet: args.volumeSet });
  assertImageTargets(loadedConfig, args.images);
  const rawConfig = productionServices(loadedConfig, args.prod, requested);
  const requestedRootNames = selectServiceNames(rawConfig, requested);
  return startServices(rawConfig, mode, requestedRootNames, {
    detach: args.detach,
    prod: args.prod,
    setup: args.setup,
    images: args.images,
    share: shareRequest(args),
    shareDefault: shareDefault(args),
    ...(args.file !== undefined ? { file: args.file } : {}),
    // Offered only if the suggested restart would pass its checks and replay nothing this
    // command did not say (a pin on a service it leaves running, a stale entry's --prod or mode).
    restartHint: async (serviceNames, pidsBefore, runningNames) => {
      const request: RestartRequest = {
        mode,
        requested: serviceNames,
        modeExplicit: mode === 'docker',
        prod: args.prod,
        setup: args.setup,
        images: args.images,
      };
      const accepted = await restartAccepts(loadedConfig, request, pidsBefore, runningNames);
      return accepted ? restartSuggestion(args, mode, serviceNames) : undefined;
    },
  });
}
