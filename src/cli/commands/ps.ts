import { deployedK8sServices, K8S_FORWARD_COMMAND, launchCluster, launchedServices, readLaunchContext } from '../../k8s/index.ts';
import { readPids, serviceLiveness, stoppedServices } from '../../process/index.ts';
import type { ServiceLiveness } from '../../process/index.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { isTcpReady } from '../../readiness/index.ts';
import { checkableAddresses } from '../../share/ready.ts';
import { sharesPort } from '../../share/settings.ts';
import type { PidServiceInfo, PortlerConfig } from '../../types/index.ts';
import type { ParsedArgs } from '../args.ts';
import { runCommand, type CommandRunner } from '../../util/exec.ts';
import { lifecycleLockHolder, STARTING_PURPOSES } from '../../state/lock.ts';
import { loadConfigOrRecord } from '../recorded-project.ts';
import { portLabel, printJson, printTable } from '../table.ts';
import { selectServiceTargets } from '../services.ts';

export async function commandPs(args: ParsedArgs): Promise<number> {
  const loaded = await loadConfigOrRecord(args.file, 'ps', args.positionals.length === 0);
  const { config, projectDir } = loaded;
  // Only filter when names were requested: pids.json may hold entries for
  // services that were since renamed or removed from portler.yml.
  const selected = config && args.positionals.length > 0 ? new Set(selectServiceTargets(config, args.positionals)) : null;
  const pids = await readPids(projectDir);
  // What a restart that failed or was killed had stopped. Not while a start runs, which may have just stopped them.
  const left = Object.entries(await stoppedServices(projectDir, pids, config)).filter(([serviceName]) => !selected || selected.has(serviceName));
  const starter = left.length === 0 ? null : await lifecycleLockHolder(projectDir).catch(() => null);
  const stopped = starter?.purpose !== undefined && STARTING_PURPOSES.includes(starter.purpose) ? [] : left;
  const recorded = Object.entries(pids?.services ?? {}).filter(([serviceName]) => !selected || selected.has(serviceName));
  const recordedLiveness = await Promise.all(recorded.map(([serviceName, info]) => serviceLiveness(projectDir, serviceName, info)));
  const live = new Set(recorded.filter((_, index) => recordedLiveness[index]!.status !== 'dead').map(([serviceName]) => serviceName));
  const cluster = config ? await clusterRows(config, live) : { rows: [] };
  const clusterOnly = cluster.rows.filter(({ name }) => !selected || selected.has(name));
  const clusterNames = new Set(clusterOnly.map(({ name }) => name));
  // A lookup that failed: the list may miss services, so the exit code says so (as `check` does).
  // Named services that all have a live port-forward do not depend on it.
  // A record from an older Portler does not list its services: any named one without a live entry may run there.
  const inQuestion =
    cluster.unreachable !== undefined &&
    (!selected || clusterOnly.some(({ status }) => status === 'unknown') || (!cluster.listed && [...selected].some((name) => !live.has(name))));
  if (inQuestion) {
    process.stderr.write(
      `[portler] warning: could not reach the cluster this project runs in (${cluster.unreachable}); ` +
        'services without a running port-forward show as unknown\n',
    );
  }
  const exitCode = inQuestion ? 3 : 0;
  // An entry is starting until its run saw it ready, and only while that run still holds the lock.
  const holder = await lifecycleLockHolder(projectDir).catch(() => null);
  const startingNow = (info: PidServiceInfo, entryLiveness: ServiceLiveness): boolean =>
    holder !== null && info.startingBy === holder.pid && entryLiveness.status === 'running';
  // A dead local entry of a service that runs in the cluster shows as its cluster row.
  const kept = [
    ...recorded.map((entry, index) => ({ entry, liveness: recordedLiveness[index]! })),
    ...stopped.map((entry) => ({ entry, liveness: { status: 'dead' } as const })),
  ].filter(({ entry }) => !clusterNames.has(entry[0]));
  const stoppedNames = new Set(stopped.map(([serviceName]) => serviceName));
  const entries = kept.map(({ entry }) => entry);
  const liveness = kept.map(({ liveness: entryLiveness }) => entryLiveness);

  if (entries.length === 0 && clusterOnly.length === 0) {
    if (args.json) printJson({ services: [] });
    else if (holder?.purpose !== undefined && STARTING_PURPOSES.includes(holder.purpose)) {
      process.stdout.write(`[portler] no services are running yet: ${holder.purpose} (pid ${holder.pid}). Run "portler ps" again once it is done.\n`);
    } else if (!loaded.config && loaded.noServices) {
      process.stdout.write(`[portler] no services are running: ${loaded.noServices.fact}. ${loaded.noServices.hint}.\n`);
    } else process.stdout.write('[portler] no services are running. Start some with "portler up -d".\n');
    return exitCode;
  }

  const shared = await Promise.all(entries.map(([serviceName, info], index) => sharedLabel(config, serviceName, info, liveness[index]!)));
  if (args.json) {
    printJson({
      services: [...entries.map(([serviceName, info], index) => {
        const entry = liveness[index]!;
        const mode = modeOf(info);
        return {
          name: serviceName,
          mode,
          prod: info.prod === true,
          pid: stoppedNames.has(serviceName) ? null : info.pid,
          status: entry.status,
          via: entry.status === 'running' ? entry.via : null,
          starting: startingNow(info, entry),
          port: info.port ?? null,
          // kubectl port-forward carries TCP only; otherwise the transport comes from portler.yml as it is now.
          transport: info.port === undefined ? null : mode === 'k8s' ? 'tcp' : transportFromConfig(config, serviceName),
          url: info.url ?? null,
          shared: shared[index] === '-' ? null : shared[index],
          container: info.dockerContainer ?? null,
          image: info.image ?? null,
        };
      }), ...clusterOnly.map(({ name, status }) => ({
        name, mode: 'k8s', prod: false, pid: null, status, via: 'cluster', starting: false,
        port: null, transport: null, url: null, shared: null, container: null, image: null,
      }))],
    });
    warn(entries, liveness);
    return exitCode;
  }
  const hasDocker = entries.some(([, info]) => info.dockerContainer);
  const hasImage = entries.some(([, info]) => info.image);
  const hasShare = entries.some(([, info]) => info.share);
  const headers = [
    'SERVICE', 'MODE', 'PID', 'STATUS', 'PORT', 'URL',
    ...(hasShare ? ['SHARED'] : []), ...(hasDocker ? ['CONTAINER'] : []), ...(hasImage ? ['IMAGE'] : []),
  ];
  const rows = entries.map(([serviceName, info], index) => {
    const mode = modeLabel(info);
    // kubectl port-forward carries TCP only.
    const transport = mode.startsWith('k8s') ? undefined : config?.services[serviceName]?.transport;
    return [
      serviceName,
      mode,
      stoppedNames.has(serviceName) ? '-' : String(info.pid),
      stoppedNames.has(serviceName) ? 'stopped by restart' : startingNow(info, liveness[index]!) ? 'starting' : statusLabel(liveness[index]!),
      info.port !== undefined ? portLabel(info.port, transport) : '-',
      info.url ?? '-',
      ...(hasShare ? [shared[index]!] : []),
      ...(hasDocker ? [info.dockerContainer ?? '-'] : []),
      ...(hasImage ? [info.image ?? '-'] : []),
    ];
  });

  // No pid: a Kubernetes service without a port has no port-forward, only its Deployment.
  for (const { name: serviceName, status } of clusterOnly) {
    rows.push([serviceName, 'k8s', '-', status === 'running' ? 'running (cluster)' : 'unknown (cluster unreachable)', '-', '-', ...(hasShare ? ['-'] : []), ...(hasDocker ? ['-'] : []), ...(hasImage ? ['-'] : [])]);
  }

  printTable(headers, rows);
  warn(entries, liveness);
  return exitCode;
}

function warn(entries: Array<[string, PidServiceInfo]>, liveness: ServiceLiveness[]): void {
  entries.forEach(([serviceName, info], index) => {
    const entry = liveness[index]!;
    if (entry.status === 'running' && entry.via === 'group') {
      process.stderr.write(`[portler] warning: ${serviceName}: ${entry.message}\n`);
    }
    if (entry.status === 'unknown') {
      process.stderr.write(`[portler] warning: could not inspect container "${info.dockerContainer}" of ${serviceName}: ${entry.message}\n`);
    }
  });
}

interface ClusterRow {
  name: string;
  status: 'running' | 'unknown';
}

// Only while `up k8s` has a launch record, so `ps` asks no cluster for a project that never used one.
// When that cluster cannot be asked, the services the record names are listed as unknown, and
// `unreachable` says which cluster and why.
export async function clusterRows(
  config: PortlerConfig,
  live: Set<string>,
  run: CommandRunner = runCommand,
): Promise<{ rows: ClusterRow[]; unreachable?: string; listed?: boolean }> {
  const context = await readLaunchContext(config.projectDir).catch(() => null);
  if (context === null) return { rows: [] };
  let deployed: string[] | undefined;
  let reason = 'kubectl could not list its Deployments';
  try {
    const launch = await launchCluster(config.projectDir, run);
    if (launch.source === 'gone') reason = 'the context is no longer in the kubeconfig';
    else deployed = await deployedK8sServices(launch.cluster, launch.source === 'recorded' ? { ...config, k8sNamespace: launch.namespace } : config, run);
  } catch (error) {
    reason = (error as Error).message;
  }
  if (deployed !== undefined) {
    return { rows: deployed.filter((name) => !live.has(name)).map((name) => ({ name, status: 'running' })) };
  }
  const recorded = await launchedServices(config.projectDir).catch(() => undefined);
  const rows = (recorded ?? []).filter((name) => !live.has(name) && config.services[name]).map((name): ClusterRow => ({ name, status: 'unknown' }));
  return { rows, unreachable: `kubectl context "${context}": ${reason}`, listed: recorded !== undefined };
}

// Asks the shared address itself, since the forwarder can be missing while the service runs (e.g. a bind it could not make).
export async function sharedLabel(config: PortlerConfig | null, serviceName: string, info: PidServiceInfo, liveness: ServiceLiveness): Promise<string> {
  if (!info.share || info.port === undefined || liveness.status === 'dead') return '-';
  // Without a config the entry's own share record has to do.
  const service = config?.services[serviceName];
  const isProxy = config ? config.proxy !== undefined && serviceName === PROXY_SERVICE_NAME : serviceName === PROXY_SERVICE_NAME;
  if (config && !isProxy && (!service || !sharesPort(service))) return '-';
  const addresses = await checkableAddresses(info.share.addresses);
  if (addresses.length === 0) return 'unknown';
  const answers = await Promise.all(addresses.map((address) => isTcpReady(address, info.port!, SHARE_PROBE_MS)));
  return answers.every(Boolean) ? 'yes' : 'not reachable';
}

const SHARE_PROBE_MS = 1_000;

// Entries without a runMode are k8s if their command is the port-forward supervisor.
export function transportFromConfig(config: PortlerConfig | null | undefined, serviceName: string): string | null {
  const service = config && Object.hasOwn(config.services, serviceName) ? config.services[serviceName] : undefined;
  return service ? service.transport ?? 'tcp' : null;
}

export function modeOf(info: PidServiceInfo): 'local' | 'docker' | 'k8s' {
  if (info.runMode === 'k8s' || info.command.startsWith(`${K8S_FORWARD_COMMAND} `)) return 'k8s';
  return info.dockerContainer ? 'docker' : 'local';
}

function modeLabel(info: PidServiceInfo): string {
  return `${modeOf(info)}${info.prod ? ' (prod)' : ''}`;
}

// A Docker service whose shell is gone but whose container runs on is still serving.
export function statusLabel(liveness: ServiceLiveness): string {
  if (liveness.status === 'running') return liveness.via === 'pid' ? 'running' : `running (${liveness.via})`;
  if (liveness.status === 'unknown') return 'unknown';
  return 'dead (stale)';
}
