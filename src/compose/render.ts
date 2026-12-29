// Deterministic Docker Compose renderer for `portler compose render`.
import { CONTAINER_LOG_OPTIONS } from '../constants.ts';
import { envEntrySecret, envEntrySource, isEnvSpec, isGenerated, mergeEnvMaps } from '../config/env-spec.ts';
import { PROJECT_NAME_BOUNDARY, volumeFullName, volumeScope } from '../config/naming.ts';
import { managedVolumeName, normalizeVolumeToken } from '../config/volumes.ts';
import { topLevelSetupMatters } from '../config/production.ts';
import { atEnvKey, isSecretEnvKey, PORTLER_INTERNAL_ENV_KEYS, readsNeighbour, requiredEnvKeys, resolveEnvValue, type ResolveOptions } from '../env/index.ts';
import { formatYaml } from '../parse/yaml-format.ts';
import { serviceTransport, transportProtocols } from '../ports/transport.ts';
import { urlCredentials } from '../util/url-credentials.ts';
import { releaseProjectName, type ReleaseManifest } from './release.ts';
import type { Assignments, PortlerConfig, ServiceConfig, UnknownMap } from '../types/index.ts';
import { containerShellCommand } from '../util/container-command.ts';

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Portler polls readiness every 500ms only during startup; Compose runs healthchecks for the container's lifetime.
const MIN_COMPOSE_HEALTHCHECK_INTERVAL_MS = 5_000;
const MAX_COMPOSE_HEALTHCHECK_TIMEOUT_MS = 5_000;
// The driver is named because Docker refuses to start a container when the host's default driver (journald, syslog,
// fluentd) does not know these options. Docker and Podman both know json-file.
const PRODUCTION_KEYS = { restart: 'unless-stopped', logging: { driver: 'json-file', options: CONTAINER_LOG_OPTIONS } };
const COMPOSE_PLACEHOLDER = /\$\{[A-Za-z_][A-Za-z0-9_]*(?:(?::-|-|:\?|\?)[^{}]*)?\}/g;
// deploy.json is untrusted: without ":" no URL credentials fit, without "$" Compose interpolates nothing, and no line breaks or controls.
const RELEASE_LABEL_FIELDS = [
  {
    label: 'portler.release.name',
    field: 'name',
    pattern: /^(?=.{1,128}$)@?[0-9A-Za-z](?:[0-9A-Za-z ._@\/+-]*[0-9A-Za-z])?$/,
    shape: 'up to 128 letters, digits, spaces and "._@/+-", starting with a letter or digit (after an optional "@") and ending with one',
  },
  {
    label: 'portler.release.version',
    field: 'version',
    pattern: /^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/,
    shape: 'up to 128 letters, digits and "._+-", starting with a letter or digit',
  },
  { label: 'portler.release.commit', field: 'source.commit', pattern: /^[0-9A-Fa-f]{7,64}$/, shape: '7 to 64 hex digits' },
] as const;

export interface RenderComposeOptions {
  /** Fallback project name from `deploy.json`, used for managed volumes when `portler.yml` sets no `name:`. Defaults to `release.name`. */
  releaseName?: string;
  /** True when the config came from an embedded `deploy.json` rather than a local checkout. */
  embeddedRelease?: boolean;
  /**
   * The `deploy.json` being rendered, which makes this a release render: each service that still runs its pinned
   * `images.<service>.ref` gets `portler.release.*` labels. A field that is missing, or not a plain identifier, gets no label (invalid ones warn).
   */
  release?: Pick<ReleaseManifest, 'name' | 'version' | 'source' | 'images'>;
}

export interface RenderedCompose {
  yaml: string;
  document: UnknownMap;
  warnings: string[];
}

interface ComposeVolumeEntry {
  kind: 'managed' | 'plain';
  definition: UnknownMap;
}

export function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Escape literal `$` so Docker Compose does not try to interpolate it at parse time. */
function escapeComposeInterpolation(value: string): string {
  return value.replaceAll('$', () => '$$');
}

function formatComposeDuration(ms: number): string {
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

function hasBalancedBraces(value: string): boolean {
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function containsLiteralUrlPassword(value: string): boolean {
  const masked = value.replaceAll(COMPOSE_PLACEHOLDER, '\u0001');
  return urlCredentials(masked).some((credential) => credential !== '\u0001');
}

// Synthetic assignments using fixed container ports and Compose DNS names: no host port allocation.
function composeAssignments(config: PortlerConfig, selectedNames: readonly string[], selfLoopback?: string): Assignments {
  const assignments = Object.create(null) as Assignments;
  for (const name of selectedNames) {
    const service = config.services[name];
    if (!service || service.port === undefined) continue;
    const host = selfLoopback === name ? '127.0.0.1' : name;
    assignments[name] = {
      name,
      port: service.port,
      desiredPort: service.port,
      host,
      urlHost: host,
      protocol: service.protocol,
      url: `${service.protocol}://${host}:${service.port}`,
      ...(service.docker
        ? {
            containerName: service.docker.containerNameExplicit ? service.docker.containerName : name,
            image: service.docker.image,
          }
        : {}),
      transport: serviceTransport(service),
    };
  }
  return assignments;
}

function composeVolumeScope(config: PortlerConfig, releaseName: string | undefined): { prefix: string; owner: string } {
  if (config.name !== undefined && (config.production || releaseName !== undefined)) {
    return { prefix: `portler-${config.name}${PROJECT_NAME_BOUNDARY}`, owner: config.name };
  }
  if (releaseName !== undefined) {
    const name = releaseProjectName(releaseName);
    return { prefix: `portler-${name}${PROJECT_NAME_BOUNDARY}`, owner: name };
  }
  return volumeScope(config);
}

function makePlaceholderToken(seed: string, index: number): string {
  let token = `\u0000PORTLER_COMPOSE_${index}\u0000`;
  while (seed.includes(token)) token = `\u0000${token}\u0000`;
  return token;
}

function resolveForCompose(
  rawValue: unknown,
  config: PortlerConfig,
  service: ServiceConfig,
  assignments: Assignments,
  allowExports: boolean,
  warnings: string[],
  withhold: boolean,
  /** false for a command (the healthcheck's): `${}` and an unclosed `${a.b` stay as written there. */
  envValue = true,
): string {
  const placeholders: Array<{ token: string; expression: string }> = [];
  const rawSeed = typeof rawValue === 'string' ? rawValue : '';

  const registerPlaceholder = (expression: string): string => {
    const token = makePlaceholderToken(rawSeed, placeholders.length);
    placeholders.push({ token, expression });
    return token;
  };

  const resolveOptions: ResolveOptions = {
    config,
    viewer: 'container',
    self: service.name,
    exports: allowExports,
    exportEnv: allowExports
      ? (exporterName, exportKey) => {
          const exporter = config.services[exporterName];
          if (!exporter) return undefined;
          const rendered = renderSingleEnvKey(config, exporter, exportKey, assignments, false, warnings, withhold);
          if (rendered === undefined) return undefined;
          if (rendered.hasInterpolation) {
            return { value: registerPlaceholder(rendered.value), secret: false };
          }
          return { value: rendered.value, secret: false };
        }
      : undefined,
  };

  const resolved = resolveEnvValue(rawValue, assignments, { ...resolveOptions, envValue });
  let escaped = escapeComposeInterpolation(resolved);
  for (const { token, expression } of placeholders) {
    escaped = escaped.replaceAll(token, () => expression);
  }
  return escaped;
}

interface RenderedEnvValue {
  value: string;
  /** True when `value` already contains Compose `${...}` interpolation (and already escaped literal `$`). */
  hasInterpolation: boolean;
}

// Resolves one env key without reading host process.env, use_env files, or ~/.portler/secrets/.
function renderSingleEnvKey(
  config: PortlerConfig,
  service: ServiceConfig,
  key: string,
  assignments: Assignments,
  allowExports: boolean,
  warnings: string[],
  // --prod and --release renders never print a secret-looking value.
  withhold: boolean,
): RenderedEnvValue | undefined {
  if (!ENV_KEY.test(key)) {
    throw new Error(`invalid env key "${key}" (keys must start with a letter or "_" and contain only letters, digits, and "_")`);
  }
  if (PORTLER_INTERNAL_ENV_KEYS.has(key)) return undefined;

  if (service.port !== undefined && service.portEnv.includes(key)) {
    return { value: String(service.port), hasInterpolation: false };
  }

  const entries = mergeEnvMaps(config.env, service.env);
  const requiredProd = new Set(config.production ? requiredEnvKeys(config, service) : []);
  const hasEntry = Object.hasOwn(entries, key);
  if (!hasEntry && !requiredProd.has(key)) return undefined;

  const entry = entries[key];
  const explicitSecret = envEntrySecret(entry);
  const mustSupply = requiredProd.has(key) || readsNeighbour(config, entry);
  const requiredFinal = isEnvSpec(entry) && entry.required === true;

  if (mustSupply) {
    return { value: `\${${key}:?required}`, hasInterpolation: true };
  }

  // `secret: true` and `generate` never print their values, nor do --prod and --release renders a
  // secret-looking name (like k8s render); fail loudly when a value was withheld.
  if (explicitSecret === true || (withhold && isSecretEnvKey(key, entry))) {
    const hasHiddenValue =
      !isEnvSpec(entry) ||
      isGenerated(entry) ||
      entry.value !== undefined ||
      entry.default !== undefined;
    return {
      value: requiredFinal || hasHiddenValue ? `\${${key}:?required}` : `\${${key}}`,
      hasInterpolation: true,
    };
  }

  if (entry === null) {
    return { value: requiredFinal ? `\${${key}:?required}` : `\${${key}}`, hasInterpolation: true };
  }

  const source = envEntrySource(entry);
  if (source === undefined) {
    return { value: requiredFinal ? `\${${key}:?required}` : `\${${key}}`, hasInterpolation: true };
  }

  if (source === 'default') {
    const rawDefault = isEnvSpec(entry) ? entry.default : entry;
    const resolvedDefault = resolveForCompose(rawDefault, config, service, assignments, allowExports, warnings, withhold);
    if (withhold && explicitSecret !== false && containsLiteralUrlPassword(resolvedDefault)) {
      return { value: `\${${key}:?required}`, hasInterpolation: true };
    }
    if (requiredFinal && resolvedDefault === '') {
      return { value: `\${${key}:?required}`, hasInterpolation: true };
    }
    // Compose rejects the whole file for unbalanced braces or a line break inside `${KEY:-...}`.
    const unusable = !hasBalancedBraces(resolvedDefault) ? 'unbalanced braces' : /[\r\n]/.test(resolvedDefault) ? 'a line break' : undefined;
    if (unusable) {
      warnings.push(
        `service "${service.name}": env "${key}" default contains ${unusable} and cannot use Compose \${${key}:-...} fallback; rendered as a fixed value.`,
      );
      return { value: resolvedDefault, hasInterpolation: true };
    }
    return { value: `\${${key}:-${resolvedDefault}}`, hasInterpolation: true };
  }

  const rawVal = isEnvSpec(entry) ? entry.value : entry;
  if (rawVal === null || rawVal === undefined) {
    return { value: requiredFinal ? `\${${key}:?required}` : `\${${key}}`, hasInterpolation: true };
  }
  const resolved = resolveForCompose(rawVal, config, service, assignments, allowExports, warnings, withhold);
  if (withhold && explicitSecret !== false && containsLiteralUrlPassword(resolved)) {
    return { value: `\${${key}:?required}`, hasInterpolation: true };
  }
  if (requiredFinal && resolved === '') {
    return { value: `\${${key}:?required}`, hasInterpolation: true };
  }
  return { value: resolved, hasInterpolation: true };
}

function renderServiceEnvironment(
  config: PortlerConfig,
  service: ServiceConfig,
  assignments: Assignments,
  warnings: string[],
  withhold: boolean,
): Record<string, string> {
  const entries = mergeEnvMaps(config.env, service.env);
  const requiredProd = config.production ? requiredEnvKeys(config, service) : [];
  const keys = new Set<string>([
    ...Object.keys(entries),
    ...requiredProd,
    ...(service.port !== undefined ? service.portEnv : []),
  ]);

  const sorted = [...keys].sort(compareCodePoint);
  const output: Record<string, string> = {};
  for (const key of sorted) {
    const rendered = atEnvKey(service, key, () => renderSingleEnvKey(config, service, key, assignments, true, warnings, withhold));
    if (rendered !== undefined) output[key] = rendered.value;
  }
  return output;
}

// Unwraps `docker exec [simple flags] ${self.container} <inner>` so preset and Docker healthchecks run inside the container.
export function unwrapDockerExec(command: string, service: ServiceConfig): { kind: 'unwrapped'; inner: string } | { kind: 'host-only' } | { kind: 'plain' } {
  const trimmed = command.trim();
  const dockerExec = /^docker\s+exec\s+(.+)$/.exec(trimmed);
  if (!dockerExec) return { kind: 'plain' };

  const tokens = dockerExec[1]!.trim();
  const containerPatterns = [
    `\${self.container}`,
    `\${self.container_name}`,
    `\${self.containerName}`,
    `\${${service.name}.container}`,
    `\${${service.name}.container_name}`,
    `\${${service.name}.containerName}`,
    ...(service.docker ? [service.docker.containerName] : []),
  ];

  let rest = tokens;
  // Consume only simple interactive/tty flags; flags like -u/-e/-w change execution context.
  while (true) {
    const flag = /^(?:-(?:i|t|T|it|ti)|--interactive|--tty)(?=\s)/.exec(rest);
    if (!flag) break;
    rest = rest.slice(flag[0].length).trimStart();
  }

  for (const target of containerPatterns) {
    if (rest.startsWith(target) && /^\s/.test(rest.slice(target.length, target.length + 1))) {
      const inner = rest.slice(target.length).trim();
      if (inner !== '') return { kind: 'unwrapped', inner };
    }
  }

  return { kind: 'host-only' };
}

function renderHealthcheck(
  config: PortlerConfig,
  service: ServiceConfig,
  selectedNames: readonly string[],
  warnings: string[],
  withhold: boolean,
): UnknownMap | undefined {
  const healthcheck = service.healthcheck;
  if (!healthcheck) return undefined;

  if (healthcheck.type === 'none') {
    return { disable: true };
  }

  // Portler's `http` and `tcp` checks run from the host; Docker Compose healthchecks run inside the
  // container, where scratch/distroless/slim images lack `sh`, `curl`, `wget`, or `nc`.
  if (healthcheck.type === 'http' || healthcheck.type === 'tcp') {
    warnings.push(
      `service "${service.name}": ${healthcheck.type} healthcheck runs from the host in Portler and is omitted in Docker Compose (minimal images may lack shell/curl/nc; dependents use service_started).`,
    );
    return undefined;
  }

  const intervalMs = Math.max(healthcheck.intervalMs, MIN_COMPOSE_HEALTHCHECK_INTERVAL_MS);
  const timeoutMs = Math.min(healthcheck.timeoutMs, MAX_COMPOSE_HEALTHCHECK_TIMEOUT_MS);
  const retries = Math.max(1, Math.ceil(healthcheck.timeoutMs / intervalMs));

  const unwrapped = unwrapDockerExec(healthcheck.command ?? '', service);
  if (unwrapped.kind === 'host-only') {
    warnings.push(
      `service "${service.name}": healthcheck.command runs "docker exec" against another target or unsupported flags and cannot run inside the container; omitted.`,
    );
    return undefined;
  }

  if (unwrapped.kind === 'plain') {
    warnings.push(
      `service "${service.name}": healthcheck.command runs inside the container in Docker Compose; verify it works without host tools.`,
    );
  }

  const selfAssignments = composeAssignments(config, selectedNames, service.name);
  const resolvedCommand = resolveForCompose(
    unwrapped.kind === 'unwrapped' ? unwrapped.inner : healthcheck.command!,
    config,
    service,
    selfAssignments,
    true,
    warnings,
    withhold,
    false,
  );
  return {
    // An image built from runtime: has its tools on PATH only in a login shell, as the service command runs.
    test: service.docker?.fromRuntime ? ['CMD', 'sh', '-lc', resolvedCommand] : ['CMD-SHELL', resolvedCommand],
    interval: formatComposeDuration(intervalMs),
    timeout: formatComposeDuration(timeoutMs),
    retries,
  };
}

function renderBuild(
  config: PortlerConfig,
  service: ServiceConfig,
  assignments: Assignments,
  warnings: string[],
  withhold: boolean,
): UnknownMap | undefined {
  const build = service.docker?.build;
  if (!build) return undefined;
  if (build.generated) {
    throw new Error(
      `service "${service.name}" builds an image from runtime:, which Docker Compose cannot generate on the fly. ` +
        `Pass --release <deploy.json>, --image ${service.name}=<image>, or add an image/build/dockerfile to services.${service.name}.`,
    );
  }

  const output: UnknownMap = { context: escapeComposeInterpolation(build.context) };
  if (build.dockerfile !== undefined) output.dockerfile = escapeComposeInterpolation(build.dockerfile);
  if (build.target !== undefined) output.target = escapeComposeInterpolation(build.target);

  const argKeys = Object.keys(build.args).sort(compareCodePoint);
  if (argKeys.length > 0) {
    const args: Record<string, string> = {};
    for (const key of argKeys) {
      args[key] = resolveForCompose(build.args[key], config, service, assignments, true, warnings, withhold);
    }
    output.args = args;
  }
  return output;
}

function isBindMountSource(source: string): boolean {
  return source.startsWith('.') || source.startsWith('/') || source.startsWith('~');
}

function renderServiceVolumes(
  config: PortlerConfig,
  service: ServiceConfig,
  scope: { prefix: string; owner: string },
  topLevelVolumes: Map<string, ComposeVolumeEntry>,
  options: RenderComposeOptions,
  warnings: string[],
): string[] {
  const mounts: string[] = [];

  for (const entry of service.docker?.volumes ?? []) {
    const rawManaged = managedVolumeName(entry);
    if (rawManaged !== undefined) {
      const normalized = normalizeVolumeToken(rawManaged, `services.${service.name} volume name`);
      const composeKey = config.volumeSet ? `${normalized}--${config.volumeSet}` : normalized;
      const fullName = volumeFullName(scope.prefix, normalized, config.volumeSet);
      const existing = topLevelVolumes.get(composeKey);
      if (existing && existing.kind !== 'managed') {
        throw new Error(`managed volume "@${rawManaged}" collides with plain Docker volume "${composeKey}" in Compose output; rename one`);
      }
      const labels: Record<string, string> = {
        'portler.project': escapeComposeInterpolation(scope.owner),
        'portler.volume': escapeComposeInterpolation(normalized),
        ...(config.volumeSet ? { 'portler.volume-set': escapeComposeInterpolation(config.volumeSet) } : {}),
      };
      topLevelVolumes.set(composeKey, {
        kind: 'managed',
        definition: { name: escapeComposeInterpolation(fullName), labels },
      });

      const colonIndex = entry.indexOf(':');
      const targetPart = entry.slice(colonIndex + 1);
      mounts.push(`${composeKey}:${escapeComposeInterpolation(targetPart)}`);
      continue;
    }

    const colonIndex = entry.indexOf(':');
    if (colonIndex === -1) {
      mounts.push(escapeComposeInterpolation(entry));
      continue;
    }

    const source = entry.slice(0, colonIndex);
    if (isBindMountSource(source)) {
      if (options.embeddedRelease && source.startsWith('.')) {
        warnings.push(
          `service "${service.name}": bind mount "${entry}" uses a relative host path, which is not embedded in deploy.json.`,
        );
      }
      mounts.push(escapeComposeInterpolation(entry));
      continue;
    }

    const existing = topLevelVolumes.get(source);
    if (existing && existing.kind !== 'plain') {
      throw new Error(`plain Docker volume "${source}" collides with managed volume "@${source}" in Compose output; rename one`);
    }
    // Preserve the literal engine volume name and mark external so `docker compose down -v` never removes user-managed volumes.
    if (!existing) topLevelVolumes.set(source, { kind: 'plain', definition: { name: escapeComposeInterpolation(source), external: true } });
    mounts.push(escapeComposeInterpolation(entry));
  }

  return mounts;
}

function renderProxyLabels(config: PortlerConfig, service: ServiceConfig): Record<string, string> | undefined {
  const proxy = config.proxy;
  if (!proxy) return undefined;

  const prefixes = proxy.routes.filter((route) => route.service === service.name).map((route) => route.prefix);
  if (prefixes.length === 0) return undefined;

  const labels: Record<string, string> = {
    'portler.proxy.routes': escapeComposeInterpolation(JSON.stringify(prefixes)),
  };
  if (service.port !== undefined) labels['portler.proxy.target_port'] = String(service.port);
  if (proxy.port !== undefined) labels['portler.proxy.port'] = String(proxy.port);
  if (proxy.allowedHosts.length > 0) {
    labels['portler.proxy.allowed_hosts'] = escapeComposeInterpolation(JSON.stringify(proxy.allowedHosts));
  }
  if (proxy.trustedProxies.length > 0) {
    labels['portler.proxy.trusted_proxies'] = escapeComposeInterpolation(JSON.stringify(proxy.trustedProxies));
  }
  return labels;
}

function releaseLabelValues(release: NonNullable<RenderComposeOptions['release']>, warnings: string[]): Record<string, string> {
  const values = { name: release.name, version: release.version, 'source.commit': release.source?.commit };
  const labels: Record<string, string> = {};
  for (const { label, field, pattern, shape } of RELEASE_LABEL_FIELDS) {
    const value = values[field];
    if (value === undefined) continue;
    // The value is never echoed: it is untrusted and may hold a secret or terminal escapes.
    if (!pattern.test(value)) {
      warnings.push(`release manifest ${field} is not ${shape}; the ${label} label is omitted.`);
      continue;
    }
    // Git and most tools print commits in lowercase, which is what a label filter is compared against.
    labels[label] = escapeComposeInterpolation(field === 'source.commit' ? value.toLowerCase() : value);
  }
  return labels;
}

function runsReleaseImage(release: NonNullable<RenderComposeOptions['release']>, service: ServiceConfig): boolean {
  const docker = service.docker;
  return docker !== undefined && docker.build === undefined && Object.hasOwn(release.images, service.name) && docker.image === release.images[service.name]!.ref;
}

function renderExpose(service: ServiceConfig): string[] | undefined {
  if (service.port === undefined) return undefined;
  return transportProtocols(serviceTransport(service)).map((protocol) =>
    protocol === 'udp' ? `${service.port}/udp` : String(service.port),
  );
}

/**
 * Renders a Docker-mode `PortlerConfig` into a plain, deterministic Docker Compose YAML document.
 * Reads no host environment, `.env` files, or Portler runtime state, and prints no secrets.
 */
export function renderCompose(
  config: PortlerConfig,
  selectedNames: readonly string[],
  options: RenderComposeOptions = {},
): RenderedCompose {
  const warnings: string[] = [];
  const releaseName = options.releaseName ?? options.release?.name;
  const deployed = config.production === true || releaseName !== undefined;

  if ((config.setup?.length ?? 0) > 0 && topLevelSetupMatters(config, selectedNames)) {
    const count = config.setup!.length;
    warnings.push(
      `top-level setup has ${count} ${count === 1 ? 'step' : 'steps'} that Docker Compose cannot run; omitted (bake build steps into the image or run migrations separately).`,
    );
  }

  const assignments = composeAssignments(config, selectedNames);
  const scope = composeVolumeScope(config, releaseName);
  const topLevelVolumes = new Map<string, ComposeVolumeEntry>();

  const healthchecks = new Map<string, UnknownMap | undefined>();
  const healthyServices = new Set<string>();
  for (const name of selectedNames) {
    const service = config.services[name]!;
    const hc = renderHealthcheck(config, service, selectedNames, warnings, deployed);
    healthchecks.set(name, hc);
    if (hc && hc.disable !== true) healthyServices.add(name);
  }

  const selectedSet = new Set(selectedNames);
  const services: UnknownMap = {};
  const pinnedServices = new Set(options.release ? selectedNames.filter((name) => runsReleaseImage(options.release!, config.services[name]!)) : []);
  // Compose hashes labels into each service's config, so only services whose image comes from this release get them.
  const releaseLabels = pinnedServices.size > 0 ? releaseLabelValues(options.release!, warnings) : {};

  for (const name of selectedNames) {
    const service = config.services[name]!;
    const docker = service.docker;
    if (!docker) {
      throw new Error(`service "${name}" has no container config for Docker Compose`);
    }

    // An image built from `runtime:` runs the service's setup steps in its build; a pinned one is expected to have them.
    if ((service.setup?.length ?? 0) > 0 && !docker.fromRuntime) {
      const count = service.setup!.length;
      warnings.push(
        `service "${name}" has ${count} setup ${count === 1 ? 'step' : 'steps'} that Docker Compose cannot run; omitted (bake build steps into the image or run migrations separately).`,
      );
    }

    const composeService: UnknownMap = {};
    const build = renderBuild(config, service, assignments, warnings, deployed);
    if (!build || docker.imageExplicit) {
      composeService.image = escapeComposeInterpolation(docker.image);
    }
    if (build) composeService.build = build;
    if (deployed) Object.assign(composeService, structuredClone(PRODUCTION_KEYS));
    if (docker.containerNameExplicit) composeService.container_name = escapeComposeInterpolation(docker.containerName);
    if (docker.command !== undefined) {
      composeService.command = ['sh', '-lc', escapeComposeInterpolation(containerShellCommand(docker.command))];
    }

    const expose = renderExpose(service);
    if (expose) composeService.expose = expose;

    const environment = renderServiceEnvironment(config, service, assignments, warnings, deployed);
    if (Object.keys(environment).length > 0) composeService.environment = environment;

    const deps = service.dependsOn
      .filter((dep) => selectedSet.has(dep.service))
      .sort((left, right) => compareCodePoint(left.service, right.service));
    if (deps.length > 0) {
      const dependsOn: UnknownMap = {};
      for (const dep of deps) {
        dependsOn[dep.service] = {
          condition: dep.condition === 'ready' && healthyServices.has(dep.service) ? 'service_healthy' : 'service_started',
        };
      }
      composeService.depends_on = dependsOn;
    }

    const mounts = renderServiceVolumes(config, service, scope, topLevelVolumes, options, warnings);
    if (mounts.length > 0) composeService.volumes = mounts;

    const healthcheck = healthchecks.get(name);
    if (healthcheck) composeService.healthcheck = healthcheck;

    const labels = {
      ...renderProxyLabels(config, service),
      ...(pinnedServices.has(name) ? releaseLabels : {}),
    };
    if (Object.keys(labels).length > 0) composeService.labels = labels;

    services[name] = composeService;
  }

  const document: UnknownMap = { services };

  if (config.production && config.name === undefined && releaseName === undefined && [...topLevelVolumes.values()].some((volume) => volume.kind === 'managed')) {
    warnings.push(
      `no top-level "name" in portler.yml; the managed volumes are named and labelled after this folder's path ("${scope.prefix}..." for ${scope.owner}). ` +
        'Rendered from another folder, the file names other volumes, which start empty. Set "name:" in portler.yml to keep them stable across checkouts; ' +
        'that renames them too, so move the data of an existing deployment first.',
    );
  }

  if (topLevelVolumes.size > 0) {
    const volumes: UnknownMap = {};
    for (const key of [...topLevelVolumes.keys()].sort(compareCodePoint)) {
      volumes[key] = topLevelVolumes.get(key)!.definition;
    }
    document.volumes = volumes;
  }

  if (config.dockerNetworkExplicit) {
    document.networks = {
      default: { name: escapeComposeInterpolation(config.dockerNetwork) },
    };
  }

  return {
    yaml: formatYaml(document),
    document,
    warnings,
  };
}
