import { K8S_FORWARD_COMMAND } from '../../k8s/index.ts';
import { readPids, serviceLiveness } from '../../process/index.ts';
import type { ServiceLiveness } from '../../process/index.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { isTcpReady } from '../../readiness/index.ts';
import { checkableAddresses } from '../../share/ready.ts';
import { sharesPort } from '../../share/settings.ts';
import type { PidServiceInfo, PortlerConfig } from '../../types/index.ts';
import type { ParsedArgs } from '../args.ts';
import { loadConfigOrRecord } from '../recorded-project.ts';
import { portLabel, printJson, printTable } from '../table.ts';
import { selectServiceTargets } from '../services.ts';

export async function commandPs(args: ParsedArgs): Promise<number> {
  const { config, projectDir } = await loadConfigOrRecord(args.file, 'ps', args.positionals.length === 0);
  // Only filter when names were requested: pids.json may hold entries for
  // services that were since renamed or removed from portler.yml.
  const selected = config && args.positionals.length > 0 ? new Set(selectServiceTargets(config, args.positionals)) : null;
  const pids = await readPids(projectDir);
  const entries = Object.entries(pids?.services ?? {}).filter(([serviceName]) => !selected || selected.has(serviceName));

  if (entries.length === 0) {
    if (args.json) printJson({ services: [] });
    else process.stdout.write('[portler] no services are running. Start some with "portler up -d".\n');
    return 0;
  }

  const liveness = await Promise.all(entries.map(([, info]) => serviceLiveness(projectDir, info)));
  const shared = await Promise.all(entries.map(([serviceName, info], index) => sharedLabel(config, serviceName, info, liveness[index]!)));
  if (args.json) {
    printJson({
      services: entries.map(([serviceName, info], index) => {
        const entry = liveness[index]!;
        const mode = modeOf(info);
        return {
          name: serviceName,
          mode,
          prod: info.prod === true,
          pid: info.pid,
          status: entry.status,
          via: entry.status === 'running' ? entry.via : null,
          port: info.port ?? null,
          // kubectl port-forward carries TCP only; otherwise the transport comes from portler.yml as it is now.
          transport: info.port === undefined ? null : mode === 'k8s' ? 'tcp' : transportFromConfig(config, serviceName),
          url: info.url ?? null,
          shared: shared[index] === '-' ? null : shared[index],
          container: info.dockerContainer ?? null,
          image: info.image ?? null,
        };
      }),
    });
    warn(entries, liveness);
    return 0;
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
      String(info.pid),
      statusLabel(liveness[index]!),
      info.port !== undefined ? portLabel(info.port, transport) : '-',
      info.url ?? '-',
      ...(hasShare ? [shared[index]!] : []),
      ...(hasDocker ? [info.dockerContainer ?? '-'] : []),
      ...(hasImage ? [info.image ?? '-'] : []),
    ];
  });

  printTable(headers, rows);
  warn(entries, liveness);
  return 0;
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

// Asks the shared address itself, since the forwarder can be missing while the service runs (e.g. a bind it could not make).
async function sharedLabel(config: PortlerConfig | null, serviceName: string, info: PidServiceInfo, liveness: ServiceLiveness): Promise<string> {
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
function transportFromConfig(config: PortlerConfig | null | undefined, serviceName: string): string | null {
  const service = config && Object.hasOwn(config.services, serviceName) ? config.services[serviceName] : undefined;
  return service ? service.transport ?? 'tcp' : null;
}

function modeOf(info: PidServiceInfo): 'local' | 'docker' | 'k8s' {
  if (info.runMode === 'k8s' || info.command.startsWith(`${K8S_FORWARD_COMMAND} `)) return 'k8s';
  return info.dockerContainer ? 'docker' : 'local';
}

function modeLabel(info: PidServiceInfo): string {
  return `${modeOf(info)}${info.prod ? ' (prod)' : ''}`;
}

// A Docker service whose shell is gone but whose container runs on is still serving.
function statusLabel(liveness: ServiceLiveness): string {
  if (liveness.status === 'running') return liveness.via === 'pid' ? 'running' : `running (${liveness.via})`;
  if (liveness.status === 'unknown') return 'unknown';
  return 'dead (stale)';
}
