import { configForRunMode, loadBaseEnv, loadConfig, managedVolumeMount, managedVolumeName, type RunMode, withReleaseVolumeRoot } from '../../config/index.ts';
import { makeAssignment, releasePorts, servicesToAllocate } from '../../ports/index.ts';
import { buildProjectEnv } from '../../setup/index.ts';
import { productionServices } from '../../config/production.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { assertEnvRequirements, buildGeneratedEnv, buildServiceEnv, exportEnvReader, hostOwnEnv, hostResolveOptions, resolveEnvValue, serviceViewer } from '../../env/index.ts';
import { assertVolumesFree, assertVolumesOwned } from '../../volumes/index.ts';
import { K8S_FORWARD_COMMAND } from '../../k8s/index.ts';
import { readNeighbours } from '../../neighbours/index.ts';
import { assertContainerEnv, shellQuote } from '../../process/docker.ts';
import { forgetStopped, isPidAlive, liveServiceNames, mountedVolumeSet, readPids, rememberStopped, stoppedServices, stopServices, type MountedVolumeSet } from '../../process/index.ts';
import { assertEngineReachable } from '../../process/ownership.ts';
import { readState } from '../../state/index.ts';
import { RESTART_PURPOSE, withLifecycleLock } from '../../state/lock.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { sameShare } from '../../share/settings.ts';
import { beforeAdvice } from '../../update/hint.ts';
import type { Assignments, EnvMap, PidServiceInfo, PidsFile, PortlerConfig, ServiceConfig, ShareSettings } from '../../types/index.ts';
import { assertImageTargets, expandAndOrderServices, parseRunMode, recordedRunMode, selectServiceNames, validateImageOverrideTargets } from '../services.ts';
import { checkLaunch, type EarlySetup, forgetEarlySetup, launchConfig, prepareRuntimes, setupBeforeStop, StartSetChangedError, startPhase, validateHealthcheckReferences } from './up.ts';

/** The error of a restart whose new plan is refused after the stop: `reason` whole, then what is stopped (`stopped`: "api is"). */
export function refusedAfterStop(what: string, reason: string, stopped: string): string {
  return beforeAdvice(reason, (problem) => `${what}, and starting again is refused: ${problem} Nothing was started, so ${stopped} stopped.`);
}

/** The error of a start that failed after restart stopped `stoppedText`: the error whole, then what restart did. */
export function failedAfterStop(message: string, stoppedText: string): string {
  return beforeAdvice(message, (problem) => `${problem.replace(/\.?$/, '.')} Restart had stopped ${stoppedText} before this; "portler ps" shows what runs now.`);
}

export interface RestartLaunch {
  prod: boolean;
  mode: RunMode;
  images: Record<string, string>;
  setup: boolean | undefined;
  /** The volume set the managed volumes are mounted from; undefined for the base volumes. */
  volumeSet: string | undefined;
  /** What was taken from pids.json rather than from the command line, for the notice. */
  replayed: string[];
  /** Recorded pins that do not apply in the chosen run mode (the service is not a container there). */
  droppedPins: string[];
  /** The recorded `--share`, replayed for every service this restart touches. */
  share?: ShareSettings;
}

export interface RestartPlanInput {
  rawConfig: PortlerConfig;
  /** Every recorded entry, live or stale. */
  running: Readonly<Record<string, PidServiceInfo>>;
  /** Names whose process is alive. */
  runningNow: ReadonlySet<string>;
  /** Recorded names this restart stops. */
  stopping: readonly string[];
  /** Recorded names this restart touches: the ones it stops and the dependencies it leaves running. */
  involved: readonly string[];
  /** Names startPhase will start again. */
  starting: readonly string[];
  requestedMode: RunMode;
  modeExplicit: boolean;
  prod: boolean | undefined;
  setup: boolean | undefined;
  images: Readonly<Record<string, string>> | undefined;
  /** Whether --volume-set or PORTLER_VOLUME_SET chose the set (rawConfig.volumeSet); then nothing is replayed. */
  volumeSetGiven: boolean;
  /** For containers recorded without a set: the set their volumes show ('' for the base volumes),
   * null when unreadable. An absent name mounts no managed volume. */
  mountedVolumeSets?: Readonly<Record<string, string | null>>;
}

const KUBERNETES_RESTART_HINT =
  'Run "portler down k8s" followed by "portler up k8s" instead ' +
  '(a k8s restart has to re-apply manifests and re-establish port-forwards, which restart does not do).';

function list(names: readonly string[]): string {
  return names.join(', ');
}

function verb(names: readonly string[], singular: string, plural: string): string {
  return names.length === 1 ? singular : plural;
}

function withVolumeSet(config: PortlerConfig, launch: RestartLaunch): PortlerConfig {
  return launch.volumeSet === config.volumeSet ? config : { ...config, volumeSet: launch.volumeSet };
}

/** Replays what pids.json recorded (--prod, run mode, --image pins, --no-setup, volume set); flags
 * override it for the restarted services. Throws if a dependency left running is in another mode. */
export function planRestart(input: RestartPlanInput): RestartLaunch {
  const { rawConfig, running, runningNow, involved, starting } = input;
  const entry = (name: string): PidServiceInfo => {
    const info = running[name];
    if (info === undefined) throw new Error(`restart: no recorded entry for ${name}`);
    return info;
  };
  const stoppingSet = new Set(input.stopping);
  const restarted = involved.filter((name) => stoppingSet.has(name));
  const leftAlone = involved.filter((name) => !stoppingSet.has(name) && runningNow.has(name));
  const replayed: string[] = [];

  // An `up k8s` entry is the port-forward: relaunching it as a local process would leave the
  // cluster workload as it was. Entries without runMode are known by the forward's command.
  const kubernetes = involved.filter((name) => {
    const info = entry(name);
    return info.runMode === 'k8s' || info.command.startsWith(`${K8S_FORWARD_COMMAND} `);
  });
  if (kubernetes.length > 0) {
    throw new Error(
      `${list(kubernetes)} ${verb(kubernetes, 'was', 'were')} started with "portler up k8s", and restart does not support Kubernetes mode. ` +
        KUBERNETES_RESTART_HINT,
    );
  }

  const localConfig = configForRunMode(rawConfig, 'local');
  const recordedMode = (name: string): RunMode | undefined => recordedRunMode(localConfig, name, entry(name));
  const modeWord = (prod: boolean): string => (prod ? 'production' : 'development');

  let prod: boolean;
  if (input.prod === true) {
    prod = true;
  } else {
    const modes = new Set(involved.map((name) => entry(name).prod === true));
    if (modes.size > 1) {
      const prodNames = involved.filter((name) => entry(name).prod === true);
      const devNames = involved.filter((name) => entry(name).prod !== true);
      throw new Error(
        `${list(prodNames)} ${verb(prodNames, 'was', 'were')} started with --prod and ${list(devNames)} in development mode, ` +
          'so there is no one mode to replay. Pass --prod to restart everything in production mode, or run "portler down" and then "portler up" to start over.',
      );
    }
    prod = modes.has(true);
    if (prod) replayed.push('--prod');
  }

  let mode: RunMode;
  if (input.modeExplicit) {
    mode = input.requestedMode;
  } else {
    const modes = new Set(involved.map(recordedMode).filter((recorded) => recorded !== undefined));
    if (modes.size > 1) {
      const dockerNames = involved.filter((name) => recordedMode(name) === 'docker');
      const localNames = involved.filter((name) => recordedMode(name) === 'local');
      throw new Error(
        `${list(dockerNames)} ${verb(dockerNames, 'was', 'were')} started in Docker mode and ${list(localNames)} as ${verb(localNames, 'a local process', 'local processes')}, ` +
          'so there is no one run mode to replay. Pass "docker" to restart in Docker mode, or run "portler down" and then "portler up" to start over.',
      );
    }
    mode = input.requestedMode;
    for (const recorded of modes) mode = recorded;
    if (mode === 'docker') replayed.push('docker');
  }

  // Nothing this restart leaves running may end up next to the restarted
  // services in the other mode: its command, env and addresses would not match.
  const restartedText = restarted.length > 0 ? list(restarted) : 'the restarted services';
  const otherProd = leftAlone.filter((name) => (entry(name).prod === true) !== prod);
  if (otherProd.length > 0) {
    const flag = prod ? ' --prod' : '';
    throw new Error(
      `${list(otherProd)} ${verb(otherProd, 'is', 'are')} running in ${modeWord(!prod)} mode, and this restart would leave ${verb(otherProd, 'it', 'them')} there next to ` +
        `${restartedText} in ${modeWord(prod)} mode. Restart ${verb(otherProd, 'it', 'them')} as well ("portler restart${flag}" with no names restarts everything), ` +
        `or run "portler down" and then "portler up${flag}" to switch modes.`,
    );
  }
  const otherMode = leftAlone.filter((name) => {
    const recorded = recordedMode(name);
    return recorded !== undefined && recorded !== mode;
  });
  if (otherMode.length > 0) {
    const dockerFlag = mode === 'docker' ? ' docker' : '';
    const theirs = mode === 'docker' ? 'as a local process' : 'in Docker mode';
    const ours = mode === 'docker' ? 'in Docker mode' : 'as local processes';
    throw new Error(
      `${list(otherMode)} ${verb(otherMode, 'is', 'are')} running ${theirs}, and this restart would run ${restartedText} ${ours} next to ${verb(otherMode, 'it', 'them')}; ` +
        `Portler does not mix the two in one stack. Restart ${verb(otherMode, 'it', 'them')} as well ("portler restart${dockerFlag}" with no names restarts everything), ` +
        `or run "portler down" and then "portler up${dockerFlag}".`,
    );
  }

  // A recorded pin is replayed unless the command pins the service anew, and only where it is a
  // container in the chosen run mode; elsewhere the flag would change nothing.
  const modeConfig = configForRunMode(rawConfig, mode);
  const images: Record<string, string> = {};
  const droppedPins: string[] = [];
  for (const name of starting) {
    const pin = Object.hasOwn(running, name) ? entry(name).image : undefined;
    if (pin === undefined || (input.images !== undefined && Object.hasOwn(input.images, name))) continue;
    if (modeConfig.services[name]?.docker === undefined) {
      droppedPins.push(name);
      continue;
    }
    images[name] = pin;
    replayed.push(`--image ${name}=${pin}`);
  }
  Object.assign(images, input.images ?? {});

  // startPhase takes one setup choice, so every recorded service started again, a returning
  // dead dependency included, must agree, or one's --no-setup would skip another's steps.
  let setup = input.setup;
  if (setup === undefined) {
    const recorded = starting.filter((name) => Object.hasOwn(running, name));
    const skipped = recorded.filter((name) => entry(name).setup === false);
    const withSetup = recorded.filter((name) => entry(name).setup !== false);
    if (skipped.length > 0 && withSetup.length > 0) {
      throw new Error(
        `${list(skipped)} ${verb(skipped, 'was', 'were')} started with --no-setup and ${list(withSetup)} with ${verb(withSetup, 'its', 'their')} setup steps, ` +
          'so there is no one setup choice to replay. Pass --setup or --no-setup to choose for every service this restart starts.',
      );
    }
    if (skipped.length > 0) {
      setup = false;
      replayed.push('--no-setup');
    }
  }

  // Replayed, or a database started on `--volume-set branch` comes back on other data. Recorded
  // containers mounting an `@` volume here vote, by recorded set, else mounted set (unreadable: refused).
  let volumeSet = rawConfig.volumeSet;
  if (!input.volumeSetGiven) {
    const mounted = input.mountedVolumeSets ?? {};
    const voted = new Map<string, string>();
    const unknown: string[] = [];
    for (const name of starting) {
      if (!Object.hasOwn(running, name)) continue;
      const info = entry(name);
      if (info.dockerContainer === undefined) continue;
      if (!(modeConfig.services[name]?.docker?.volumes ?? []).some((volume) => managedVolumeName(volume) !== undefined)) continue;
      const set = info.volumeSet !== undefined ? info.volumeSet : Object.hasOwn(mounted, name) ? mounted[name] : undefined;
      if (set === null) unknown.push(name);
      else if (set !== undefined) voted.set(name, set);
    }
    if (unknown.length > 0) {
      throw new Error(
        `${list(unknown)} ${verb(unknown, 'was', 'were')} started by an older Portler, which did not record the volume set, and ` +
          `${verb(unknown, 'its container does', 'their containers do')} not show which set ${verb(unknown, 'it mounts', 'they mount')}. ` +
          `Pass --volume-set <name> to start ${verb(unknown, 'it', 'them')} on that set, or run "portler down ${unknown.join(' ')}" ` +
          `first to start ${verb(unknown, 'it', 'them')} on the base volumes.`,
      );
    }
    const sets = [...new Set(voted.values())];
    if (sets.length > 1) {
      const groups = sets.map((set) => {
        const names = [...voted.keys()].filter((name) => voted.get(name) === set);
        return `${list(names)} on ${set ? `volume set "${set}"` : 'the base volumes'}`;
      });
      throw new Error(
        `this restart would start ${groups.join(' and ')} again, so there is no one volume set to replay. ` +
          'Pass --volume-set to mount one set for all of them, or restart them in separate commands.',
      );
    }
    if (sets[0]) {
      volumeSet = sets[0];
      replayed.push(`--volume-set ${volumeSet}`);
    }
  }

  // Running services hold env with their URLs, so a restart cannot change whether the stack is shared.
  const shares = involved.map((name) => entry(name).share);
  const share = shares.find((recorded) => recorded !== undefined);
  const other = shares.find((recorded) => recorded !== undefined && !sameShare(recorded, share!));
  if (share !== undefined && other !== undefined) {
    throw new Error(
      `the services were started with --share ${share.target} and --share ${other.target}, so there is no one share to replay. ` +
        'Run "portler down" and then "portler up" to start over.',
    );
  }
  if (share !== undefined && shares.some((recorded) => recorded === undefined)) {
    const sharedNames = involved.filter((name) => entry(name).share !== undefined);
    const localNames = involved.filter((name) => entry(name).share === undefined);
    throw new Error(
      `${list(sharedNames)} ${verb(sharedNames, 'was', 'were')} started with --share ${share.target} and ${list(localNames)} without it, ` +
        'so there is no one share to replay. Run "portler down" and then "portler up" to start over.',
    );
  }
  if (share !== undefined && prod) {
    throw new Error(
      `the stack runs with --share ${share.target}, which does not apply with --prod. Run "portler down" and then "portler up --prod" to start it unshared.`,
    );
  }
  if (share !== undefined) replayed.push(`--share ${share.target}`);

  return { prod, mode, images, setup, volumeSet, replayed, droppedPins, ...(share !== undefined ? { share } : {}) };
}

type ManagedMount = { name: string; destination: string };

function managedMounts(volumes: readonly string[] | undefined): ManagedMount[] {
  return (volumes ?? []).flatMap((volume) => {
    const mount = managedVolumeMount(volume);
    return mount === undefined ? [] : [mount];
  });
}

/** One `@` mount list per run mode the container may have run in (every mode without runMode); not
 * merged, since the `docker:` override can mount other volumes at the same path. */
export function legacyMountCandidates(service: ServiceConfig | undefined, info: PidServiceInfo): ManagedMount[][] {
  if (service === undefined) return [];
  const local = managedMounts(service.docker?.volumes);
  const docker = managedMounts((service.dockerModeOverride ?? service.docker)?.volumes);
  let lists: ManagedMount[][];
  if (info.runMode === 'local') lists = [local];
  else if (info.runMode === 'docker') lists = [docker];
  else if (info.runMode !== undefined) lists = [];
  else if (service.docker === undefined) lists = [docker];
  else lists = service.dockerModeOverride === undefined ? [local] : [local, docker];
  const seen = new Set<string>();
  return lists.filter((list) => {
    const key = JSON.stringify(list);
    if (list.length === 0 || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** null when the set cannot be told (an inspection failed, or the modes disagree); undefined when
 * no mode finds a managed volume. */
export function combineMountedSets(found: readonly MountedVolumeSet[]): string | null | undefined {
  if (found.some((result) => result.status === 'unknown')) return null;
  const sets = new Set(found.flatMap((result) => (result.status === 'set' ? [result.set] : [])));
  if (sets.size === 0) return undefined;
  return sets.size === 1 ? [...sets][0]! : null;
}

/** The parsed restart command line. */
export interface RestartRequest {
  mode: RunMode;
  /** The service names given (none: everything recorded). */
  requested: string[];
  /** Whether the run mode was typed (`restart docker …`) rather than defaulted. */
  modeExplicit: boolean;
  prod: boolean | undefined;
  setup: boolean | undefined;
  images: Record<string, string> | undefined;
}

// Before the lock. Under --prod a service prod.services leaves out is the deployment's, as for
// `up --prod`, so naming one is refused; prepareRestart narrows the same way for a replayed --prod.
function restartTarget(loadedConfig: PortlerConfig, request: RestartRequest): PortlerConfig {
  // Only `up` routes k8s mode to commandUpK8s: restart would run the k8s overlay as local
  // processes and apply nothing to the cluster.
  if (request.mode === 'k8s') {
    throw new UsageError(`restart does not support Kubernetes mode. ${KUBERNETES_RESTART_HINT}`);
  }
  const explicitConfig = productionServices(loadedConfig, request.prod, request.requested);
  selectServiceNames(explicitConfig, request.requested);
  return explicitConfig;
}

// So a restart does not take containers recorded without a set for the base volumes.
async function legacyVolumeSets(
  loadedConfig: PortlerConfig,
  running: Readonly<Record<string, PidServiceInfo>>,
): Promise<Record<string, string | null>> {
  const mountedVolumeSets: Record<string, string | null> = {};
  if (loadedConfig.volumeSet !== undefined) return mountedVolumeSets;
  await Promise.all(
    Object.entries(running).map(async ([serviceName, info]) => {
      if (info.volumeSet !== undefined || info.dockerContainer === undefined) return;
      const candidates = legacyMountCandidates(loadedConfig.services[serviceName], info);
      if (candidates.length === 0) return;
      // Volumes are labelled with the volume root, or the project's name for a named
      // production stack. Production volumes made without `name:` carry the volume root, so it always counts.
      const owners = [
        info.prod === true ? withReleaseVolumeRoot(loadedConfig).volumeRoot : loadedConfig.volumeRoot,
        ...(info.prod === true && loadedConfig.name ? [loadedConfig.name] : []),
      ];
      const found = await Promise.all(
        candidates.map((expected) => mountedVolumeSet(info.dockerContainer!, loadedConfig.projectDir, serviceName, expected, owners)),
      );
      const set = combineMountedSets(found);
      if (set !== undefined) mountedVolumeSets[serviceName] = set;
    }),
  );
  return mountedVolumeSets;
}

// Everything decided before the stop, from pids.json read under the lock and what an earlier restart stopped and did not
// start again. `planFor` and `startingFor` plan again after the stop.
async function prepareRestart(
  loadedConfig: PortlerConfig,
  request: RestartRequest,
  before: PidsFile | null,
  runningNow: ReadonlySet<string>,
) {
  const { mode, requested } = request;
  const explicitConfig = restartTarget(loadedConfig, request);
  const running = { ...(await stoppedServices(loadedConfig.projectDir, before, loadedConfig)), ...before?.services };
  const mountedVolumeSets = await legacyVolumeSets(loadedConfig, running);
  const scope = (config: PortlerConfig) => {
    const requestedRootNames = selectServiceNames(config, requested);
    // Without names every service pids.json lists stops and counts, also ones gone from the
    // config. The proxy's entry is Portler's own and carries no mode.
    const stopping = requested.length > 0 ? requestedRootNames : Object.keys(before?.services ?? {}).filter((name) => name !== PROXY_SERVICE_NAME);
    const involved = [...new Set([...expandAndOrderServices(config, requestedRootNames), ...stopping])].filter(
      (name) => Object.hasOwn(running, name),
    );
    return { requestedRootNames, stopping, involved };
  };
  // liveNow is read before the stop and again after it, since a dependency can exit on its
  // own in between. The records stay the ones read before, which hold the stopped launches.
  const startingFor = (config: PortlerConfig, liveNow: ReadonlySet<string>) => {
    const { requestedRootNames, stopping, involved } = scope(config);
    const stoppingSet = new Set(stopping);
    const starting = expandAndOrderServices(config, requestedRootNames).filter(
      (serviceName) => !liveNow.has(serviceName) || stoppingSet.has(serviceName),
    );
    return { requestedRootNames, stopping, involved, starting };
  };
  const planFor = (config: PortlerConfig, prod: boolean | undefined, liveNow: ReadonlySet<string> = runningNow) => {
    const { requestedRootNames, stopping, involved, starting } = startingFor(config, liveNow);
    const launch = planRestart({
      rawConfig: config,
      running,
      runningNow: liveNow,
      stopping,
      involved,
      starting,
      requestedMode: mode,
      modeExplicit: request.modeExplicit,
      prod,
      setup: request.setup,
      images: request.images,
      volumeSetGiven: loadedConfig.volumeSet !== undefined,
      mountedVolumeSets,
    });
    return { requestedRootNames, starting, launch };
  };
  // A replayed --prod narrows to prod.services like a typed one, decided on the narrowed stack (a dev
  // copy of a left-out service has no say). The proxy is skipped only here; its routes are still checked.
  let rawConfig = explicitConfig;
  const listed = loadedConfig.prod?.services;
  if (
    !request.prod &&
    listed !== undefined &&
    requested.every((name) => !Object.hasOwn(loadedConfig.services, name) || listed.includes(name))
  ) {
    const { involved } = scope(productionServices({ ...loadedConfig, proxy: undefined }, true, requested));
    if (involved.length > 0 && involved.every((name) => running[name]?.prod === true)) {
      rawConfig = productionServices(loadedConfig, true, requested);
    }
  }
  let planProd = request.prod;
  let { requestedRootNames, starting, launch } = planFor(rawConfig, planProd);
  // The look above skips a name prod.services drops, or a stack whose narrowed records are gone, which
  // can still replay --prod: plan on the narrowed stack, so a dropped name is refused before the stop.
  if (launch.prod && request.prod !== true && rawConfig === explicitConfig) {
    rawConfig = productionServices(loadedConfig, true, requested);
    const replayedProd = launch.replayed.includes('--prod');
    planProd = true;
    ({ requestedRootNames, starting, launch } = planFor(rawConfig, planProd));
    if (replayedProd) launch.replayed.unshift('--prod');
  }

  // startPhase's checks, run before the stop on the config it will run: a failure after the stop would
  // leave the services down (run mode, commands, container names, --image targets, required env).
  const finalConfig = rawConfig;
  // `resolveRuntimes: false` for up's restart hint, which must not download anything.
  const preflight = async (plan: RestartLaunch, names: string[], liveNow: ReadonlySet<string>, resolveRuntimes = true): Promise<void> => {
    const { config: runConfig } = launchConfig(withVolumeSet(finalConfig, plan), plan.mode, { prod: plan.prod, images: plan.images });
    checkLaunch(runConfig, plan.mode, names);
    // up's hint path has probed the engine already; a second probe there could not be cancelled.
    if (resolveRuntimes && plan.mode !== 'k8s' && names.some((name) => runConfig.services[name]?.docker)) await assertEngineReachable();
    await assertVolumesFree(runConfig, names);
    await assertVolumesOwned(runConfig, names);
    if (Object.keys(plan.images).length > 0) validateImageOverrideTargets(plan.images, names, liveNow);
    const baseEnv = await loadBaseEnv(runConfig, { allowMissing: plan.prod });
    await readNeighbours(runConfig);
    const projectSetup = plan.setup !== false;
    assertEnvRequirements(runConfig, names, baseEnv, { projectSetup });
    // Every reference resolves too, as startPhase does after the stop, and the composed envs meet their requirements:
    // a typo such as ${missing.url} must not take the running service down.
    const assignments = provisionalAssignments(runConfig, (await readState(runConfig.projectDir))?.services ?? {});
    const generatedEnv = buildGeneratedEnv(assignments, runConfig);
    const envs = new Map<string, EnvMap>();
    const hostEnvs = new Map<string, EnvMap>();
    for (const name of names) {
      const service = runConfig.services[name]!;
      const built = buildServiceEnv(runConfig, service, baseEnv, generatedEnv, assignments);
      if (service.docker && plan.mode !== 'k8s') assertContainerEnv(service, built.env, built.explicitKeys, hostOwnEnv(baseEnv, process.env, runConfig.production === true));
      envs.set(name, built.env);
      hostEnvs.set(name, service.docker ? buildServiceEnv(runConfig, service, baseEnv, generatedEnv, assignments, { viewer: 'host' }).env : built.env);
      validateHealthcheckReferences(service, assignments, hostResolveOptions(runConfig, service, baseEnv, generatedEnv, assignments));
      // As the image build resolves them (src/process/docker.ts).
      const buildArgs = service.docker?.build?.args ?? {};
      const buildOptions = {
        config: runConfig, viewer: serviceViewer(runConfig, service), self: service.name,
        exportEnv: exportEnvReader(runConfig, baseEnv, generatedEnv, assignments),
      };
      for (const [key, value] of Object.entries(buildArgs)) {
        try {
          resolveEnvValue(value, assignments, { ...buildOptions, envValue: true });
        } catch (error) {
          throw new Error(`services.${name}.build.args.${key}: ${(error as Error).message}`);
        }
      }
    }
    const projectEnv = projectSetup && runConfig.setup?.length ? buildProjectEnv(runConfig, baseEnv, assignments, generatedEnv) : {};
    assertEnvRequirements(runConfig, names, baseEnv, { projectSetup, projectEnv, envs });
    // Last, as it may download: a runtime entry with no release, or one portler.lock does not name, fails here.
    if (resolveRuntimes) await prepareRuntimes(runConfig, names, plan.setup, hostEnvs, projectEnv);
  };
  // As the next restart needs them if this one fails: the volume set too, which only the old containers show.
  const records = Object.fromEntries(Object.entries(running).map(([name, info]) => {
    const mounted = Object.hasOwn(mountedVolumeSets, name) ? mountedVolumeSets[name] : undefined;
    return [name, info.volumeSet === undefined && typeof mounted === 'string' ? { ...info, volumeSet: mounted } : info];
  }));
  return { rawConfig, planProd, requestedRootNames, starting, launch, planFor, startingFor, preflight, records };
}

// As allocateAssignments builds them from the current config, with the recorded port, else the declared one, else a
// stand-in: the ports startPhase assigns are not known before the stop, and only references are checked here.
function provisionalAssignments(config: PortlerConfig, recorded: Assignments): Assignments {
  return Object.fromEntries(
    servicesToAllocate(config).map((service) => [service.name, makeAssignment(service, recorded[service.name]?.port ?? service.port ?? 1)]),
  );
}

/** True when this restart would plan without refusing, replay nothing the request does not say,
 * and pass its pre-stop checks; `up` offers a restart instead of a refusal only then. */
export async function restartAccepts(
  loadedConfig: PortlerConfig,
  request: RestartRequest,
  before: PidsFile | null,
  runningNow: ReadonlySet<string>,
): Promise<boolean> {
  try {
    const prepared = await prepareRestart(loadedConfig, request, before, runningNow);
    if (prepared.launch.replayed.length > 0 || prepared.launch.droppedPins.length > 0) return false;
    await prepared.preflight(prepared.launch, prepared.starting, runningNow, false);
    return true;
  } catch {
    return false;
  }
}

/** restart's setup and image builds before its stop (setupBeforeStop). Returns what ran, or the exit code of a
 * Ctrl-C (nothing stopped). A failure throws, saying that nothing was stopped. */
async function setupWhileRunning(
  rawConfig: PortlerConfig,
  launch: RestartLaunch,
  starting: readonly string[],
  runningNow: ReadonlySet<string>,
  before: PidsFile | null,
  stopping: readonly string[],
  stoppingNow: readonly string[],
  named: readonly string[],
  file: string | undefined,
): Promise<EarlySetup | number | undefined> {
  const stoppingSet = new Set(stopping);
  const kept = [...runningNow].filter((name) => !stoppingSet.has(name)).flatMap((name) => before?.services[name] ?? []);
  const recorded = new Map(stoppingNow.flatMap((name) => (before?.services[name] ? [[name, before.services[name]!] as const] : [])));
  const cancel = new AbortController();
  const onSignal = (signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP') => () => cancel.abort(signal);
  const handlers = { SIGINT: onSignal('SIGINT'), SIGTERM: onSignal('SIGTERM'), SIGHUP: onSignal('SIGHUP') } as const;
  for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler);
  try {
    const early = await setupBeforeStop(withVolumeSet(rawConfig, launch), launch.mode, starting, runningNow, recorded, kept, {
      prod: launch.prod,
      ...(launch.setup !== undefined ? { setup: launch.setup } : {}),
      images: launch.images,
      ...(launch.share !== undefined ? { replayShare: launch.share } : {}),
      signal: cancel.signal,
      ...(before !== null ? { recorded: before.services } : {}),
    });
    // A signal a step did not see (a Docker query, a file write) still stops the restart here.
    cancel.signal.throwIfAborted();
    if ('done' in early) return early.done;
    if (early.skipped !== undefined) process.stdout.write(`[portler] ${early.skipped}\n`);
    return undefined;
  } catch (error) {
    // What runs now: a step can have made an old copy exit.
    const live = new Set(await liveServiceNames(rawConfig.projectDir, await readPids(rawConfig.projectDir)).catch(() => [...runningNow]));
    const still = stoppingNow.filter((name) => live.has(name));
    const running = still.length > 0 ? ` ${list(still)} ${still.length === 1 ? 'is' : 'are'} still running.` : '';
    if (cancel.signal.aborted) {
      const signal = String(cancel.signal.reason);
      process.stderr.write(`[portler] restart stopped by ${signal} before it stopped anything.${running}\n`);
      return signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 129;
    }
    const message = error instanceof Error ? error.message : String(error);
    // Only for a step command that ran and failed, of an owner whose old copy ran next to it.
    const failed = /^setup (project|service:([^:]+)): command ".*" failed \(exit code \d+\)$/s.exec(message);
    const besideOldCopy = failed !== null && (failed[2] === undefined ? still.length > 0 : still.includes(failed[2]));
    // With what this restart used, recorded pins too: up starts them the same way.
    const names = named.map((name) => ` ${shellQuote(name)}`).join('');
    const fileFlag = file !== undefined ? ` --file ${shellQuote(file)}` : '';
    const flags = [
      fileFlag,
      launch.prod ? ' --prod' : '',
      launch.setup === true ? ' --setup' : launch.setup === false ? ' --no-setup' : '',
      ...Object.entries(launch.images).map(([service, image]) => ` --image ${shellQuote(`${service}=${image}`)}`),
      launch.volumeSet ? ` --volume-set ${shellQuote(launch.volumeSet)}` : '',
    ].join('');
    const up = `portler up${launch.mode === 'docker' ? ' docker' : ''} -d${flags}${names}`;
    const hint = besideOldCopy
      ? ` If the step fails only because the old copy still runs (a file in use, ETXTBSY, a database it holds), run "portler down${fileFlag}${names}", then "${up}".`
      : '';
    throw new Error(beforeAdvice(message, (problem) => `${problem.replace(/\.?$/, '.')} Restart stopped nothing.${running}${hint}`));
  } finally {
    for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler);
  }
}

/** Stops the requested services (all by default) and starts them again detached, without releasing
 * their ports in between. Stopped dependencies start too; running ones are left alone. */
export async function commandRestart(args: ParsedArgs): Promise<number> {
  const { mode, requested } = parseRunMode(args.positionals);
  const loadedConfig = await loadConfig(process.cwd(), args.file, { volumeSet: args.volumeSet });
  assertImageTargets(loadedConfig, args.images);
  const request: RestartRequest = {
    mode,
    requested,
    modeExplicit: args.positionals.length > requested.length,
    prod: args.prod,
    setup: args.setup,
    images: args.images,
  };
  restartTarget(loadedConfig, request);

  // One lock for stop and start: in between, another `up` could start the services and this
  // restart start them again. restart always detaches, so the lock ends with startup.
  return withLifecycleLock(loadedConfig.projectDir, async () => {
    const before = await readPids(loadedConfig.projectDir);
    // Running as startPhase will see it (liveServiceNames): a dependency whose container runs
    // on after its `docker run` shell is gone is running and left alone, not started again.
    const runningNow = new Set(await liveServiceNames(loadedConfig.projectDir, before));
    const prepared = await prepareRestart(loadedConfig, request, before, runningNow);
    const { rawConfig, planProd, planFor, startingFor, preflight, records } = prepared;
    let { requestedRootNames, starting, launch } = prepared;
    if (launch.replayed.length > 0) {
      process.stdout.write(`[portler] restart keeps the recorded launch: ${launch.replayed.join(', ')}\n`);
    }
    for (const name of launch.droppedPins) {
      process.stdout.write(`[portler] ${name}: the recorded image pin does not apply in this run mode and is dropped\n`);
    }
    await preflight(launch, starting, runningNow);

    // Setup and image builds run while the old copies still run: a step that fails then stops nothing. With nothing to
    // stop there is nothing to keep running, and the start runs them as up does.
    const { stopping } = startingFor(rawConfig, runningNow);
    const stoppingNow = stopping.filter((name) => runningNow.has(name));
    let earlySetup = stoppingNow.length === 0 ? undefined : await setupWhileRunning(rawConfig, launch, starting, runningNow, before, stopping, stoppingNow, requested.length > 0 ? requestedRootNames : [], args.file);
    if (typeof earlySetup === 'number') return earlySetup;

    // With no names, stop everything in pids.json, as `down` does, so services removed
    // from the config do not linger.
    const stoppingNames = requested.length > 0 ? requestedRootNames : Object.keys(records);
    await rememberStopped(rawConfig.projectDir, Object.fromEntries(stoppingNames.flatMap((name) => (Object.hasOwn(records, name) ? [[name, records[name]!]] : []))));
    const result = await stopServices(rawConfig.projectDir, requested.length > 0 ? requestedRootNames : undefined);
    if (result.stopped.length > 0) {
      process.stdout.write(`[portler] stopped: ${result.stopped.join(', ')}\n`);
    }

    // A service not confirmed stopped still runs and holds its port (its identity was not
    // proven, or teardown failed): refuse rather than start a second copy, as `down` does.
    if (result.unverified.length > 0 || result.failures.length > 0) {
      const stuck = [...result.unverified, ...result.failures];
      // A pid that is gone shows nothing in `ps -p`; what is left is its group.
      const leaderless = result.unverified.filter((name) => {
        const pid = before?.services[name]?.pid;
        return pid !== undefined && !isPidAlive(pid);
      });
      const group = `"ps -eo pid,pgid,command | awk '$2 == <pid>'"`;
      const check =
        leaderless.length === stuck.length
          ? `list each group with ${group} (its first process is gone)`
          : `check each pid with "ps -o pid,ppid,lstart,command -p <pid>"${leaderless.length > 0 ? ` (for ${list(leaderless)}, whose first process is gone, list the group with ${group})` : ''}`;
      throw new Error(
        `restart could not stop: ${stuck.join('; ')} — those services are (or may still be) running, so restart will ` +
          `not start a second copy on top of them. Stop them yourself: ${check} and, once you have confirmed it is your service, stop it ` +
          '("kill -TERM -<pid>" signals its whole process group), then re-run restart.',
      );
    }

    // A stopped service the config no longer has does not start again: free its port, as down does, so a new
    // service can take it.
    const allocatableNow = new Set(servicesToAllocate(rawConfig).map((service) => service.name));
    const gone = result.stopped.filter((name) => !allocatableNow.has(name));
    if (gone.length > 0) await releasePorts(rawConfig.projectDir, gone);

    // The lock keeps out Portler commands, not a dependency exiting on its own, which startPhase would
    // start unchecked with this launch instead of its recorded one. So re-plan from what runs now;
    // startPhase refuses what the plan does not cover (StartSetChangedError), and this plans again.
    const stoppedText = result.stopped.length > 0 ? list(result.stopped) : 'the requested services';
    const stoppedVerb = result.stopped.length === 1 ? 'is' : 'are';
    for (let attempt = 1; ; attempt += 1) {
      const liveNow = new Set(await liveServiceNames(rawConfig.projectDir, await readPids(rawConfig.projectDir)));
      const startingNow = startingFor(rawConfig, liveNow).starting;
      const planned = new Set(starting);
      const exited = startingNow.filter((name) => !planned.has(name));
      if (exited.length > 0 || startingNow.length !== starting.length) {
        const what =
          exited.length > 0
            ? `${list(exited)} exited on ${verb(exited, 'its', 'their')} own while restart was stopping ${stoppedText}`
            : `the services to start changed while restart was stopping ${stoppedText}`;
        // What ran before the stop saw the old copies and the old plan.
        if (earlySetup !== undefined && typeof earlySetup !== 'number') {
          await forgetEarlySetup(rawConfig.projectDir, earlySetup, 'the plan changed after the stop');
          earlySetup = undefined;
        }
        let next: ReturnType<typeof planFor>;
        try {
          next = planFor(rawConfig, planProd, liveNow);
          await preflight(next.launch, next.starting, liveNow);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(refusedAfterStop(what, reason, `${stoppedText} ${stoppedVerb}`));
        }
        if (exited.length > 0) process.stdout.write(`[portler] ${what}; starting ${verb(exited, 'it', 'them')} again too\n`);
        const added = next.launch.replayed.filter((item) => !launch.replayed.includes(item));
        if (added.length > 0) process.stdout.write(`[portler] restart keeps the recorded launch: ${added.join(', ')}\n`);
        for (const name of next.launch.droppedPins.filter((pinned) => !launch.droppedPins.includes(pinned))) {
          process.stdout.write(`[portler] ${name}: the recorded image pin does not apply in this run mode and is dropped\n`);
        }
        ({ starting, launch } = next);
      }
      try {
        await startPhase(withVolumeSet(rawConfig, launch), launch.mode, requestedRootNames, {
          detach: true,
          skipRunning: true,
          prod: launch.prod,
          ...(launch.setup !== undefined ? { setup: launch.setup } : {}),
          images: launch.images,
          ...(launch.share !== undefined ? { replayShare: launch.share } : {}),
          expectStart: starting,
          stoppedBefore: result.stopped,
          portsBefore: Object.fromEntries(Object.entries(records).flatMap(([name, { port }]) => (port !== undefined ? [[name, port]] : []))),
          ...(args.file !== undefined ? { file: args.file } : {}),
          ...(earlySetup !== undefined ? { earlySetup } : {}),
        });
        // Without names it stopped everything: what the config or prod.services left out is not coming back.
        if (requested.length === 0) await forgetStopped(rawConfig.projectDir);
        return 0;
      } catch (error) {
        if (!(error instanceof StartSetChangedError)) {
          // A start that failed before it checked the early work (no free port, a volume in use): its receipts may not hold.
          if (earlySetup !== undefined) await forgetEarlySetup(rawConfig.projectDir, earlySetup).catch(() => {});
          // The error names what restart stopped; what this start began, the rollback stops.
          // A DOMException (an abort) has a read-only message.
          if (result.stopped.length > 0 && error instanceof Error && !(error instanceof DOMException)) {
            error.message = failedAfterStop(error.message, stoppedText);
          }
          throw error;
        }
        if (attempt >= 3) {
          if (earlySetup !== undefined) await forgetEarlySetup(rawConfig.projectDir, earlySetup).catch(() => {});
          throw new Error(
            `services kept exiting while restart was starting them (${error.message}); nothing was started, so ${stoppedText} ` +
              `${stoppedVerb} stopped. Run "portler restart" again.`,
          );
        }
      }
    }
  }, { purpose: RESTART_PURPOSE });
}
