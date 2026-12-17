import type { RunMode } from '../config/index.ts';
import { PROXY_SERVICE_NAME } from '../constants.ts';
import { K8S_FORWARD_COMMAND } from '../k8s/index.ts';
import { containerWorkdir } from '../runtime/dockerfile.ts';
import { didYouMean } from '../util/suggest.ts';
import { UsageError } from './args.ts';
import type { PidServiceInfo, PortlerConfig } from '../types/index.ts';

/** Strips a leading `docker`/`k8s` mode token. The loader rejects services with those names. */
export function parseRunMode(positionals: string[]): { mode: RunMode; requested: string[] } {
  if (positionals[0] === 'docker') {
    return { mode: 'docker', requested: positionals.slice(1) };
  }

  if (positionals[0] === 'k8s') {
    return { mode: 'k8s', requested: positionals.slice(1) };
  }

  return { mode: 'local', requested: positionals };
}

/** Without runMode: the port-forward means k8s, no container local, a container docker only if
 * `localConfig` (the plain `up` view) has no Docker config for it; undefined if unconfigured. */
export function recordedRunMode(localConfig: PortlerConfig, name: string, info: PidServiceInfo): RunMode | undefined {
  if (info.runMode !== undefined) return info.runMode;
  if (info.command.startsWith(`${K8S_FORWARD_COMMAND} `)) return 'k8s';
  if (info.dockerContainer === undefined) return 'local';
  const service = localConfig.services[name];
  if (service === undefined) return undefined;
  return service.docker === undefined ? 'docker' : 'local';
}

/** Docker mode needs Docker config for every selected service, or a `runtime` to build an image from. */
export function validateDockerMode(config: PortlerConfig, selectedNames: string[]): void {
  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    if (!service.docker) {
      throw new Error(
        service.runtime && !service.command
          ? noCommandForImage(serviceName)
          : `service "${serviceName}" has no Docker config. Add image, build, dockerfile, or docker: {...}, or a runtime: so Portler builds the image`,
      );
    }
  }
  validateGeneratedBuilds(config, selectedNames);
}

export function noCommandForImage(serviceName: string): string {
  return `service "${serviceName}" has a runtime but no command, so there is nothing to run in an image built from it. Add "command: <shell command>" to services.${serviceName}.`;
}

/** One line per selected service whose `end_of_life` date, the last day with fixes, has passed. */
export function endOfLifeWarnings(config: PortlerConfig, selectedNames: readonly string[], today = new Date().toISOString().slice(0, 10)): string[] {
  const warnings: string[] = [];
  for (const serviceName of selectedNames) {
    const endOfLife = config.services[serviceName]?.endOfLife;
    if (!endOfLife || endOfLife.date >= today) continue;
    warnings.push(
      endOfLife.use
        ? `service "${serviceName}": ${endOfLife.use} gets no more fixes since ${endOfLife.date} (end of life). Move to a newer version when you can.`
        : `service "${serviceName}": its end_of_life date ${endOfLife.date} has passed.`,
    );
  }
  return warnings;
}

/** A generated image holds the project folder, so the service's cwd has to be inside it, and it needs a command to run. */
export function validateGeneratedBuilds(config: PortlerConfig, selectedNames: string[]): void {
  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    // Only `prod.command` is set, and this is not a --prod run.
    if (service.docker?.fromRuntime && !service.docker.command) throw new Error(noCommandForImage(serviceName));
    // Volumes or a docker: block, but no image, no build and nothing to run: the image is never built.
    if (service.runtime?.length && service.docker && !service.docker.imageExplicit && !service.docker.build && !service.docker.command) {
      throw new Error(noCommandForImage(serviceName));
    }
    if (service.docker?.build?.generated && containerWorkdir(config, service) === undefined) {
      throw new Error(
        `service "${serviceName}": cwd "${service.cwd}" is outside the project, so Portler cannot build its image from runtime:. ` +
          `Give services.${serviceName} a docker: block with its own build or image.`,
      );
    }
  }
}

/** Before a launch makes volumes or pulls: a container whose config names no image, no build and no runtime would
 * run an image name Portler made up. `fromBlock`: the run mode takes the container config from `docker:`;
 * `imageFlag`: the command takes `--image`. */
export function validateImages(config: PortlerConfig, selectedNames: readonly string[], options: { fromBlock: boolean; imageFlag: boolean }): void {
  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    if (!service.docker || service.docker.imageExplicit || service.docker.build) continue;
    const pin = options.imageFlag ? ` Or pass --image ${serviceName}=<image>.` : '';
    throw new Error(
      options.fromBlock && service.dockerModeOverride !== undefined
        ? `service "${serviceName}": its docker: block names no image. Give it image: or build: (or write "docker: <image>"), ` +
            `or give services.${serviceName} a runtime: so Portler builds the image.${pin}`
        : `service "${serviceName}" runs in a container (it has volumes: or type: docker) but names no image. ` +
            `Add image: or build: to services.${serviceName}, or a runtime: so Portler builds the image.${pin}`,
    );
  }
}

/** Throws if a selected service runs. `alternative` is the command the user most likely
 * wanted (restart for local and Docker stacks), offered before `down`. */
export function ensureNoOverlap(
  runningNames: ReadonlySet<string>,
  selectedNames: string[],
  alternative?: string,
  alternativeNote?: string,
): void {
  const running = selectedNames.filter((serviceName) => runningNames.has(serviceName));

  if (running.length > 0) {
    const down = `"portler down ${running.join(' ')}"`;
    throw new Error(
      alternative
        ? `already running: ${running.join(', ')}. To (re)start services next to what is running, use "${alternative}"${alternativeNote ? ` (${alternativeNote})` : ''}; to start over, use ${down} first.`
        : `already running: ${running.join(', ')}. Use ${down} first.`,
    );
  }
}

/** A service name on the command line that portler.yml does not have: a usage error, as an unknown flag. */
export function unknownService(name: string, known: readonly string[]): UsageError {
  return new UsageError(`unknown service "${name}"${didYouMean(name, known)}. Available services: ${known.join(', ') || '(none)'}.`);
}

/** `--image <service>=<ref>` on the command line: an unknown service is a usage error there too. */
export function assertImageTargets(config: PortlerConfig, images: Readonly<Record<string, string>> | undefined): void {
  const known = Object.keys(config.services);
  for (const name of Object.keys(images ?? {})) {
    if (!Object.hasOwn(config.services, name)) throw new UsageError(`--image: ${unknownService(name, known).message}`);
  }
}

/** All services when none are requested; throws on an unknown name. */
export function selectServiceNames(config: PortlerConfig, requested: string[]): string[] {
  if (requested.length === 0) return Object.keys(config.services);

  const known = Object.keys(config.services);

  for (const serviceName of requested) {
    if (!config.services[serviceName]) {
      throw unknownService(serviceName, known);
    }
  }

  return requested;
}

/** Like selectServiceNames, plus "proxy" when the config has a proxy block (`down proxy`, `ps proxy`). */
export function selectServiceTargets(config: PortlerConfig, requested: string[]): string[] {
  const services = requested.filter((name) => !(name === PROXY_SERVICE_NAME && config.proxy));
  if (services.length > 0) selectServiceNames(config, services);
  return requested;
}

/** The requested services plus their dependencies, dependencies first. Throws on a cycle. */
export function expandAndOrderServices(config: PortlerConfig, requested: string[]): string[] {
  const roots = selectServiceNames(config, requested);
  const order: string[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const visit = (serviceName: string): void => {
    if (visited.has(serviceName)) return;
    if (visiting.has(serviceName)) throw new Error(`dependency cycle includes service "${serviceName}"`);

    const service = config.services[serviceName];
    if (!service) throw new Error(`unknown service "${serviceName}"`);

    visiting.add(serviceName);
    for (const dependency of service.dependsOn) {
      visit(dependency.service);
    }
    visiting.delete(serviceName);
    visited.add(serviceName);
    order.push(serviceName);
  };

  for (const serviceName of roots) visit(serviceName);
  return order;
}

/** Level 0 has no selected dependencies, level N+1 depends only on levels <= N; services in
 * one level can start concurrently. `orderedNames` must be dependencies first. */
export function dependencyLevels(config: PortlerConfig, orderedNames: string[]): string[][] {
  const levelByName = new Map<string, number>();
  const levels: string[][] = [];

  for (const serviceName of orderedNames) {
    const service = config.services[serviceName]!;
    let level = 0;
    for (const dependency of service.dependsOn) {
      const dependencyLevel = levelByName.get(dependency.service);
      if (dependencyLevel !== undefined) level = Math.max(level, dependencyLevel + 1);
    }
    levelByName.set(serviceName, level);
    (levels[level] ??= []).push(serviceName);
  }

  return levels;
}

export function servicesWithPorts(config: PortlerConfig, serviceNames: string[]): string[] {
  return serviceNames.filter((serviceName) => config.services[serviceName]?.port !== undefined);
}

/** Dependencies with the `ready` condition, services with a healthcheck, and roots with a port. */
export function servicesNeedingReadiness(config: PortlerConfig, serviceNames: string[], rootNames: string[]): Set<string> {
  const names = new Set<string>();
  const roots = new Set(rootNames);

  for (const serviceName of serviceNames) {
    const service = config.services[serviceName]!;
    for (const dependency of service.dependsOn) {
      if (dependency.condition === 'ready') names.add(dependency.service);
    }
    if (service.healthcheck || (roots.has(serviceName) && service.port !== undefined)) names.add(serviceName);
  }

  return names;
}

export function reportImageOverrides(modeConfig: PortlerConfig, images: Readonly<Record<string, string>>): void {
  for (const [serviceName, image] of Object.entries(images)) {
    const hadBuild = modeConfig.services[serviceName]?.docker?.build !== undefined;
    process.stdout.write(`[portler] ${serviceName}: using image ${image}${hadBuild ? ' (build skipped)' : ''}\n`);
  }
}

/** Every `--image` target must be a service this command starts; elsewhere it would change nothing. */
export function validateImageOverrideTargets(
  images: Readonly<Record<string, string>>,
  selectedNames: readonly string[],
  runningNames: ReadonlySet<string>,
): void {
  const selected = new Set(selectedNames);
  for (const serviceName of Object.keys(images)) {
    if (selected.has(serviceName)) continue;
    if (runningNames.has(serviceName)) {
      throw new Error(
        `--image: service "${serviceName}" is already running and this command leaves it running, so it would keep its ` +
          `current image. Include it in the restart, or stop it first with "portler down ${serviceName}".`,
      );
    }
    throw new Error(
      `--image: service "${serviceName}" is not started by this command, so the image would never be used. ` +
        'Name it, or a service that depends on it, in the command.',
    );
  }
}
