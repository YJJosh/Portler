// A service that starts on another port than before, and the running services that were started with its old one.
import { buildGeneratedEnv, buildServiceEnv } from '../env/index.ts';
import { makeAssignment, servicesToAllocate } from '../ports/index.ts';
import { portBlocker } from '../ports/probe.ts';
import { serviceTransport } from '../ports/transport.ts';
import { shellQuote } from '../process/docker.ts';
import type { Assignments, EnvMap, PidServiceInfo, PortlerConfig, ServiceConfig } from '../types/index.ts';

/** Tells which ports of other services one uses, by service, from the env it gets: a container that reaches the other
 * one by its container name uses none. */
export function portUseReader(config: PortlerConfig, assignments: Assignments, baseEnv: EnvMap): (service: ServiceConfig) => Record<string, number> {
  const allocated = servicesToAllocate(config);
  // Two builds of the env with made-up ports, another one per service each: a service whose two numbers both show up
  // in their own build only is used. One build for all, as one per service is slow in a project with many.
  const builds = [0, 1].map((run) => {
    const using = Object.fromEntries(allocated.map((service, index) => [service.name, makeAssignment(service, 20_000 + run * allocated.length + index)]));
    return { using, generated: buildGeneratedEnv(using, config) };
  });
  return (service) => {
    const words = new Set(service.command?.match(/\w+/g));
    const numbers = builds.map(({ using, generated }) => {
      const { env } = buildServiceEnv(config, service, baseEnv, generated, using);
      // A generated variable only where the command names it: every service gets those of all others, used or not.
      const keys = [...Object.keys({ ...config.env, ...service.env }), ...Object.keys(generated).filter((key) => words.has(key))];
      return new Set(keys.flatMap((key) => env[key]?.match(/\d+/g) ?? []));
    });
    const uses = ({ name }: ServiceConfig): boolean => {
      const [first, second] = builds.map(({ using }) => String(using[name]!.port)) as [string, string];
      return (numbers[0]!.has(first) && !numbers[1]!.has(first) && numbers[1]!.has(second) && !numbers[0]!.has(second)) ||
        // Such a process may read the generated variable in its own code.
        (service.docker === undefined && service.dependsOn.some((dependency) => dependency.service === name));
    };
    return Object.fromEntries(allocated.flatMap((other) =>
      other.name !== service.name && assignments[other.name] !== undefined && uses(other) ? [[other.name, assignments[other.name]!.port]] : []));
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
  // One the config no longer has cannot be restarted by name.
  const known = Object.fromEntries(Object.entries(running).filter(([name]) => Object.hasOwn(config.services, name)));
  const { holders, moved } = holdersOfOldPorts(known, new Set([...starting, ...Object.keys(running)]), assignments);
  if (holders.length === 0) return;
  const old = moved.map(({ name, from, to }) => `${name} (${from}, now ${to})`).join(' and ');
  // One restart replays one launch: services that were started differently get a command each.
  const launches = new Map<string, string[]>();
  for (const name of holders) {
    const { runMode, prod = false, setup = true, volumeSet } = running[name]!;
    const key = JSON.stringify([runMode, prod, setup, volumeSet]);
    launches.set(key, [...(launches.get(key) ?? []), name]);
  }
  const commands = [...launches.values()].map((names) =>
    `"${['portler', 'restart', ...names.map(shellQuote), ...(file !== undefined ? ['--file', shellQuote(file)] : [])].join(' ')}"`);
  process.stderr.write(`[portler] warning: ${holders.join(', ')} still ${holders.length === 1 ? 'uses' : 'use'} the old port of ${old}: run ${commands.join(' and ')}\n`);
}
