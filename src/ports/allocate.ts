import { readFileSync } from 'node:fs';
import path from 'node:path';
import { proxyServiceConfig } from '../config/index.ts';
import { PROXY_SERVICE_NAME } from '../constants.ts';
import { fnv1a } from '../util/hash.ts';
import { isPort } from '../util/guards.ts';
import { CorruptStateFileError } from '../util/json-file.ts';
import { withRegistryLock } from './lock.ts';
import { hostProblem, LOOKUP_FAILED, portBlocker } from './probe.ts';
import { serviceTransport } from './transport.ts';
import { pruneRegistry, readRegistry, reservationOwner, writeRegistry } from './registry.ts';
import type { Assignments, PidServiceInfo, PortlerConfig, PortTransport, RegistryFile, ServiceAssignment, ServiceConfig, StateFile } from '../types/index.ts';

function formatHostForUrl(host: string): string {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

function serviceUrl(service: ServiceConfig, port: number): string {
  return `${service.protocol}://${formatHostForUrl(service.urlHost)}:${port}`;
}

export function makeAssignment(service: ServiceConfig, port: number): ServiceAssignment {
  const transport = serviceTransport(service);
  return {
    name: service.name,
    port,
    desiredPort: service.port,
    host: service.host,
    urlHost: service.urlHost,
    ...(service.localUrlHost !== undefined ? { localUrlHost: service.localUrlHost } : {}),
    protocol: service.protocol,
    url: serviceUrl(service, port),
    ...(transport === 'tcp' ? {} : { transport }),
    containerName: service.docker?.containerName,
    image: service.docker?.image,
  };
}

/** A running service still listens as it was started, whatever portler.yml says by now. */
export function runningAssignment(service: ServiceConfig, port: number, saved: ServiceAssignment | undefined): ServiceAssignment {
  if (saved?.port !== port) return makeAssignment(service, port);
  const { host, protocol, transport, desiredPort } = saved;
  // The URL host follows portler.yml (and `--share`) unless the bind address it goes with was edited.
  const urlHosts = host === service.host ? {}
    : service.localUrlHost === undefined ? { urlHost: saved.localUrlHost ?? saved.urlHost } : { localUrlHost: saved.localUrlHost ?? saved.urlHost };
  return { ...makeAssignment({ ...service, ...urlHosts, host, protocol, transport }, port), desiredPort };
}

export function servicesToAllocate(config: PortlerConfig): ServiceConfig[] {
  const services = Object.values(config.services).filter((service) => service.port !== undefined);
  if (config.proxy) services.push(proxyServiceConfig(config, config.proxy));
  return services;
}

// A shared port also needs the shared addresses free: the service's forwarder listens there. Undefined when free,
// else the error code of the bind that failed, and the host it failed on.
async function blockerFor(config: PortlerConfig, service: ServiceConfig, port: number): Promise<{ code: string; host: string } | undefined> {
  // Browsers, curl and Node try `localhost` on ::1 first: a listener there would take the traffic of a service that
  // binds only IPv4, so its `localhost` URL needs ::1 free too.
  const transport = serviceTransport(service);
  const own = await portBlocker(port, service.host, transport);
  if (own !== undefined) return { code: own, host: service.host };
  const localhostUrl = (service.localUrlHost ?? service.urlHost) === 'localhost' && (service.host === '127.0.0.1' || service.host === '0.0.0.0');
  if (localhostUrl) {
    const local = await portBlocker(port, 'localhost', transport);
    if (local !== undefined) return { code: local, host: 'localhost' };
  }
  if (!config.share || service.localUrlHost === undefined) return undefined;
  for (const address of config.share.addresses) {
    const shared = await portBlocker(port, address, 'tcp');
    if (shared !== undefined) return { code: shared, host: address };
  }
  return undefined;
}

async function isFreeFor(config: PortlerConfig, service: ServiceConfig, port: number): Promise<boolean> {
  return (await blockerFor(config, service, port)) === undefined;
}

/** An earlier port outside a since narrowed port_range is not reused; a declared port is the user's own choice. */
export function inPortRange(config: PortlerConfig, port: number): boolean {
  return port >= config.portRange.start && port <= config.portRange.end;
}

async function choosePort(
  config: PortlerConfig,
  service: ServiceConfig,
  state: StateFile | null,
  reservedPorts: Set<number>,
  ownRegisteredPort?: number,
  /** Ports the project's stopping services hold now, which are free once they stop (predictAssignments). */
  heldByStopping?: ReadonlySet<number>,
): Promise<number> {
  const { start, end } = config.portRange;
  const inRange = (port: number) => inPortRange(config, port);
  const free = async (port: number): Promise<boolean> => heldByStopping?.has(port) === true || isFreeFor(config, service, port);
  // reservedPorts includes ports handed out earlier in this loop. Nothing is bound
  // yet, so without it two services restarting together could get the same port.
  if (
    ownRegisteredPort !== undefined &&
    isPort(ownRegisteredPort) &&
    inRange(ownRegisteredPort) &&
    !reservedPorts.has(ownRegisteredPort) &&
    (await free(ownRegisteredPort))
  ) {
    return ownRegisteredPort;
  }

  const candidates: number[] = [];
  const previous = state?.services?.[service.name]?.port;

  // A preferred declared port beats the previous one, so a drifted service returns home once it frees up.
  if (service.preferDeclaredPort && service.port !== undefined) candidates.push(service.port);
  if (previous !== undefined && inRange(previous)) candidates.push(previous);

  for (const candidate of candidates) {
    if (!isPort(candidate)) continue;
    if (reservedPorts.has(candidate)) continue;
    if (await free(candidate)) return candidate;
  }

  const size = end - start + 1;
  // A stable per-service offset, so projects spread out instead of contending for the start of the range.
  const offset = fnv1a(`${config.projectDir}:${service.name}`) % size;

  let reserved = 0;
  // Per error code and host: how many ports failed with it, and the first of them.
  const failures = new Map<string, { code: string; host: string; count: number; port: number }>();
  for (let attempt = 0; attempt < size; attempt += 1) {
    const port = start + ((offset + attempt) % size);
    if (reservedPorts.has(port)) {
      reserved += 1;
      continue;
    }
    const blocker = heldByStopping?.has(port) === true ? undefined : await blockerFor(config, service, port);
    if (blocker === undefined) return port;
    const key = `${blocker.code} ${blocker.host}`;
    const seen = failures.get(key);
    if (seen) seen.count += 1;
    else failures.set(key, { ...blocker, count: 1, port });
  }

  throw new Error(noFreePortMessage(config, service, size, reserved, failures));
}

function failureReason(code: string, count: number, port: number, host: string): string {
  const example = count === 1 ? `port ${port}` : `for example ${port}`;
  if (code === 'EADDRINUSE') return `${count} in use by another program on ${host} (${example})`;
  if (code === 'EACCES') return `${count} not allowed for this user on ${host} (${example}, EACCES)`;
  return `${count} could not be opened on ${host} (${example}, ${code})`;
}

/** Why no port in the range was free, so the user does not look for a program that holds one when there is none. */
function noFreePortMessage(
  config: PortlerConfig,
  service: ServiceConfig,
  size: number,
  reserved: number,
  failures: ReadonlyMap<string, { code: string; host: string; count: number; port: number }>,
): string {
  const { start, end } = config.portRange;
  const range = `port_range ${start}-${end}`;
  // Below ip_unprivileged_port_start (1024 unless lowered) Linux lets only root open a port, so every probe there fails.
  const unprivileged = process.platform === 'linux' && process.getuid?.() !== 0 ? unprivilegedPortStart() : 0;
  if (end < unprivileged && reserved === 0) {
    return `${range} lies below ${unprivileged}, where on Linux only root may open a port, so no port in it could be used for ${service.name}; use a range from ${unprivileged} up`;
  }
  // A service that prefers a declared port outside the range takes it when it is free.
  const needing = servicesToAllocate(config)
    .filter((each) => !(each.preferDeclaredPort && each.port !== undefined && !inPortRange(config, each.port)))
    .map((each) => each.name);
  if (needing.length > size) {
    return `${range} has ${size} ${size === 1 ? 'port' : 'ports'}, but ${needing.length} services need one (${needing.join(', ')}); make the range larger`;
  }
  const why = [
    ...(reserved > 0 ? [`${reserved} reserved by Portler (other services of this project, or other projects)`] : []),
    ...[...failures.values()].map(({ code, host, count, port }) => failureReason(code, count, port, host)),
  ];
  return `no free ports available in range ${start}-${end} for ${service.name}: ${why.join(', ')}. Free some, or make ${range} larger`;
}

/** Assigns every declared port; only `reserveServices` get registry entries and are re-probed, so never list
 * `runningServiceNames` there (they keep their port unprobed). `options.recorded` (pids.json) is the last port fallback. */
export async function allocateAssignments(
  config: PortlerConfig,
  state: StateFile | null,
  reserveServices: string[],
  runningServiceNames: ReadonlySet<string>,
  options: { signal?: AbortSignal; recorded?: Readonly<Record<string, Pick<PidServiceInfo, 'port'>>> } = {},
): Promise<Assignments> {
  await assertUsableHosts(config, reserveServices, runningServiceNames, state, options);
  return withRegistryLock(() => assign(config, state, reserveServices, runningServiceNames, options, undefined), { signal: options.signal });
}

/** What allocateAssignments would give once the services `heldBySelf` names have stopped, whose ports their running
 * copies hold now; also stopping services the config no longer has free theirs. Reserves nothing. Another program can
 * still take a port in between. */
export async function predictAssignments(
  config: PortlerConfig,
  state: StateFile | null,
  reserveServices: string[],
  runningServiceNames: ReadonlySet<string>,
  heldBySelf: ReadonlyMap<string, number>,
  options: { signal?: AbortSignal; recorded?: Readonly<Record<string, Pick<PidServiceInfo, 'port'>>> } = {},
): Promise<Assignments> {
  await assertUsableHosts(config, reserveServices, runningServiceNames, state, options);
  return withRegistryLock(() => assign(config, state, reserveServices, runningServiceNames, options, heldBySelf), { signal: options.signal });
}

async function assign(
  config: PortlerConfig,
  state: StateFile | null,
  reserveServices: string[],
  runningServiceNames: ReadonlySet<string>,
  options: { recorded?: Readonly<Record<string, Pick<PidServiceInfo, 'port'>>> },
  /** Set for a prediction, which writes nothing. */
  heldBySelf: ReadonlyMap<string, number> | undefined,
): Promise<Assignments> {
  {
    const registry = await readRegistry();
    await pruneRegistry(registry);

    const reserveSet = new Set(reserveServices);

    const ownPorts = new Map<string, number>();
    for (const entry of Object.values(registry.ports)) {
      if (entry.project === config.projectDir) ownPorts.set(entry.service, entry.port);
    }

    // So choosePort can reclaim them; callers guarantee these services are not running.
    for (const [portText, entry] of Object.entries(registry.ports)) {
      // A prediction also frees what the stopping services reserved: once stopped, pruneRegistry drops it.
      if (entry.project === config.projectDir && (reserveSet.has(entry.service) || heldBySelf?.has(entry.service) === true)) {
        delete registry.ports[portText];
      }
    }

    const reservedPorts = new Set<number>();
    for (const portText of Object.keys(registry.ports)) {
      const port = Number.parseInt(portText, 10);
      if (Number.isInteger(port)) reservedPorts.add(port);
    }

    const assignments: Assignments = {};
    const allocatable = servicesToAllocate(config);
    const heldPorts = heldBySelf === undefined ? undefined : new Set(heldBySelf.values());

    // Unselected running services get an assignment too: others may reference
    // ${other.port}, and state.json must stay complete.
    for (const service of allocatable) {
      if (reserveSet.has(service.name) || !runningServiceNames.has(service.name)) continue;

      const statePort = state?.services?.[service.name]?.port;
      const recordedPort = options.recorded?.[service.name]?.port;
      const port =
        ownPorts.get(service.name) ??
        (statePort !== undefined && isPort(statePort) ? statePort : undefined) ??
        (recordedPort !== undefined && isPort(recordedPort) ? recordedPort : undefined);
      if (port === undefined) continue;

      assignments[service.name] = runningAssignment(service, port, state?.services[service.name]);
      reservedPorts.add(port);
    }

    // A stopped service's recorded port may have been taken meanwhile, so it is probed.
    for (const service of allocatable) {
      if (assignments[service.name]) continue;
      const port = await choosePort(config, service, state, reservedPorts, ownPorts.get(service.name), heldPorts);
      assignments[service.name] = makeAssignment(service, port);
      reservedPorts.add(port);
    }

    if (heldBySelf !== undefined) return assignments;
    for (const serviceName of reserveSet) {
      const assignment = assignments[serviceName];
      if (!assignment) continue;

      registry.ports[String(assignment.port)] = {
        project: config.projectDir,
        service: serviceName,
        port: assignment.port,
        desiredPort: assignment.desiredPort,
        host: assignment.host,
        ...(assignment.transport === undefined ? {} : { transport: assignment.transport }),
        assignedAt: new Date().toISOString(),
        reservedBy: reservationOwner(),
      };
    }

    await writeRegistry(registry);
    return assignments;
  }
}

/** Prunes every project's stale entries; returns how many. With `force`, a corrupt registry is reset instead of throwing. */
export async function pruneGlobalRegistry(force = false): Promise<number> {
  return withRegistryLock(async () => {
    let registry: RegistryFile;
    try {
      registry = await readRegistry();
    } catch (error) {
      if (!force || !(error instanceof CorruptStateFileError)) throw error;

      // Reset under the same lock, so nothing can write between the failed read and the reset.
      process.stderr.write(
        '[portler] warning: reset the corrupt global port registry because --global --force was specified. ' +
          'Any in-flight, not-yet-bound reservation was discarded; active listening ports will still be detected by probing.\n',
      );
      registry = { version: 1, ports: {} };
    }

    const before = Object.keys(registry.ports).length;
    await pruneRegistry(registry);
    await writeRegistry(registry);
    return before - Object.keys(registry.ports).length;
  });
}

/** `serviceNames` undefined: all of the project's reservations, except those of the `keep` services. */
export async function releasePorts(projectDir: string, serviceNames?: string[], keep: ReadonlySet<string> = new Set()): Promise<void> {
  await withRegistryLock(async () => {
    const registry = await readRegistry();
    const serviceSet = serviceNames ? new Set(serviceNames) : null;

    for (const [portText, entry] of Object.entries(registry.ports)) {
      if (entry.project !== projectDir) continue;
      if (serviceSet && !serviceSet.has(entry.service)) continue;
      if (keep.has(entry.service)) continue;
      delete registry.ports[portText];
    }

    await writeRegistry(registry);
  });
}

// The portler.yml key a service's bind address comes from.
function hostKey(config: PortlerConfig, service: ServiceConfig): string {
  if (service.name === PROXY_SERVICE_NAME && config.proxy?.host !== undefined) return 'proxy.host';
  return service.host === config.host ? 'host' : `services.${service.name}.host`;
}

// Checked once, before the registry lock: with a host this machine lacks every probe fails, and a scan of the whole
// range would hold the lock other projects wait for. A running service that keeps a known port is not probed.
async function assertUsableHosts(
  config: PortlerConfig,
  reserveServices: readonly string[],
  running: ReadonlySet<string>,
  state: StateFile | null,
  options: { signal?: AbortSignal; recorded?: Readonly<Record<string, Pick<PidServiceInfo, 'port'>>> },
): Promise<void> {
  // Read without the lock: it only decides which hosts to check, by the ports the allocation below keeps unprobed.
  const registry = await readRegistry().catch(() => null);
  const registered = new Set(Object.values(registry?.ports ?? {}).filter((entry) => entry.project === config.projectDir).map((entry) => entry.service));
  const keepsPort = (name: string): boolean => {
    const statePort = state?.services?.[name]?.port;
    const recordedPort = options.recorded?.[name]?.port;
    return registered.has(name) || (statePort !== undefined && isPort(statePort)) || (recordedPort !== undefined && isPort(recordedPort));
  };
  const checks = new Map<string, { transport: PortTransport; keys: Set<string>; share: boolean }>();
  const add = (host: string, transport: PortTransport, key: string, share = false): void => {
    const check = checks.get(host);
    if (!check) checks.set(host, { transport, keys: new Set([key]), share });
    else {
      check.keys.add(key);
      check.share ||= share;
      if (check.transport !== transport) check.transport = 'tcp+udp';
    }
  };
  for (const service of servicesToAllocate(config)) {
    if (running.has(service.name) && !reserveServices.includes(service.name) && keepsPort(service.name)) continue;
    add(service.host, serviceTransport(service), hostKey(config, service));
    if (config.share && service.localUrlHost !== undefined) {
      for (const address of config.share.addresses) add(address, 'tcp', `--share ${config.share.target}`, true);
    }
  }
  for (const [host, { transport, keys, share }] of checks) {
    options.signal?.throwIfAborted();
    const problem = await hostProblem(host, transport);
    if (problem === undefined) continue;
    const configKeys = [...keys].filter((key) => !key.startsWith('--'));
    const fromConfig = configKeys.length > 0;
    const flags = [...keys].filter((key) => key.startsWith('--'));
    const named = [...(fromConfig ? [`${configKeys.join(', ')} in ${path.basename(config.filePath)}`] : []), ...flags];
    const where = `host "${host}" (${named.join(', ')})`;
    if (problem === LOOKUP_FAILED) throw new Error(`could not look up ${where}: ${problem}. Try again, or use an address such as 127.0.0.1`);
    // A recorded share replays an address the machine may have lost since (a VPN that went down).
    const fix = share && !fromConfig
      ? 'Run "portler down", then start again with --share once that address is back, or without --share'
      : 'Use an address this machine has, such as 127.0.0.1 or 0.0.0.0';
    throw new Error(`${where} is not an address on this machine: ${problem}. ${fix}`);
  }
}

function unprivilegedPortStart(): number {
  try {
    const value = Number.parseInt(readFileSync('/proc/sys/net/ipv4/ip_unprivileged_port_start', 'utf8'), 10);
    return Number.isInteger(value) ? value : 1024;
  } catch {
    return 1024;
  }
}
