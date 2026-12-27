import { existsSync } from 'node:fs';
import path from 'node:path';
import { applyProduction, productionServices } from '../../config/production.ts';
import { applyImageOverrides, configForRunMode, loadBaseEnv, loadConfig, proxyServiceConfig, type RunMode } from '../../config/index.ts';
import { applyShare, liveShare } from '../../share/settings.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { buildEffectiveEnv, buildGeneratedEnv, buildPrintableEnv, envRequirementProblems, maskSecrets } from '../../env/index.ts';
import { deployedK8sServices, k8sManifestDir, k8sServiceNames, launchCluster, NAMESPACE_MANIFEST_FILE } from '../../k8s/index.ts';
import { formatDotEnv } from '../../parse/dotenv.ts';
import { allocateAssignments, inPortRange, servicesToAllocate } from '../../ports/index.ts';
import { serviceTransport } from '../../ports/transport.ts';
import { liveServiceNames, readPids, serviceLiveness } from '../../process/index.ts';
import { readState, writeRuntimeEnv, writeState } from '../../state/index.ts';
import { withLifecycleLock } from '../../state/lock.ts';
import type { Assignments, EnvMap, PidServiceInfo, PortlerConfig, ServiceAssignment, ServiceConfig } from '../../types/index.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { printJson } from '../table.ts';
import { expandAndOrderServices, parseRunMode, recordedRunMode, selectServiceNames, servicesWithPorts, unknownService, validateDockerMode } from '../services.ts';
import { k8sForwardConfig, validateK8sForwards, validateK8sMode } from './up-k8s.ts';
import { projectLock, resolveRuntime } from '../../runtime/index.ts';
import { beforeAdvice } from '../../update/hint.ts';
import { printable } from '../../util/terminal.ts';

// The port from state.json, container fields from `config`: state.json keeps the last allocating
// mode's container and image, which the cache check misses when both modes share a container name.
function asAllocatedFor(config: PortlerConfig, name: string, assignment: ServiceAssignment): ServiceAssignment {
  const service = config.services[name];
  if (!service) return assignment;
  if (service.docker) return { ...assignment, containerName: service.docker.containerName, image: service.docker.image };
  const copy = { ...assignment };
  delete copy.containerName;
  delete copy.image;
  return copy;
}

/** Side effect: allocates and writes state.json when it is missing, incomplete, or has stale
 * Docker/transport data. A running shared stack keeps its shared URLs; with `share: false` (and under --prod,
 * which refuses --share) the assignments are a local view, returned with `view: true` and never written. */
export async function ensureAssignments(
  unsharedConfig: PortlerConfig,
  options: { share?: boolean } = {},
): Promise<{ assignments: Assignments; generatedEnv: EnvMap; view: boolean }> {
  const pids = await readPids(unsharedConfig.projectDir);
  const running = new Set(await liveServiceNames(unsharedConfig.projectDir, pids));
  const live = liveShare([...running].flatMap((name) => pids?.services[name] ?? []));
  const share = options.share === false || unsharedConfig.production ? undefined : live;
  const view = live !== undefined && share === undefined;
  const config = applyShare(unsharedConfig, share);
  const state = await readState(config.projectDir);
  const configuredWithPorts = servicesWithPorts(config, Object.keys(config.services));
  if (config.proxy) configuredWithPorts.push(PROXY_SERVICE_NAME);

  const hasAll = configuredWithPorts.every((serviceName) => state?.services?.[serviceName]);
  const hasFreshDockerMetadata = Object.values(config.services).every((service) => {
    if (!service.docker || service.port === undefined) return true;
    return state?.services?.[service.name]?.containerName === service.docker.containerName;
  });
  // A cached TCP port says nothing about UDP after a transport edit, so reallocate;
  // live services keep their ports (below).
  const hasFreshTransportMetadata = Object.values(config.services).every((service) =>
    service.port === undefined || (state?.services[service.name]?.transport ?? 'tcp') === serviceTransport(service),
  );
  const hasFreshUrlHosts = [...Object.values(config.services), ...(config.proxy ? [proxyServiceConfig(config, config.proxy)] : [])].every(
    (service) =>
      (service.port === undefined && service.name !== PROXY_SERVICE_NAME) ||
      (state?.services[service.name]?.urlHost === service.urlHost && state.services[service.name]?.localUrlHost === service.localUrlHost),
  );
  // A running service keeps the address it was started with until its restart.
  const hasFreshAddresses = servicesToAllocate(config).every((service) => {
    const saved = state?.services[service.name];
    return running.has(service.name) || (saved?.desiredPort === service.port && saved?.protocol === service.protocol && saved?.host === service.host);
  });
  // As allocateAssignments: a stopped service leaves a port outside a since narrowed port_range.
  const hasPortsInRange = servicesToAllocate(config).every((service) => {
    const port = state?.services[service.name]?.port;
    return port === undefined || running.has(service.name) || inPortRange(config, port) || (service.preferDeclaredPort && port === service.port);
  });
  if (state && hasAll && hasFreshDockerMetadata && hasFreshTransportMetadata && hasFreshUrlHosts && hasFreshAddresses && hasPortsInRange) {
    // state.json can also hold removed services or ones prod.services leaves out: `env --prod` must
    // not show them, nor `setup --prod` resolve a `${db.url}` that `up --prod` rejects.
    const configured = new Set(configuredWithPorts);
    const cached = Object.entries(state.services).filter(([name]) => configured.has(name));
    const assignments: Assignments = Object.assign(
      Object.create(null) as Assignments,
      Object.fromEntries(cached.map(([name, assignment]) => [name, asAllocatedFor(config, name, assignment)])),
    );
    return { assignments, generatedEnv: buildGeneratedEnv(assignments, config), view: false };
  }

  // Never re-reserve currently-running services: allocateAssignments would
  // re-probe their busy ports and move them away from where they listen.
  const reserveServices = configuredWithPorts.filter((serviceName) => !running.has(serviceName));

  const assignments = await allocateAssignments(config, state, reserveServices, running, { recorded: pids?.services });
  if (!view) await writeState(config.projectDir, assignments);
  return { assignments, generatedEnv: buildGeneratedEnv(assignments, config), view };
}

// Keeps `PORTLER_<SERVICE>_IMAGE` and `${service.image}` naming the running image when state.json
// is rebuilt. Only containers running in `mode`; a stopped entry's pin only for `lastLaunch`.
export async function runningImagePins(
  loadedConfig: PortlerConfig,
  modeConfig: PortlerConfig,
  mode: RunMode,
  recordedServices: Readonly<Record<string, PidServiceInfo>>,
  lastLaunch?: string,
): Promise<Record<string, string>> {
  const localConfig = configForRunMode(loadedConfig, 'local');
  const pins: Record<string, string> = {};
  for (const [name, info] of Object.entries(recordedServices)) {
    if (info.image === undefined || modeConfig.services[name]?.docker === undefined) continue;
    if (!loadedConfig.services[name] || recordedRunMode(localConfig, name, info) !== mode) continue;
    if (name !== lastLaunch && (await serviceLiveness(loadedConfig.projectDir, name, info)).status === 'dead') continue;
    pins[name] = info.image;
  }
  return pins;
}

export function upCommand(mode: RunMode, prod: boolean): string {
  return `portler up${mode === 'local' ? '' : ` ${mode}`}${prod ? ' --prod' : ''}`;
}

// Asks the cluster `up k8s` deployed to, not the current context: `up k8s` records only port-forwards,
// so a port-less service has no entry. Only after a render; undefined when kubectl could not be asked.
export async function deployedInCluster(config: PortlerConfig, serviceName: string): Promise<boolean | undefined> {
  if (!existsSync(path.join(k8sManifestDir(config.projectDir), NAMESPACE_MANIFEST_FILE))) return false;
  try {
    k8sServiceNames(Object.keys(config.services));
  } catch {
    return false;
  }
  try {
    const launch = await launchCluster(config.projectDir);
    if (launch.source === 'gone') return undefined;
    const target = launch.source === 'recorded' ? { ...config, k8sNamespace: launch.namespace } : config;
    const deployed = await deployedK8sServices(launch.cluster, target);
    return deployed === undefined ? undefined : deployed.includes(serviceName);
  } catch {
    return undefined;
  }
}

function maskConfigSecrets(env: EnvMap, secrets: ReadonlyMap<string, boolean>): EnvMap {
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key, secrets.get(key) && value !== '' ? '***' : value]));
}

export async function commandEnv(args: ParsedArgs): Promise<number> {
  const { mode: requestedMode, requested } = parseRunMode(args.positionals);
  const modeExplicit = requested.length < args.positionals.length;
  if (requested.length > 1) throw new UsageError('env accepts at most one service name');
  const loadedConfig = await loadConfig(process.cwd(), args.file, { allowNoServices: true });

  const serviceName = requested[0];
  if (serviceName && !loadedConfig.services[serviceName]) throw unknownService(serviceName, Object.keys(loadedConfig.services));

  const shown = await withLifecycleLock(loadedConfig.projectDir, async () => {
    // A recorded service, live or stale, is shown in the run mode and --prod it was started
    // with. A typed mode token or --prod wins, as for restart, with a notice.
    const recordedServices = (await readPids(loadedConfig.projectDir))?.services ?? {};
    const recorded = serviceName ? recordedServices[serviceName] : undefined;
    let recordedMode = recorded && recordedRunMode(configForRunMode(loadedConfig, 'local'), serviceName!, recorded);
    let recordedProd = recorded?.prod === true;
    // Only an entry that still runs settles it. With none, or one that has stopped, the
    // cluster may run the service: a Kubernetes service without a port is never recorded.
    const recordRuns = recorded !== undefined && (await serviceLiveness(loadedConfig.projectDir, serviceName!, recorded)).status !== 'dead';
    if (serviceName && !recordRuns && !modeExplicit) {
      const inCluster = await deployedInCluster(loadedConfig, serviceName);
      if (inCluster) {
        recordedMode = 'k8s';
        recordedProd = false;
      }
      if (inCluster === undefined) {
        const shown = recordedMode ? `the environment of its last "${upCommand(recordedMode, recordedProd)}" launch` : 'the local environment';
        process.stderr.write(
          `[portler] could not ask the cluster whether ${serviceName} runs there; showing ${shown} ("portler env k8s ${serviceName}" shows its Kubernetes one)\n`,
        );
      }
    }
    const mode: RunMode = modeExplicit ? requestedMode : recordedMode ?? 'local';
    const prod = args.prod === true || recordedProd;
    if (mode === 'k8s' && prod) {
      if (modeExplicit) throw new UsageError('--prod does not apply to k8s mode');
      throw new Error(`--prod does not apply to k8s mode, and ${serviceName} was started with "portler up k8s"`);
    }
    if (recordedMode) {
      const started = upCommand(recordedMode, recordedProd);
      if (mode !== recordedMode || prod !== recordedProd) {
        process.stderr.write(`[portler] ${serviceName} was started with "${started}"; this shows what "${upCommand(mode, prod)}" would give it instead\n`);
      } else if (mode !== 'local' || prod) {
        process.stderr.write(`[portler] ${serviceName} was started with "${started}"; this shows the environment it got\n`);
      }
    }

    const modeConfig = configForRunMode(productionServices(loadedConfig, prod, requested), mode);
    // A stopped entry still shown as the last launch keeps its pin with it.
    const lastLaunch = recorded !== undefined && !recordRuns ? serviceName : undefined;
    const pins = await runningImagePins(loadedConfig, modeConfig, mode, recordedServices, lastLaunch);
    const config = applyProduction(applyImageOverrides(modeConfig, pins), prod);
    const service: ServiceConfig | null = serviceName ? config.services[serviceName] ?? null : null;
    if (serviceName && !service) throw unknownService(serviceName, Object.keys(config.services));
    // A typed mode token must describe a possible launch: refuse what `up docker` or `up k8s`
    // would, for the service and its dependencies, or every service when none is named.
    if (modeExplicit && mode !== 'local') {
      const launched = expandAndOrderServices(config, selectServiceNames(config, service ? [service.name] : []));
      if (mode === 'docker') validateDockerMode(config, launched);
      else {
        validateK8sMode(config, launched);
        validateK8sForwards(config, launched);
      }
    }

    // `config` carries the running containers' pins, so the assignments name their images.
    // A k8s launch forwards only TCP to this machine, as `up k8s` allocates it.
    const { assignments, generatedEnv, view } = await ensureAssignments(mode === 'k8s' ? k8sForwardConfig(config) : config);
    // Also from cached state, so a deleted runtime.env comes back.
    if (!view) await writeRuntimeEnv(config.projectDir, generatedEnv);

    // A missing required value is reported, not fatal: this view is how one finds out.
    const baseEnv = await loadBaseEnv(config, { allowMissing: true, quiet: !prod });
    for (const problem of envRequirementProblems(config, service ? [service.name] : [], baseEnv, { project: !service })) {
      process.stderr.write(`[portler] ${problem}\n`);
    }
    const secrets = new Map<string, boolean>();
    const notShown = (key: string, message: string): void => {
      process.stderr.write(`[portler] ${key} is not shown: ${message}\n`);
    };
    // On this machine the service (or a task, without one) runs with the `runtime:` entries, whose variables replace
    // the env's; in Docker or Kubernetes mode the image sets them.
    const runtime = mode !== 'local' ? undefined : service ? (service.docker ? undefined : service.runtime) : config.runtime;
    const owner = service ? `service "${service.name}"` : 'top-level runtime';
    if (!prod) {
      // The development view prints config values, so it hides only what the config marks secret
      // (also through an export) and secret-looking values from the shell or a use_env file.
      const printable = buildPrintableEnv(config, service, generatedEnv, assignments, baseEnv, secrets, notShown);
      const marked = new Map([...secrets].filter(([, secret]) => secret));
      return { env: args.reveal ? printable : maskConfigSecrets(printable, marked), runtime, owner, config, baseEnv };
    }
    // The deployment view: what `up --prod` hands the service, with the deployment's values
    // (process env, then the use_env file, then config) and only the keys it forwards.
    const effective = buildEffectiveEnv(config, service, baseEnv, generatedEnv, assignments, secrets, notShown);
    return { env: maskSecrets(effective, args.reveal, secrets), runtime, owner, config, baseEnv };
  });
  // Outside the lock, as for `run`: a tool download does not block `up` or `down`.
  printEnv(await withRuntimeValues(shown.env, shown.runtime, shown.owner, shown.config, shown.baseEnv), args.json);
  return 0;
}

/** `env` with the variables the runtime sets (GOROOT, JAVA_HOME, ...), as `run` and `up` apply them; PATH is left out,
 * as the view leaves out the shell's. A default (GOTOOLCHAIN) only when neither the view, the shell nor a use_env file sets it. */
async function withRuntimeValues(env: EnvMap, entries: readonly string[] | undefined, owner: string, config: PortlerConfig, baseEnv: EnvMap): Promise<EnvMap> {
  if (!entries?.length) return env;
  let runtime;
  try {
    runtime = await resolveRuntime(entries, await projectLock(config));
  } catch (error) {
    // The view still helps when the tools cannot be installed (offline, an entry the lock lacks); `run` says so too.
    const warning = beforeAdvice(`${owner}: ${(error as Error).message}`, (problem) => `${problem}; the variables its runtime sets are not shown`);
    process.stderr.write(`[portler] warning: ${printable(warning)}\n`);
    return env;
  }
  const defaults = Object.fromEntries(Object.entries(runtime.defaults ?? {}).filter(([key]) => env[key] === undefined && baseEnv[key] === undefined && process.env[key] === undefined));
  return { ...env, ...defaults, ...runtime.env };
}

function printEnv(env: EnvMap, json: boolean): void {
  if (json) printJson(env);
  else process.stdout.write(formatDotEnv(env, { shell: true }));
}
