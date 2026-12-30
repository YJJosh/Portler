// A service that starts on another port than before, and the running services that were started with its old one.
import { buildGeneratedEnv, buildServiceEnv } from '../env/index.ts';
import { makeAssignment, servicesToAllocate } from '../ports/index.ts';
import { portBlocker } from '../ports/probe.ts';
import { serviceTransport } from '../ports/transport.ts';
import { shellQuote } from '../process/docker.ts';
import type { Assignments, EnvMap, PidServiceInfo, PortlerConfig, ServiceConfig } from '../types/index.ts';

/** The ports of other services that `service` uses, by service. Told from the env it gets: a container that reaches the
 * other one by its container name uses none. */
export function portsUsedBy(config: PortlerConfig, service: ServiceConfig, assignments: Assignments, baseEnv: EnvMap): Record<string, number> {
  const others = servicesToAllocate(config).filter(({ name }) => name !== service.name && assignments[name] !== undefined);
  // Without the generated variables: every service gets those of all others, used or not.
  const explicit = Object.keys({ ...config.env, ...service.env });
  const envWith = (moved: readonly ServiceConfig[]): string => {
    const using = { ...assignments, ...Object.fromEntries(moved.map((other) => [other.name, makeAssignment(other, assignments[other.name]!.port === 1 ? 2 : 1)])) };
    const { env } = buildServiceEnv(config, service, baseEnv, buildGeneratedEnv(using, config), using);
    return JSON.stringify(explicit.map((key) => env[key] ?? ''));
  };
  const now = explicit.length > 0 ? envWith([]) : '';
  const inEnv = explicit.length > 0 && envWith(others) !== now ? others.filter((other) => envWith([other]) !== now) : [];
  // Such a process may read the generated variable instead of naming the address in its `env:`.
  const read = service.docker === undefined ? others.filter(({ name }) => service.dependsOn.some((dependency) => dependency.service === name)) : [];
  return Object.fromEntries([...inEnv, ...read].map(({ name }) => [name, assignments[name]!.port]));
}

/** The services of `running` that were started with another port of a service of `names` than `assignments` has, and
 * those services. */
export function holdersOfOldPorts(
  running: Readonly<Record<string, Pick<PidServiceInfo, 'usesPorts'>>>,
  names: ReadonlySet<string>,
  assignments: Assignments,
): { holders: string[]; moved: Array<{ name: string; from: number; to: number }> } {
  const holders: string[] = [];
  const moved = new Map<string, { name: string; from: number; to: number }>();
  for (const [holder, { usesPorts = {} }] of Object.entries(running)) {
    const old = Object.entries(usesPorts).filter(([name, port]) => names.has(name) && assignments[name] !== undefined && assignments[name].port !== port);
    if (old.length === 0) continue;
    holders.push(holder);
    for (const [name, from] of old) moved.set(`${name} ${from}`, { name, from, to: assignments[name]!.port });
  }
  return { holders, moved: [...moved.values()] };
}

/** Says on stderr which services of `portsBefore` (the ones a restart starts again) start on another port, and which
 * running services still use an old one. `file` is the --file given. */
export async function reportMovedPorts(
  config: PortlerConfig,
  running: Readonly<Record<string, PidServiceInfo>>,
  starting: readonly string[],
  assignments: Assignments,
  portsBefore: Readonly<Record<string, number>>,
  file: string | undefined,
): Promise<void> {
  const allocated = new Map(servicesToAllocate(config).map((service) => [service.name, service]));
  for (const name of starting) {
    const from = Object.hasOwn(portsBefore, name) ? portsBefore[name] : undefined;
    const to = assignments[name]?.port;
    if (from === undefined || to === undefined || from === to) continue;
    const service = allocated.get(name)!;
    const taken = (await portBlocker(from, service.host, serviceTransport(service))) === 'EADDRINUSE';
    process.stderr.write(`[portler] warning: ${name} moved from port ${from}${taken ? ', which another program uses now,' : ''} to ${to}\n`);
  }
  const { holders, moved } = holdersOfOldPorts(running, new Set([...starting, ...Object.keys(running)]), assignments);
  if (holders.length === 0) return;
  const old = moved.map(({ name, from, to }) => `${name} (${from}, now ${to})`).join(' and ');
  const command = ['portler', 'restart', ...holders.map(shellQuote), ...(file !== undefined ? ['--file', shellQuote(file)] : [])].join(' ');
  process.stderr.write(`[portler] warning: ${holders.join(', ')} still ${holders.length === 1 ? 'uses' : 'use'} the old port of ${old}: run "${command}"\n`);
}
