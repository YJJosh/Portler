import net from 'node:net';
import { assertServiceCwd, loadBaseEnv, loadConfig, resolveServiceCwd } from '../../config/index.ts';
import { applyProduction, productionServices, withoutGeneration } from '../../config/production.ts';
import { withOwnerRuntime } from '../../runtime/index.ts';
import { envEntryValue, mergeEnvMaps } from '../../config/env-spec.ts';
import {
  assertRequiredEnv,
  blankRequiredKeys,
  buildGeneratedEnv,
  deploymentEnv,
  envDescriptions,
  envRequirementProblems,
  exportEnvReader,
  generatedKeys,
  GENERATED_SERVICE_ENV_SUFFIXES,
  requiredEnvKeys,
  resolveEnvValue,
  serviceEnvPrefix,
  specProductionKeys,
} from '../../env/index.ts';
import { runShell } from '../../process/shell.ts';
import type { Assignments, EnvMap, PortlerConfig, ServiceConfig } from '../../types/index.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { unknownService } from '../services.ts';

// TCP only: the loader rejects `transport` without `port`, so a service that needs a
// free port is TCP.
async function freePort(host: string): Promise<number> {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

export function selectStartService(config: PortlerConfig, requested: string[]): ServiceConfig {
  if (requested.length > 1) throw new UsageError('start accepts exactly one service name');
  const candidates = Object.values(config.services).filter((service) => service.command && !service.docker);
  const name = requested[0];
  const service = name ? config.services[name] : candidates.length === 1 ? candidates[0] : undefined;
  if (name !== undefined && !service) throw unknownService(name, Object.keys(config.services));
  if (!service) throw new UsageError(`start requires a service name. Services it can start: ${candidates.map((entry) => entry.name).join(', ') || '(none)'}.`);
  if (service.docker) throw new Error(`start is for local processes; service "${service.name}" runs in Docker. Use "portler up" instead.`);
  if (!service.command) throw new Error(`service "${service.name}" has no command`);
  return service;
}

/** No registry or runtime state: deployment references use declared endpoints. */
export async function buildStartEnv(
  config: PortlerConfig,
  service: ServiceConfig,
  baseEnv: EnvMap,
  platformEnv: NodeJS.ProcessEnv = process.env,
): Promise<EnvMap> {
  const platformPort = platformEnv.PORT;
  if (platformPort !== undefined && (!/^\d+$/.test(platformPort) || Number(platformPort) < 1 || Number(platformPort) > 65535)) {
    throw new Error(`PORT must be a port between 1 and 65535, got "${platformPort}"`);
  }
  const needsPort = platformPort !== undefined || service.port !== undefined || service.portEnv.length > 0;
  const port = platformPort !== undefined ? Number(platformPort) : service.port ?? (needsPort ? await freePort(service.host) : undefined);
  const assignments: Assignments = {};
  for (const entry of Object.values(config.services)) {
    const assignedPort = entry.name === service.name ? port : entry.port;
    if (assignedPort === undefined) continue;
    const host = entry.urlHost.includes(':') ? `[${entry.urlHost}]` : entry.urlHost;
    assignments[entry.name] = {
      name: entry.name, port: assignedPort, desiredPort: entry.port,
      host: entry.host, urlHost: entry.urlHost, protocol: entry.protocol,
      url: `${entry.protocol}://${host}:${assignedPort}`,
      containerName: entry.docker?.containerName, image: entry.docker?.image,
    };
  }
  // Deployment wins: platform env, then the use_env file, then config. Only config values resolve, and
  // not for a key the file or platform supplies; a file value is used as written, as in `up` and `setup`.
  const configured = mergeEnvMaps(config.env, service.env);
  // A required key is the deployment's to supply; its config value is not used or resolved.
  const required = new Set(config.production ? requiredEnvKeys(config, service) : []);
  const suppliedPlatformEnv = Object.fromEntries(Object.entries(platformEnv).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const supplied = deploymentEnv(baseEnv, suppliedPlatformEnv);
  // Exports see start's precedence also without --prod, and the platformEnv a library caller passes.
  const readExport = exportEnvReader(config, baseEnv, buildGeneratedEnv(assignments, config), assignments, {
    deploymentPrecedence: true,
    platformEnv: suppliedPlatformEnv,
  });
  const resolveOptions = {
    config,
    viewer: 'host' as const,
    self: service.name,
    // start never generates, so another service's generate key an export reads must come from the deployment too.
    exportEnv: (exporter: string, key: string) => {
      const target = config.services[exporter];
      if (target && generatedKeys(config, target).has(key) && !(Object.hasOwn(supplied, key) && supplied[key])) {
        throw new Error(`reads ${key} of service ${exporter} through an export, and portler start never generates a value for generate: true. Supply ${key} through the platform environment or a use_env file.`);
      }
      return readExport(exporter, key);
    },
  };
  const env: EnvMap = {};
  for (const [key, value] of Object.entries(configured)) {
    // Own-property checks: a plain `in` would find Object.prototype's `toString` or `constructor`.
    if ((Object.hasOwn(platformEnv, key) && platformEnv[key] !== undefined) || Object.hasOwn(baseEnv, key) || required.has(key)) continue;
    try {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('invalid env key');
      const entry = envEntryValue(value);
      if (entry === undefined) continue;
      env[key] = resolveEnvValue(entry.value, assignments, { ...resolveOptions, envValue: true });
    } catch (error) {
      const source = Object.hasOwn(service.env, key) ? `services.${service.name}.env` : 'env';
      throw new Error(`${source}.${key}: ${(error as Error).message}`);
    }
  }
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!Object.hasOwn(platformEnv, key) || platformEnv[key] === undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(platformEnv)) {
    if (value !== undefined) env[key] = value;
  }
  // Portler's values go on top of the platform's: they derive from the chosen port, so a
  // stale PORTLER_* value in the shell cannot replace them (including for portless services).
  for (const entry of Object.values(config.services)) {
    if (assignments[entry.name]) continue;
    const prefix = serviceEnvPrefix(entry.name);
    for (const suffix of GENERATED_SERVICE_ENV_SUFFIXES) delete env[`${prefix}${suffix}`];
  }
  Object.assign(env, buildGeneratedEnv(assignments, config), { PORTLER_SERVICE_NAME: service.name });
  if (port !== undefined) {
    for (const key of service.portEnv) env[key] = String(port);
  }
  return env;
}

/** prod.require for `start`. A required port_env name is met only when the platform sets PORT,
 * since start fills port_env with its own port; other keys must come from the deployment. */
export function assertStartRequirements(
  config: PortlerConfig,
  service: ServiceConfig,
  baseEnv: EnvMap,
  platformEnv: NodeJS.ProcessEnv = process.env,
): void {
  const required = requiredEnvKeys(config, service);
  const portKeys = required.filter((key) => service.portEnv.includes(key));
  // A missing PORT must not hide other missing keys.
  const messages: string[] = [];
  if (portKeys.length > 0 && (platformEnv.PORT === undefined || platformEnv.PORT === '')) {
    messages.push(
      `service ${service.name} requires ${portKeys.join(', ')} in production (prod.require), and the platform sets no PORT. ` +
        `start fills its port_env names (${service.portEnv.join(', ')}) with the port it listens on, and only the platform's PORT chooses that port; ` +
        'a use_env file does not.',
    );
  }
  try {
    assertRequiredEnv(
      `service ${service.name}`,
      required.filter((key) => !service.portEnv.includes(key)),
      deploymentEnv(baseEnv, Object.fromEntries(Object.entries(platformEnv).filter((entry): entry is [string, string] => entry[1] !== undefined))),
      blankRequiredKeys(config, service),
      { fromSpec: new Set(specProductionKeys(config, service)), generated: generatedKeys(config, service), descriptions: envDescriptions(config, service) },
    );
  } catch (error) { messages.push((error as Error).message); }
  if (messages.length > 0) throw new Error(messages.join('\n'));
}

/** How long `start` waits for the rest of the process group after the shell exits. */
export const DEFAULT_DRAIN_MS = 10_000;

export async function commandStart(args: ParsedArgs): Promise<number> {
  // A platform's replicas and restarts would each generate their own value, so start never generates.
  const config = withoutGeneration(applyProduction(productionServices(await loadConfig(process.cwd(), args.file), args.prod, args.positionals), args.prod));
  const service = selectStartService(config, args.positionals);
  assertServiceCwd(config, service);
  const baseEnv = await loadBaseEnv(config, { allowMissing: true });
  // start never generates, so without --prod a generate key must come from the deployment too.
  const supplied = deploymentEnv(baseEnv);
  const ungenerated = args.prod ? [] : [...generatedKeys(config, service)].filter((key) => !(Object.hasOwn(supplied, key) && supplied[key]));
  // Reported once, by the message below, also when the key is `required: true` as well.
  const checkEnv = { ...baseEnv, ...Object.fromEntries(ungenerated.map((key) => [key, 'set'])) };
  // Before buildStartEnv picks a port: `require: [PORT]` with `port_env: PORT` must fail when the
  // platform sets no PORT, not pass on a port it does not route to. Deployment-first even without --prod.
  const missing = envRequirementProblems(config, [service.name], checkEnv, { project: false, deployment: false, deploymentPrecedence: true });
  if (args.prod) {
    try { assertStartRequirements(config, service, baseEnv); }
    catch (error) { missing.unshift((error as Error).message); }
  } else if (ungenerated.length > 0) {
    const descriptions = envDescriptions(config, service);
    missing.unshift([
      `service ${service.name} needs ${ungenerated.join(', ')} from the deployment: portler start never generates a value for generate: true. Supply ${ungenerated.length > 1 ? 'them' : 'it'} through the platform environment or a use_env file.`,
      ...ungenerated.flatMap((key) => descriptions.has(key) ? [`  ${key}: ${descriptions.get(key)}`] : []),
    ].join('\n'));
  }
  if (missing.length > 0) throw new Error(missing.join('\n'));
  const env = await buildStartEnv(config, service, baseEnv);
  const resolvedMissing = envRequirementProblems(config, [service.name], baseEnv, {
    project: false, deployment: false, envs: new Map([[service.name, env]]),
  });
  if (resolvedMissing.length > 0) throw new Error(resolvedMissing.join('\n'));
  const runEnv = await withOwnerRuntime(env, service.runtime, `service "${service.name}"`, config);
  return runShell(service.command!, resolveServiceCwd(config, service), runEnv, { drainMs: args.drainMs ?? DEFAULT_DRAIN_MS });
}
