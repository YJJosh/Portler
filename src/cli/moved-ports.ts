// A service that starts on another port than before, and the running services that were started with its old one.
import { buildGeneratedEnv, buildServiceEnv } from '../env/index.ts';
import { makeAssignment, servicesToAllocate } from '../ports/index.ts';
import { portBlocker } from '../ports/probe.ts';
import { serviceTransport } from '../ports/transport.ts';
import { shellQuote } from '../process/docker.ts';
import type { RunMode } from '../config/index.ts';
import type { Assignments, EnvMap, PidServiceInfo, PortlerConfig, ServiceConfig } from '../types/index.ts';

/** Tells which ports of other services one uses, by service, from the env it gets: a container that reaches the other
 * one by its container name uses none. */
export function portUseReader(config: PortlerConfig, assignments: Assignments, baseEnv: EnvMap): (service: ServiceConfig) => Record<string, number> {
  const allocated = servicesToAllocate(config);
  // Two builds of the env with made-up ports: a number that differs between them is the port of the service that has it
  // in the first. One build for all services, as one per service is slow in a project with many.
  const firstPort = 20_000;
  const [first, second] = [0, allocated.length].map((shift) => {
    const using = Object.fromEntries(allocated.map((service, index) => [service.name, makeAssignment(service, firstPort + shift + index)]));
    return { using, generated: buildGeneratedEnv(using, config) };
  }) as [{ using: Assignments; generated: EnvMap }, { using: Assignments; generated: EnvMap }];
  return (service) => {
    const [one, other] = [first, second].map(({ using, generated }) => buildServiceEnv(config, service, baseEnv, generated, using).env) as [EnvMap, EnvMap];
    const words = new Set((service.docker ? service.docker.command : service.command)?.match(/\w+/g));
    // A generated variable only where the command names it: every service gets those of all others, used or not.
    const keys = [...Object.keys({ ...config.env, ...service.env }), ...Object.keys(first.generated).filter((key) => words.has(key))];
    const used = new Set(keys.flatMap((key) => {
      const numbers = other[key]?.match(/\d+/g);
      return (one[key]?.match(/\d+/g) ?? []).flatMap((number, index) => (number === numbers?.[index] ? [] : [allocated[Number(number) - firstPort]?.name]));
    }));
    // Such a process may read the generated variable in its own code.
    if (service.docker === undefined) for (const dependency of service.dependsOn) used.add(dependency.service);
    return Object.fromEntries(allocated.flatMap(({ name }) =>
      name !== service.name && used.has(name) && assignments[name] !== undefined ? [[name, assignments[name].port]] : []));
  };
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
  mode: RunMode,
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
  const names = new Set([...starting, ...Object.keys(running)]);
  // One restart replays one launch, so services that were started differently get a line each. One that runs in another
  // mode than this start, or that this config does not have, is only named: its restart may be refused.
  const groups = new Map<string, Record<string, PidServiceInfo>>();
  for (const [name, info] of Object.entries(running)) {
    const restarts = Object.hasOwn(config.services, name) && info.runMode === mode && (info.prod === true) === (config.production === true);
    const key = restarts ? JSON.stringify([info.setup, info.volumeSet]) : '';
    groups.set(key, { ...groups.get(key), [name]: info });
  }
  for (const [key, group] of groups) {
    const { holders, moved } = holdersOfOldPorts(group, names, assignments);
    if (holders.length === 0) continue;
    const old = moved.map(({ name, from, to }) => `${name} (${from}, now ${to})`).join(' and ');
    const command = ['portler', 'restart', ...holders.map(shellQuote), ...(file !== undefined ? ['--file', shellQuote(file)] : [])].join(' ');
    const [verb, them] = holders.length === 1 ? ['uses', 'it'] : ['use', 'them'];
    process.stderr.write(`[portler] warning: ${holders.join(', ')} still ${verb} the old port of ${old}: ${key === '' ? `start ${them} again` : `run "${command}"`}\n`);
  }
}
