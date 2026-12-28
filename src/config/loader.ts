import { statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_PORT_RANGE, PROXY_SERVICE_NAME } from '../constants.ts';
import { parseDotEnv } from '../parse/dotenv.ts';
import { parseYaml } from '../parse/yaml.ts';
import { isPortTransport, PORT_TRANSPORTS, usesTcp } from '../ports/transport.ts';
import { pathExists } from '../util/fs.ts';
import { CONFIG_FILE_NAMES, findConfigUpward } from './find.ts';
import { UnknownConfigError } from '../update/hint.ts';
import { didYouMean } from '../util/suggest.ts';
import { PORTLER_REFERENCE, REFERENCE_PROPERTIES } from '../env/resolve.ts';
import { findDependencyCycle, normalizeDependsOn } from './dependencies.ts';
import { normalizeEnvSpecs, withGeneratedValues } from './env-spec.ts';
import { generatedSecret } from '../env/generated-secrets.ts';
import { applyServicePreset } from './presets.ts';
import { normalizeDockerModeConfig, normalizeTopLevelDockerConfig } from './docker.ts';
import { normalizeHealthcheck } from './healthcheck.ts';
import { assertKnownKeys, SERVICE_KEYS, TOP_LEVEL_KEYS } from './keys.ts';
import { checkPortlerVersion, loadUnderNotice, versionWarning } from './portler-version.ts';
import { normalizeK8sConfig } from './k8s.ts';
import { defaultDockerNetwork, defaultK8sNamespace, k8sName, VOLUME_SET_SEPARATOR } from './naming.ts';
import { normalizeProduction, normalizeSetup } from './production.ts';
import { normalizeProjects } from './projects.ts';
import { normalizeProxyConfig } from './proxy.ts';
import { mergeRuntime, normalizeRuntime, withRuntimeImage } from './runtime.ts';
import { collectDeclaredVolumes, normalizeVolumeSet, releaseVolumeRoot, resolveLinkedCheckout } from './volumes.ts';
import {
  isObject,
  normalizeEnvFiles,
  normalizeEnvObject,
  normalizePortEnv,
  optionalBoolean,
  optionalPort,
  optionalString,
} from './scalars.ts';
import type { EnvMap, PortlerConfig, PortRange, PortTransport, ServiceConfig, TaskConfig, UnknownMap, UnlinkedWorktree, WorktreeVolumes } from '../types/index.ts';

const PORT_RANGE_KEYS = ['start', 'end'];

function normalizePortRange(root: UnknownMap): PortRange {
  const rawRange = root.port_range;
  if (rawRange !== undefined && rawRange !== null && !isObject(rawRange)) {
    throw new Error('port_range must be an object with start and end');
  }

  const startFromRoot = optionalPort(root.port_start, 'port_start');
  const endFromRoot = optionalPort(root.port_end, 'port_end');
  const range = isObject(rawRange) ? rawRange : {};
  assertKnownKeys(range, PORT_RANGE_KEYS, 'port_range.');

  const start = optionalPort(range.start, 'port_range.start') ?? startFromRoot ?? DEFAULT_PORT_RANGE.start;
  const end = optionalPort(range.end, 'port_range.end') ?? endFromRoot ?? DEFAULT_PORT_RANGE.end;

  if (start > end) {
    throw new Error(`invalid port range ${start}-${end}: start must not be greater than end`);
  }

  return { start, end };
}

function normalizeK8sNamespace(root: UnknownMap, projectDir: string): string {
  const explicit = optionalString(root.k8s_namespace, 'k8s_namespace');
  if (explicit === undefined) return defaultK8sNamespace(projectDir);
  if (explicit !== k8sName(explicit)) {
    throw new Error(`k8s_namespace "${explicit}" is not a valid Kubernetes name (lowercase alphanumerics and dashes)`);
  }
  return explicit;
}

const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

function generatedEnvPrefix(serviceName: string): string {
  // Must match upperSnake() in env/generate.ts, so `api`/`api-` collide like `api-main`/`api_main`.
  return serviceName
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

// Service names become CLI arguments, references, Docker DNS aliases, env keys and log file
// paths, so a name like `../../target` or `__proto__` must not get through.
function validateServiceName(serviceName: string): void {
  if (!SERVICE_NAME.test(serviceName)) {
    throw new Error(
      `invalid service name "${serviceName}": use 1-63 ASCII letters, digits, "_" or "-", starting with a letter or digit`,
    );
  }
  // `constructor`: a lookup by this name in the port and process records would find what every object inherits.
  if (serviceName in {}) throw new Error(`service name "${serviceName}" is reserved (every JavaScript object has a property of that name); rename the service`);
}

/**
 * Why an http healthcheck url (as written, before references resolve) can never be checked, or null. One that starts
 * with a reference (`${api.url}/health`) or is exactly one (`self.url`) is checked once it resolves.
 */
function httpUrlProblem(url: string, service: ServiceConfig): string | null {
  if (url.startsWith('${') || /^[A-Za-z0-9_-]+\.[A-Za-z0-9_]+$/.test(url)) return null;
  const port = service.port === undefined || !usesTcp(service) ? '8080' : '${self.port}';
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1];
  if (scheme === undefined) {
    // `localhost:3000/health` or `api.internal/health` names a host already; `healthz` is a path.
    const host = /^(localhost\b|[^/]*[.:])/.test(url);
    return `has no http:// or https://, so no check can reach it; give a full URL such as "http://${host ? url : `localhost:${port}/${url}`}"`;
  }
  if (!['http', 'https'].includes(scheme.toLowerCase())) return `uses ${scheme}://; an http healthcheck needs http:// or https://`;
  const rest = url.slice(scheme.length + 3);
  // References in the host (`http://${self.host}:${self.port}`) are checked once they resolve.
  if (rest === '' || /^[/?#:]/.test(rest) || (!url.includes('${') && !URL.canParse(url))) {
    return `has no host; give a full URL such as "${scheme}://localhost:${port}${rest.replace(/^[^/?#]*/, '') || '/'}"`;
  }
  return null;
}

function validateHealthcheckShape(service: ServiceConfig): void {
  const healthcheck = service.healthcheck;
  if (!healthcheck || healthcheck.type === 'none') return;

  if (healthcheck.type === 'command' && !healthcheck.command) {
    throw new Error(`services.${service.name}.healthcheck.command is required when type is "command"`);
  }
  if (healthcheck.type === 'tcp' && service.port === undefined) {
    throw new Error(`services.${service.name}.healthcheck type "tcp" requires services.${service.name}.port`);
  }
  // A URL without a host would never get an answer, and no probe can be rendered from it.
  if (healthcheck.type === 'http' && healthcheck.url?.startsWith('/')) {
    throw new Error(
      `services.${service.name}.healthcheck.url "${healthcheck.url}" is only a path; give a full URL such as ` +
        (service.port === undefined || !usesTcp(service)
          ? `"http://localhost:8080${healthcheck.url}"`
          : `"http://localhost:\${self.port}${healthcheck.url}", or leave out url to check the port`),
    );
  }
  if (healthcheck.type === 'http' && healthcheck.url && !healthcheck.url.startsWith('/')) {
    const problem = httpUrlProblem(healthcheck.url, service);
    if (problem) {
      throw new Error(`services.${service.name}.healthcheck.url "${healthcheck.url}" ${problem}`);
    }
  }
  if (healthcheck.type === 'http' && !healthcheck.url && service.port === undefined) {
    throw new Error(`services.${service.name}.healthcheck type "http" requires a url or services.${service.name}.port`);
  }
  // A UDP-only port accepts no TCP connections, so neither check could ever pass.
  if (!usesTcp(service) && (healthcheck.type === 'tcp' || (healthcheck.type === 'http' && !healthcheck.url))) {
    throw new Error(
      `services.${service.name}.healthcheck type "${healthcheck.type}" checks the port over TCP, but services.${service.name}.transport is "udp". ` +
        'Use a command healthcheck, an http url on another service, or "none".',
    );
  }
}

function normalizeTransport(value: unknown, serviceName: string, port: number | undefined): PortTransport | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPortTransport(value)) {
    throw new (typeof value === 'string' ? UnknownConfigError : Error)(`services.${serviceName}.transport must be one of: ${PORT_TRANSPORTS.join(', ')}`);
  }
  if (port === undefined) throw new Error(`services.${serviceName}.transport requires services.${serviceName}.port`);
  return value;
}

const EXPORT_NAME = /^[a-z][a-z0-9_]*$/;

// Other services read an export as `${service.name}`.
function normalizeExports(value: unknown, serviceName: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  const field = `services.${serviceName}.exports`;
  if (!isObject(value)) throw new Error(`${field} must be a mapping of name: template`);
  const output = Object.create(null) as Record<string, string>;
  for (const [name, template] of Object.entries(value)) {
    if (!EXPORT_NAME.test(name)) throw new Error(`${field}.${name}: export names use lowercase letters, digits and "_", starting with a letter`);
    if (REFERENCE_PROPERTIES.has(name)) throw new Error(`${field}.${name} would hide the built-in "${name}" property; pick another name`);
    if (typeof template !== 'string' && typeof template !== 'number') throw new Error(`${field}.${name} must be a string template`);
    output[name] = String(template);
  }
  return output;
}

// A date the service's software stops getting fixes; presets set it per version.
function normalizeEndOfLife(value: unknown, serviceName: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  // Date.parse rolls 2025-02-31 over to March, so the date has to print back as written.
  const parsed = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  if (typeof value !== 'string' || Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new Error(`services.${serviceName}.end_of_life must be a date such as 2026-11-12`);
  }
  return value;
}

const TASK_NAME = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,62}$/;
export const TASK_KEYS = ['run', 'service', 'description'];

function normalizeTasks(value: unknown, services: Record<string, ServiceConfig>): Record<string, TaskConfig> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw new Error('tasks must be a mapping of name: command');
  const output = Object.create(null) as Record<string, TaskConfig>;
  for (const [name, raw] of Object.entries(value)) {
    const field = `tasks.${name}`;
    if (!TASK_NAME.test(name)) throw new Error(`${field}: task names use letters, digits, "_", ":", "." or "-", starting with a letter or digit`);
    if (name === 'docker' || name === 'k8s') throw new Error(`${field}: "${name}" is reserved (it selects a run mode in "portler run ${name} <name>")`);
    if (services[name]) throw new Error(`${field} has the same name as a service; "portler run ${name}" must name one or the other`);
    const spec = typeof raw === 'string' ? { run: raw } : raw;
    if (!isObject(spec)) throw new Error(`${field} must be a command or a {run, service, description} mapping`);
    assertKnownKeys(spec, TASK_KEYS, `${field}.`, { notes: false });
    const run = optionalString(spec.run, `${field}.run`);
    if (run === undefined || run.trim() === '') throw new Error(`${field}.run must be a shell command`);
    const service = optionalString(spec.service, `${field}.service`);
    if (service !== undefined && !services[service]) {
      throw new Error(`${field}.service names unknown service "${service}"${didYouMean(service, Object.keys(services))}`);
    }
    const description = optionalString(spec.description, `${field}.description`);
    output[name] = { run, ...(service === undefined ? {} : { service }), ...(description === undefined ? {} : { description }) };
  }
  return output;
}

const WORKTREE_VOLUMES: readonly WorktreeVolumes[] = ['fork', 'empty', 'share'];

function normalizeWorktrees(value: unknown): WorktreeVolumes | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw new Error('worktrees must be a mapping, e.g. "worktrees: { volumes: fork }"');
  assertKnownKeys(value, ['volumes'], 'worktrees.');
  if (value.volumes === undefined || value.volumes === null) return undefined;
  if (!WORKTREE_VOLUMES.includes(value.volumes as WorktreeVolumes)) {
    throw new (typeof value.volumes === 'string' ? UnknownConfigError : Error)(`worktrees.volumes must be one of ${WORKTREE_VOLUMES.join(', ')}`);
  }
  return value.volumes as WorktreeVolumes;
}

/** Which volumes and generated secrets a checkout uses; see docs/guide/volumes.md ("Git worktrees and clones"). */
const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  process.stderr.write(`[portler] warning: ${message}\n`);
}

async function checkoutScope(projectDir: string, worktreeVolumes: WorktreeVolumes = 'fork'): Promise<Pick<PortlerConfig,
  'volumeRoot' | 'releaseVolumeRoot' | 'checkoutSource' | 'secretsRoot' | 'secretsSource' | 'unlinkedWorktree'>> {
  let unlinked: UnlinkedWorktree | undefined;
  const untrusted = (message: string, worktree?: UnlinkedWorktree): void => {
    unlinked = worktree;
    warnOnce(message);
  };
  const [linked, release] = await Promise.all([resolveLinkedCheckout(projectDir, untrusted), releaseVolumeRoot(projectDir)]);
  // A Workler clone never writes to its source, so it cannot share the source's volumes.
  const shares = linked?.kind === 'worktree' && worktreeVolumes === 'share';
  const volumeRoot = shares ? linked.source : projectDir;
  // The source's own secrets folder: a git worktree source keeps them under its main checkout.
  const sourceSecrets = linked && !shares ? await releaseVolumeRoot(linked.source) : undefined;
  return {
    volumeRoot,
    ...(release === volumeRoot ? {} : { releaseVolumeRoot: release }),
    ...(linked && !shares ? { checkoutSource: linked.source } : {}),
    // Generated secrets live under the release volume root (a worktree at its repository root: the main checkout's),
    // so --prod and renders get the same values; a value only the source has is read, so a copy keeps its password.
    ...(linked && !shares && release !== volumeRoot ? { secretsRoot: release } : {}),
    ...(sourceSecrets !== undefined && release !== sourceSecrets ? { secretsSource: sourceSecrets } : {}),
    ...(unlinked === undefined ? {} : { unlinkedWorktree: unlinked }),
  };
}

export { CONFIG_FILE_NAMES } from './find.ts';

export async function findConfigFile(projectDir: string, explicitFile?: string): Promise<string> {
  if (explicitFile) {
    const filePath = path.resolve(projectDir, explicitFile);
    if (!(await pathExists(filePath))) throw new Error(`config file not found: ${filePath}`);
    return filePath;
  }

  for (const candidate of CONFIG_FILE_NAMES) {
    const filePath = path.join(projectDir, candidate);
    if (await pathExists(filePath)) return filePath;
  }

  // Other commands than `exec` take the working folder as the project folder, also with --file.
  const above = (await findConfigUpward(projectDir)).file;
  throw new ConfigNotFoundError(above === undefined ? undefined : { file: above, dir: path.dirname(above) });
}

/** No portler.yml in the project folder; `above` is the one in a folder above it, within the git checkout. */
export class ConfigNotFoundError extends Error {
  override name = 'ConfigNotFoundError';
  /** `could not find portler.yml in the current directory`, without the hint about the one above. */
  readonly fact = 'could not find portler.yml in the current directory';
  readonly above?: { file: string; dir: string };

  constructor(above?: { file: string; dir: string }) {
    super(
      above === undefined
        ? 'could not find portler.yml in the current directory'
        : `could not find portler.yml in the current directory; ${above.file} is in a folder above it: run this command in ${above.dir}`,
    );
    if (above !== undefined) this.above = above;
  }
}

export interface LoadConfigOptions {
  /** Volume set selecting `@name` volume variants; PORTLER_VOLUME_SET is the fallback unless `volumeSetEnv: false`. */
  volumeSet?: string;
  /** Set false to ignore host `PORTLER_VOLUME_SET`, for deterministic rendering. */
  volumeSetEnv?: boolean;
  /** Set false to reject file-path `use:` presets, for self-contained embedded release manifests. */
  allowFilePresets?: boolean;
  /** Load a portler.yml without services that has other work (servicesOf); by default it fails with NoServicesError. */
  allowNoServices?: boolean;
}

/** portler.yml has no services, only tasks, a top-level runtime or setup, and the command needs a service. */
export class NoServicesError extends Error {
  override name = 'NoServicesError';
  /** `<file> has no services`, without what the file has instead. */
  fact = '';
  /** `It only has "runtime:"; use portler exec -- <command>`: what the file has instead. */
  hint = '';
}

/** Top-level keys that give portler.yml something to do without a service, with the command that does it. */
const WORK_WITHOUT_SERVICES: ReadonlyArray<[key: string, command: string]> = [
  ['tasks', 'portler run <task>'],
  ['runtime', 'portler exec -- <command>'],
  ['setup', 'portler setup'],
];

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) ? value.length === 0 : isObject(value) && Object.keys(value).length === 0);
}

/** The `services:` mapping, empty when portler.yml has none but has tasks, a top-level runtime or setup. Throws when
 * it has neither, or `services:` is not a mapping. */
export function servicesOf(root: UnknownMap, file: string): UnknownMap {
  const services = root.services ?? {};
  if (!isObject(services) || (Object.keys(services).length === 0 && !WORK_WITHOUT_SERVICES.some(([key]) => !isEmpty(root[key])))) {
    throw new Error(`${file} must contain a top-level "services:" mapping with at least one service, or "tasks:", a top-level "runtime:" or "setup:"`);
  }
  return services;
}

function listOf(items: string[], type: 'conjunction' | 'disjunction'): string {
  return new Intl.ListFormat('en', { style: 'long', type }).format(items).replace(/, (and|or) /, ' $1 ');
}

function noServices(root: UnknownMap, file: string): NoServicesError {
  const work = WORK_WITHOUT_SERVICES.filter(([key]) => !isEmpty(root[key]));
  const hint = `It only has ${listOf(work.map(([key]) => `"${key}:"`), 'conjunction')}; use ${listOf(work.map(([, command]) => command), 'disjunction')}`;
  const error = new NoServicesError(`${file} has no services, which this command needs. ${hint}`);
  error.fact = `${file} has no services`;
  error.hint = hint;
  return error;
}

/**
 * A URL scheme (RFC 3986): Portler cannot know which ones the app speaks, only that the URL it prints is one. Schemes
 * are case-insensitive; Portler writes them in lowercase, as URLs usually do.
 */
function optionalProtocol(value: unknown, name: string): string | undefined {
  const protocol = optionalString(value, name);
  if (protocol === undefined || /^[a-z][a-z0-9+.-]*$/i.test(protocol)) return protocol?.toLowerCase();
  const scheme = /^([a-z][a-z0-9+.-]*):\/*$/i.exec(protocol)?.[1]?.toLowerCase();
  throw new Error(`${name} "${protocol}" is not a URL scheme: use letters, digits, "+", "." or "-", starting with a letter${scheme ? ` ("${scheme}", without "://")` : ''}`);
}

// `name:` goes into Docker object names as-is under --prod. No "--" and no trailing "-",
// so PROJECT_NAME_BOUNDARY stays unambiguous.

function normalizeProjectName(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !/^[a-z0-9](?:[a-z0-9_.-]{0,38}[a-z0-9])?$/.test(value) || value.includes(VOLUME_SET_SEPARATOR)) {
    throw new Error('name must be 1 to 40 characters of lowercase letters, digits, "_", "." or "-", start and end with a letter or digit, and must not contain "--"');
  }
  return value;
}

/** Only the `name:` of a project's portler.yml: the rest, such as a missing env file, does not matter. Undefined without a valid one. */
export async function readProjectName(projectDir: string, explicitFile?: string): Promise<string | undefined> {
  try {
    const filePath = await findConfigFile(projectDir, explicitFile);
    // A FIFO in its place would block the read.
    if (!(await fs.stat(filePath)).isFile()) return undefined;
    return normalizeProjectName(parseYaml(await fs.readFile(filePath, 'utf8'), path.basename(filePath)).name);
  } catch {
    return undefined;
  }
}

export async function loadConfig(projectDir: string, explicitFile?: string, options: LoadConfigOptions = {}): Promise<PortlerConfig> {
  const filePath = await findConfigFile(projectDir, explicitFile);
  const rawText = await fs.readFile(filePath, 'utf8');
  return loadConfigFromText(rawText, filePath, projectDir, options);
}

/** Parse and validate `portler.yml` text without reading it from disk (used by `loadConfig` and `--release`). */
export async function loadConfigFromText(
  rawText: string,
  filePath: string,
  projectDir: string,
  options: LoadConfigOptions = {},
): Promise<PortlerConfig> {
  const root = parseYaml(rawText, path.basename(filePath));
  // Before any other check: a project written for a newer Portler should say so, not fail on a key this one lacks.
  const notice = checkPortlerVersion(root, path.basename(filePath));
  // A file without services is not at fault for a command that needs one.
  const config = await loadUnderNotice(notice, filePath, () => configOf(root, filePath, projectDir, options), (error) => error instanceof NoServicesError);
  return notice ? { ...config, versionNotice: versionWarning(notice) } : config;
}

async function configOf(root: UnknownMap, filePath: string, projectDir: string, options: LoadConfigOptions): Promise<PortlerConfig> {
  // A mirror is a fact about the network a machine is in, not about the app: the same portler.yml works everywhere.
  if (Object.hasOwn(root, 'mirrors')) {
    throw new Error('portler.yml cannot hold "mirrors:": mirror rules belong to the machine, not the project. Put them in ~/.portler/config.yml (mirrors: urls: and mirrors: images:), or in PORTLER_URL_REPLACEMENTS and PORTLER_IMAGE_REPLACEMENTS.');
  }
  assertKnownKeys(root, TOP_LEVEL_KEYS, '');

  const servicesRoot = servicesOf(root, path.basename(filePath));
  if (Object.keys(servicesRoot).length === 0 && !options.allowNoServices) throw noServices(root, path.basename(filePath));

  const host = optionalString(root.host, 'host') ?? '127.0.0.1';
  const urlHost = optionalString(root.url_host, 'url_host') ?? 'localhost';
  const protocol = optionalProtocol(root.protocol, 'protocol') ?? 'http';
  const preferDeclaredPort = optionalBoolean(root.prefer_declared_port, 'prefer_declared_port', false);
  const name = normalizeProjectName(root.name);
  const dockerNetwork = optionalString(root.docker_network, 'docker_network');
  const runtime = normalizeRuntime(root.runtime, 'runtime');
  const worktreeVolumes = normalizeWorktrees(root.worktrees);
  const projects = normalizeProjects(root.projects);

  const config: PortlerConfig = {
    filePath,
    projectDir,
    setup: normalizeSetup(root.setup, 'setup'),
    prod: normalizeProduction(root.prod, 'prod', false),
    ...(runtime?.length ? { runtime } : {}),
    useEnv: normalizeEnvFiles(root.use_env ?? root.env_file),
    env: normalizeEnvSpecs(normalizeEnvObject(root.env, 'env'), 'env'),
    host,
    urlHost,
    protocol,
    portRange: normalizePortRange(root),
    preferDeclaredPort,
    ...(name === undefined ? {} : { name }),
    ...(projects === undefined ? {} : { projects }),
    dockerNetwork: dockerNetwork ?? defaultDockerNetwork(projectDir),
    ...(dockerNetwork === undefined ? {} : { dockerNetworkExplicit: true as const }),
    ...(worktreeVolumes === undefined ? {} : { worktreeVolumes }),
    ...(await checkoutScope(projectDir, worktreeVolumes)),
    volumeSet: normalizeVolumeSet(options.volumeSet ?? (options.volumeSetEnv === false ? undefined : process.env.PORTLER_VOLUME_SET)),
    volumes: [],
    k8sNamespace: normalizeK8sNamespace(root, projectDir),
    // Null prototype: defense in depth for library callers that build a PortlerConfig themselves.
    services: Object.create(null) as Record<string, ServiceConfig>,
  };

  const serviceByEnvPrefix = new Map<string, string>();

  for (const [serviceName, writtenService] of Object.entries(servicesRoot)) {
    validateServiceName(serviceName);
    const envPrefix = generatedEnvPrefix(serviceName);
    const collidingService = serviceByEnvPrefix.get(envPrefix);
    if (collidingService) {
      throw new Error(
        `service names "${collidingService}" and "${serviceName}" both generate PORTLER_${envPrefix}_* environment variables; rename one`,
      );
    }
    serviceByEnvPrefix.set(envPrefix, serviceName);

    if (!isObject(writtenService)) throw new Error(`services.${serviceName} must be an object`);
    assertKnownKeys(writtenService, SERVICE_KEYS, `services.${serviceName}.`);
    if (serviceName === 'self' || serviceName === 'env' || serviceName === PORTLER_REFERENCE) {
      const meaning = serviceName === 'self'
        ? '${self.port} names the service itself'
        : serviceName === 'env' ? '${env.KEY} reads a service\'s own env in its exports' : '${portler.checkout_id} names this checkout';
      throw new Error(`service name "${serviceName}" is reserved (${meaning}); rename the service`);
    }
    const rawService = await applyServicePreset(writtenService, serviceName, projectDir, { allowFilePresets: options.allowFilePresets });
    if (serviceName === 'docker') {
      throw new Error('service name "docker" is reserved (it selects Docker run mode in "portler up docker"); rename the service');
    }
    if (serviceName === 'k8s') {
      throw new Error('service name "k8s" is reserved (it selects Kubernetes run mode in "portler up k8s"); rename the service');
    }

    const serviceHost = optionalString(rawService.host, `services.${serviceName}.host`) ?? host;
    const serviceUrlHost = optionalString(rawService.url_host, `services.${serviceName}.url_host`) ?? urlHost;
    const serviceProtocol = optionalProtocol(rawService.protocol, `services.${serviceName}.protocol`) ?? protocol;
    const port = optionalPort(rawService.port, `services.${serviceName}.port`);
    const transport = normalizeTransport(rawService.transport, serviceName, port);
    const command = optionalString(rawService.command, `services.${serviceName}.command`);
    const cwd = optionalString(rawService.cwd, `services.${serviceName}.cwd`) ?? '.';
    const serviceEnv = normalizeEnvSpecs(
      normalizeEnvObject(rawService.env ?? rawService.environment, `services.${serviceName}.env/environment`),
      `services.${serviceName}.env`,
    );
    const exports = normalizeExports(rawService.exports, serviceName);
    const share = optionalBoolean(rawService.share, `services.${serviceName}.share`, true);
    const serviceRuntime = mergeRuntime(runtime, normalizeRuntime(rawService.runtime, `services.${serviceName}.runtime`));
    // A preset's date is about the preset's image: with an image or build of its own, only the service's own date counts.
    const ownDocker = isObject(writtenService.docker) ? writtenService.docker : {};
    const ownImage = writtenService.use !== undefined && (writtenService.image ?? writtenService.build ?? writtenService.dockerfile ?? ownDocker.image ?? ownDocker.build ?? ownDocker.dockerfile) !== undefined;
    const endOfLife = normalizeEndOfLife(ownImage ? writtenService.end_of_life : rawService.end_of_life, serviceName);

    const topLevelDocker = normalizeTopLevelDockerConfig(rawService, serviceName, projectDir);
    const dockerModeOverride = normalizeDockerModeConfig(rawService, serviceName, projectDir, topLevelDocker);

    const service: ServiceConfig = {
      name: serviceName,
      setup: normalizeSetup(rawService.setup, `services.${serviceName}.setup`),
      prod: normalizeProduction(rawService.prod, `services.${serviceName}.prod`, true),
      command,
      ...(serviceRuntime === undefined ? {} : { runtime: serviceRuntime }),
      ...(endOfLife === undefined ? {} : { endOfLife: { ...(typeof writtenService.use === 'string' && !ownImage ? { use: writtenService.use } : {}), date: endOfLife } }),
      cwd,
      port,
      ...(transport === undefined ? {} : { transport }),
      portEnv: normalizePortEnv(rawService.port_env ?? rawService.portEnv),
      env: serviceEnv,
      host: serviceHost,
      urlHost: serviceUrlHost,
      ...(share ? {} : { share: false as const }),
      protocol: serviceProtocol,
      preferDeclaredPort: optionalBoolean(
        rawService.prefer_declared_port,
        `services.${serviceName}.prefer_declared_port`,
        preferDeclaredPort,
      ),
      dependsOn: normalizeDependsOn(rawService.depends_on ?? rawService.dependsOn, serviceName),
      healthcheck: normalizeHealthcheck(rawService.healthcheck ?? rawService.ready, serviceName),
      docker: topLevelDocker,
      dockerModeOverride,
      k8s: normalizeK8sConfig(rawService, serviceName),
      ...(exports === undefined ? {} : { exports }),
    };
    service.docker = withRuntimeImage({ projectDir }, service, service.docker);
    service.dockerModeOverride = withRuntimeImage({ projectDir }, service, service.dockerModeOverride);

    validateHealthcheckShape(service);
    config.services[serviceName] = service;
  }

  const knownServices = Object.keys(config.services);

  for (const service of Object.values(config.services)) {
    for (const dependency of service.dependsOn) {
      if (!config.services[dependency.service]) {
        throw new Error(
          `service "${service.name}" depends on unknown service "${dependency.service}"` +
            `${didYouMean(dependency.service, knownServices)}. Available services: ${knownServices.join(', ') || '(none)'}.`,
        );
      }
    }
  }

  const cycle = findDependencyCycle(config.services);
  if (cycle) {
    throw new Error(
      `depends_on cycle detected: ${cycle.join(' -> ')}. Remove one of these depends_on entries so the services can start in order.`,
    );
  }

  for (const name of config.prod?.services ?? []) {
    if (!config.services[name]) {
      throw new Error(`prod.services names unknown service "${name}"${didYouMean(name, knownServices)}. Available services: ${knownServices.join(', ') || '(none)'}.`);
    }
  }

  config.proxy = normalizeProxyConfig(root, config.services, serviceByEnvPrefix.get(generatedEnvPrefix(PROXY_SERVICE_NAME)));
  const tasks = normalizeTasks(root.tasks, config.services);
  if (tasks !== undefined) config.tasks = tasks;

  config.volumes = collectDeclaredVolumes(config.services);
  attachGeneratedValues(config);
  return config;
}

// applyProduction removes these again: under --prod the deployment supplies generated keys.
function attachGeneratedValues(config: PortlerConfig): void {
  const attach = (env: UnknownMap) =>
    withGeneratedValues(env, (key, length) => generatedSecret(config.secretsRoot ?? config.volumeRoot, key, config.secretsSource, length));
  config.env = attach(config.env);
  for (const service of Object.values(config.services)) {
    service.env = attach(service.env);
    if (service.docker) service.docker.env = attach(service.docker.env);
    if (service.dockerModeOverride) service.dockerModeOverride.env = attach(service.dockerModeOverride.env);
    if (service.k8s) service.k8s.env = attach(service.k8s.env);
  }
}

/** `allowMissing` skips missing use_env files, for production: a fresh checkout lacks them and the platform injects the env. */
export async function loadBaseEnv(config: PortlerConfig, options: { allowMissing?: boolean; quiet?: boolean } = {}): Promise<EnvMap> {
  const env: EnvMap = {};

  for (const envFile of config.useEnv) {
    const filePath = path.resolve(config.projectDir, envFile);

    if (!(await pathExists(filePath))) {
      if (options.allowMissing) {
        if (!options.quiet) process.stderr.write(`[portler] env file "${envFile}" not found; skipping it\n`);
        continue;
      }
      throw new Error(
        `env file "${envFile}" listed in use_env was not found at ${filePath}. ` +
          `Create the file or remove it from use_env in ${path.basename(config.filePath)}.`,
      );
    }

    const text = await fs.readFile(filePath, 'utf8');
    Object.assign(env, parseDotEnv(text, envFile));
  }

  return env;
}

export function resolveServiceCwd(config: PortlerConfig, service: ServiceConfig): string {
  return path.resolve(config.projectDir, service.cwd);
}

/** Throws when a service's cwd is not a directory; spawning there would fail as `spawn /bin/sh ENOENT`, naming the shell. */
export function assertServiceCwd(config: PortlerConfig, service: ServiceConfig): void {
  const cwd = resolveServiceCwd(config, service);
  let isDirectory: boolean | undefined;
  try {
    isDirectory = statSync(cwd).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Only absence means "does not exist"; a permission or I/O error is reported as itself.
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw new Error(
        `service "${service.name}": cwd "${service.cwd}" resolves to ${cwd}, which cannot be checked: ${(error as Error).message}`,
      );
    }
    isDirectory = undefined;
  }
  if (isDirectory) return;
  // cwd is relative to the folder Portler runs in, which --file does not change.
  const configElsewhere = path.dirname(config.filePath) !== config.projectDir;
  throw new Error(
    `service "${service.name}": cwd "${service.cwd}" resolves to ${cwd}, which ${isDirectory === false ? 'is not a directory' : 'does not exist'}. ` +
      `cwd is relative to the project root (${config.projectDir})` +
      (configElsewhere ? `, the folder Portler runs in, not to the folder of ${config.filePath}` : '') +
      '.',
  );
}
