import { envEntrySecret, envEntryValue, isEnvSpec, mergeEnvMaps } from '../config/env-spec.ts';
import { checkoutId, k8sName } from '../config/naming.ts';
import { PROXY_SERVICE_NAME } from '../constants.ts';
import { urlHostForm } from '../share/tailnet.ts';
import { UnknownConfigError } from '../update/hint.ts';
import { didYouMean } from '../util/suggest.ts';
import type { Assignments, EnvMap, NeighbourProject, PortlerConfig, ServiceAssignment, ServiceConfig, UnknownMap } from '../types/index.ts';

/** Where the process reading a value runs (setup steps and healthcheck commands are 'host'); `address` depends on it. */
export type EnvViewer = 'host' | 'container' | 'cluster';

export interface ResolveOptions {
  /**
   * An env value (or build arg): `${}` and an unclosed `${a.b` are errors there, and `$${}` and `$${a.b` their text.
   * In a command they are passed on as written: a shell or a script may mean them (`/[${}]/`).
   */
  envValue?: boolean;
  /** Where the reader runs. Default: host. Without `config` every reader is treated as one on the host. */
  viewer?: EnvViewer;
  /** The service `self.*` stands for. */
  self?: string;
  /** The config the assignments belong to: needed for `address` outside the host and for exports. */
  config?: PortlerConfig;
  /** `${env.KEY}` in an export of `service`: the value (and secrecy) that service gets for KEY. Default: its config value. */
  exportEnv?: (service: string, key: string) => { value: string; secret: boolean } | undefined;
  /** Called when the value includes a secret, read through `${env.KEY}` in an export. */
  onSecret?: () => void;
  /** false while resolving the env an export reads: an export cannot read another export. */
  exports?: boolean;
  /** Internal: the export being resolved, as `service.name`. */
  exportOf?: string;
  /** An env value of a service or the project: the one place that may read a neighbour project. */
  neighbours?: boolean;
  /** resolveEnvMap leaves out a key whose value is missing now, and reports it here, instead of failing. */
  onMissingValue?: (key: string, error: MissingValueError) => void;
}

/** An export reads a value its service lacks, or (NeighbourValueError) a neighbour project has none to give. */
export class MissingValueError extends Error {}
export class NeighbourValueError extends MissingValueError {}

/** The name before the dot of `portler.checkout_id`; no service can have it. */
export const PORTLER_REFERENCE = 'portler';

/** Text that reads as a reference but names nothing known: it may be meant as the text itself. `newer`: it names a
 * property, which a newer Portler may know; `typo` when a close match was named. */
class UnknownReferenceError extends Error {
  newer?: { typo: boolean };
}

function unknownProperty(message: (suggestion: string) => string, property: string, known: Iterable<string>): UnknownReferenceError {
  const suggestion = didYouMean(property, known);
  const error = new UnknownReferenceError(message(suggestion));
  error.newer = { typo: suggestion !== '' };
  return error;
}

type ReferenceProperty =
  | 'url'
  | 'local_url'
  | 'localUrl'
  | 'port'
  | 'host'
  | 'url_host'
  | 'urlHost'
  | 'protocol'
  | 'desired_port'
  | 'desiredPort'
  | 'container'
  | 'container_name'
  | 'containerName'
  | 'image'
  | 'name'
  | 'address'
  | 'address_host'
  | 'address_port';

export const REFERENCE_PROPERTIES: ReadonlySet<string> = new Set<string>([
  'url',
  'local_url',
  'localUrl',
  'port',
  'host',
  'url_host',
  'urlHost',
  'protocol',
  'desired_port',
  'desiredPort',
  'container',
  'container_name',
  'containerName',
  'image',
  'name',
  'address',
  'address_host',
  'address_port',
]);

const PROPERTY_LIST = 'url, local_url, port, host, url_host, protocol, desired_port, container, image, name, address, address_host, address_port';

function isReferenceProperty(property: string): property is ReferenceProperty {
  return REFERENCE_PROPERTIES.has(property);
}

// KEY and CERT only as whole words (SSH_KEY, not MONKEY). Over-masking is the safe
// direction; --reveal shows the value.
const SECRET_KEY = /(SECRET|TOKEN|PASS|PWD|PRIVATE|CREDENTIAL|APIKEY|SALT|(^|_)(KEYS?|CERT)(_|$))/i;

/** Whether a key's value is hidden when printed: `secret:` on its entry decides, else its name. */
export function isSecretEnvKey(key: string, entry?: unknown): boolean {
  return envEntrySecret(entry) ?? SECRET_KEY.test(key);
}

/** The URL this machine itself reaches the service on: `url` unless the port is shared. */
export function localUrl(assignment: ServiceAssignment): string {
  if (assignment.localUrlHost === undefined) return assignment.url;
  return `${assignment.protocol}://${urlHostForm(assignment.localUrlHost)}:${assignment.port}`;
}

/** Where a service of this config runs, as a reader of env values. */
export function serviceViewer(config: PortlerConfig, service: ServiceConfig): EnvViewer {
  if (config.runMode === 'k8s') return 'cluster';
  return service.docker ? 'container' : 'host';
}

function assignmentValue(assignment: ServiceAssignment, property: Exclude<ReferenceProperty, 'address' | 'address_host' | 'address_port'>): string {
  switch (property) {
    case 'url':
      return assignment.url;
    case 'local_url':
    case 'localUrl':
      return localUrl(assignment);
    case 'port':
      return String(assignment.port);
    case 'host':
      return assignment.host;
    case 'url_host':
    case 'urlHost':
      return assignment.urlHost;
    case 'protocol':
      return assignment.protocol;
    case 'desired_port':
    case 'desiredPort':
      return assignment.desiredPort === undefined ? '' : String(assignment.desiredPort);
    case 'container':
    case 'container_name':
    case 'containerName':
      return assignment.containerName ?? '';
    case 'image':
      return assignment.image ?? '';
    case 'name':
      return assignment.name;
  }
}

function parseReference(reference: string): { serviceName: string; property: string } {
  const match = /^(?<service>[A-Za-z0-9_-]+)\.(?<property>[A-Za-z0-9_]+)$/.exec(reference);
  const serviceName = match?.groups?.service;
  const property = match?.groups?.property;

  if (!serviceName || !property) throw new Error(`invalid service reference "${reference}"`);
  return { serviceName, property };
}

function missingAssignment(reference: string, serviceName: string, assignments: Assignments, config: PortlerConfig | undefined): Error {
  if (serviceName === PROXY_SERVICE_NAME && config?.proxy !== undefined) {
    return new Error(
      `cannot resolve "${reference}": only "portler up" starts the proxy, so it has no address here. ` +
        'Give the public address yourself: for an env key, set it under prod.env and use --prod, or mark it "required: prod" so the deployment supplies it.',
    );
  }
  // A service of this config is meant as one: its reference is no text to keep.
  return new (serviceOf(config, serviceName) !== undefined ? Error : UnknownReferenceError)(
    `cannot resolve "${reference}": service "${serviceName}" has no assigned port` +
      `${didYouMean(serviceName, Object.keys(assignments))}. ` +
      'Check that the service exists in portler.yml and declares a "port".',
  );
}

// Own keys only: a reference such as `${toString.port}` or a value `constructor.js` must not reach Object.prototype.
function serviceOf(config: PortlerConfig | undefined, name: string): ServiceConfig | undefined {
  return config && Object.hasOwn(config.services, name) ? config.services[name] : undefined;
}

function assignmentOf(assignments: Assignments, name: string): ServiceAssignment | undefined {
  return Object.hasOwn(assignments, name) ? assignments[name] : undefined;
}

function addressOf(reference: string, serviceName: string, assignments: Assignments, options: ResolveOptions): { host: string; port: number } {
  const config = options.config;
  const viewer = config ? options.viewer ?? 'host' : 'host';
  const service = serviceOf(config, serviceName);
  if (viewer === 'cluster' || (viewer === 'container' && service?.docker)) {
    if (!service) throw missingAssignment(reference, serviceName, assignments, options.config);
    if (service.port === undefined) {
      throw new Error(`cannot resolve "${reference}": service "${serviceName}" declares no port, so nothing can reach it`);
    }
    return { host: viewer === 'cluster' ? k8sName(serviceName) : serviceName, port: service.port };
  }
  const assignment = assignmentOf(assignments, serviceName);
  if (!assignment) throw missingAssignment(reference, serviceName, assignments, options.config);
  return { host: viewer === 'container' ? 'host.docker.internal' : (assignment.localUrlHost ?? assignment.urlHost), port: assignment.port };
}

function propertyValue(reference: string, serviceName: string, property: ReferenceProperty, assignments: Assignments, options: ResolveOptions): string {
  if (property === 'address' || property === 'address_host' || property === 'address_port') {
    const { host, port } = addressOf(reference, serviceName, assignments, options);
    if (property === 'address_host') return host;
    if (property === 'address_port') return String(port);
    return `${host.includes(':') ? `[${host}]` : host}:${port}`;
  }
  // A service's name needs no port.
  if (property === 'name' && serviceOf(options.config, serviceName)) return serviceName;
  const assignment = assignmentOf(assignments, serviceName);
  if (!assignment) throw missingAssignment(reference, serviceName, assignments, options.config);
  return assignmentValue(assignment, property);
}

// The value from portler.yml alone, without the shell or use_env files.
function configEnvValue(config: PortlerConfig, serviceName: string, key: string, assignments: Assignments, options: ResolveOptions) {
  const service = config.services[serviceName]!;
  const merged = mergeEnvMaps(config.env, service.env);
  if (!Object.hasOwn(merged, key)) return undefined;
  const entry = envEntryValue(merged[key]);
  if (entry === undefined) return undefined;
  const value = resolveEnvValue(entry.value, assignments, {
    envValue: true,
    config,
    viewer: serviceViewer(config, service),
    self: serviceName,
    exports: false,
  });
  return { value, secret: isSecretEnvKey(key, merged[key]) };
}

function exporterInContainer({ config }: ResolveOptions, exporter: string): boolean {
  const service = config?.services[exporter];
  return config !== undefined && service !== undefined && serviceViewer(config, service) !== 'host';
}

function exportEnvValue(reference: string, key: string, assignments: Assignments, options: ResolveOptions): string {
  if (options.exportOf === undefined) {
    throw new UnknownReferenceError(`"${reference}" only works inside a service's exports, where it reads that service's own env`);
  }
  const exporter = options.exportOf.split('.', 1)[0]!;
  const found = options.exportEnv
    ? options.exportEnv(exporter, key)
    : options.config
      ? configEnvValue(options.config, exporter, key, assignments, options)
      : undefined;
  if (found === undefined) {
    throw new MissingValueError(`export "${options.exportOf}" reads env.${key}, but service "${exporter}" has no env value for ${key}; supply ${key} through your shell, the platform environment or a use_env file${exporterInContainer(options, exporter) ? `, and name it in the env of "${exporter}": a container gets only the variables portler.yml names for it` : ''}`);
  }
  if (found.secret) options.onSecret?.();
  return found.value;
}

const PORTLER_PROPERTIES = ['checkout_id'];

/** `portler.<property>`: a value of the project itself rather than of a service. */
function portlerValue(reference: string, property: string, options: ResolveOptions): string {
  if (property !== 'checkout_id') {
    throw unknownProperty((suggestion) => `unknown property "${property}" in "${reference}"${suggestion}. Valid properties of portler: ${PORTLER_PROPERTIES.join(', ')}.`, property, PORTLER_PROPERTIES);
  }
  if (!options.config) throw new Error(`cannot resolve "${reference}" without the project's portler.yml`);
  return checkoutId(options.config);
}

/** What a neighbour's service gives: its address. The rest names containers, or means nothing outside its project. */
const NEIGHBOUR_PROPERTIES = ['url', 'local_url', 'port', 'host', 'url_host', 'protocol', 'address', 'address_host', 'address_port'];

function neighbourOf(config: PortlerConfig | undefined, name: string): NeighbourProject | undefined {
  return config?.projects && Object.hasOwn(config.projects, name) ? config.projects[name] : undefined;
}

/** `project:service.property`, a value of a neighbour project under `projects:`. */
function neighbourValue(reference: string, options: ResolveOptions): string {
  const [project, own] = reference.split(':') as [string, string];
  const { serviceName, property } = parseReference(own);
  const neighbour = neighbourOf(options.config, project);
  if (!neighbour) {
    throw new UnknownReferenceError(
      `cannot resolve "${reference}": "projects:" in portler.yml has no project "${project}"${didYouMean(project, Object.keys(options.config?.projects ?? {}))}.`,
    );
  }
  if (!options.neighbours) {
    throw new Error(`cannot resolve "${reference}" here: a value of another project works only in an env value. Give a key under "env:" this value and use that key here.`);
  }
  if (!NEIGHBOUR_PROPERTIES.includes(property) || !isReferenceProperty(property)) {
    throw unknownProperty(
      (suggestion) => `cannot read "${property}" in "${reference}"${suggestion}. A service of another project gives only its address: ${NEIGHBOUR_PROPERTIES.join(', ')}.`,
      property,
      NEIGHBOUR_PROPERTIES,
    );
  }
  const instead = 'Supply the value through the environment or a use_env file.';
  if (options.viewer === 'cluster') {
    throw new NeighbourValueError(`cannot resolve "${reference}": it is an address on this machine, which a pod cannot reach. ${instead}`);
  }
  if (!neighbour.service) throw new NeighbourValueError(`cannot resolve "${reference}": this command does not read other projects. ${instead}`);
  let assignment: ServiceAssignment;
  try {
    assignment = neighbour.service(serviceName);
  } catch (error) {
    const message = `cannot resolve "${reference}": ${(error as Error).message}`;
    throw error instanceof MissingValueError ? new NeighbourValueError(message) : new Error(message);
  }
  // Without this project's services: one of the same name is another service.
  return propertyValue(reference, serviceName, property, { [serviceName]: assignment }, { ...options, config: { ...options.config!, services: {} } });
}

/** Whether `${prefix:a.b}` is meant for Portler, not another tool's placeholder like `${HOST:example.com}`. In a file with
 * `projects:` an address property is, so that a project missing there is an error. */
function isNeighbourReference(reference: string, config: PortlerConfig | undefined): boolean {
  const [project, own] = reference.split(':') as [string, string];
  return neighbourOf(config, project) !== undefined ||
    (config?.projects !== undefined && NEIGHBOUR_PROPERTIES.includes(own.split('.')[1]!));
}

/** Whether an env entry reads a neighbour project: a development address, which no deployment may get. */
export function readsNeighbour(config: PortlerConfig, entry: unknown): boolean {
  const written = isEnvSpec(entry) ? entry.value ?? entry.default : entry;
  return typeof written === 'string' &&
    [...written.matchAll(REFERENCE)].some(([, escape, body]) => !escape && body!.includes(':') && neighbourOf(config, body!.split(':')[0]!) !== undefined);
}

function resolveReference(reference: string, assignments: Assignments, options: ResolveOptions): string {
  if (reference.includes(':')) return neighbourValue(reference, options);
  const { serviceName: written, property } = parseReference(reference);
  if (written === 'env') return exportEnvValue(reference, property, assignments, options);
  if (written === PORTLER_REFERENCE) return portlerValue(reference, property, options);
  if (written === 'self' && options.self === undefined) {
    throw new Error(`cannot resolve "${reference}": "self" only works in a service's own env, healthcheck, setup or exports`);
  }
  const serviceName = written === 'self' ? options.self! : written;

  if (isReferenceProperty(property)) return propertyValue(reference, serviceName, property, assignments, options);

  const exports = serviceOf(options.config, serviceName)?.exports;
  if (exports && Object.hasOwn(exports, property)) {
    const name = `${serviceName}.${property}`;
    if (options.exportOf !== undefined) throw new Error(`export "${options.exportOf}" cannot use another export ("${name}")`);
    if (options.exports === false) {
      throw new Error(`cannot resolve "${reference}": an export cannot read an env value that uses an export ("${name}")`);
    }
    try {
      return resolveEnvValue(exports[property], assignments, { ...options, envValue: true, neighbours: false, self: serviceName, exportOf: name });
    } catch (error) {
      const message = `in export "${name}": ${(error as Error).message}`;
      if (!(error instanceof MissingValueError)) throw new Error(message);
      error.message = message;
      throw error;
    }
  }

  const config = options.config;
  if (config && !serviceOf(config, serviceName) && !(serviceName === PROXY_SERVICE_NAME && config.proxy)) {
    throw new UnknownReferenceError(`cannot resolve "${reference}": service "${serviceName}" does not exist${didYouMean(serviceName, [...Object.keys(config.services), PORTLER_REFERENCE])}.`);
  }
  const exportNames = exports ? Object.keys(exports) : [];
  throw unknownProperty(
    (suggestion) =>
      `unknown property "${property}" in service reference "${reference}"${suggestion}. ` +
      `Valid properties: ${PROPERTY_LIST}${exportNames.length > 0 ? `; exports of ${serviceName}: ${exportNames.join(', ')}` : ''}.`,
    property,
    [...REFERENCE_PROPERTIES, ...exportNames],
  );
}

function isBareReference(serviceName: string, property: string, assignments: Assignments, options: ResolveOptions): boolean {
  if (serviceName === 'env') return options.exportOf !== undefined;
  // A typo of checkout_id, or a service property, is a mistake to name, not text such as `portler.example`.
  if (serviceName === PORTLER_REFERENCE) return PORTLER_PROPERTIES.includes(property) || isReferenceProperty(property) || didYouMean(property, PORTLER_PROPERTIES) !== '';
  if (serviceName === 'self' || isReferenceProperty(property) || assignmentOf(assignments, serviceName)) return true;
  // `portlr.checkout_id` is a typo; `stripe.checkout_id` is text.
  if (PORTLER_PROPERTIES.includes(property) && didYouMean(serviceName, [PORTLER_REFERENCE]) !== '') return true;
  const exports = serviceOf(options.config, serviceName)?.exports;
  return exports !== undefined && Object.hasOwn(exports, property);
}

export function resolveEnvValue(value: unknown, assignments: Assignments, options: ResolveOptions = {}): string {
  if (isEnvSpec(value)) return resolveEnvValue(envEntryValue(value)?.value, assignments, options);
  if (value === undefined || value === null) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string') return JSON.stringify(value);

  // A bare `a.b` (example.com) stays literal unless the property is known or the service
  // is assigned, so a typo in only one half (backnd.port) is an error, not a literal.
  const exactReference = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_]+$/.exec(value);
  if (exactReference) {
    const { serviceName, property } = parseReference(value);
    if (isBareReference(serviceName, property, assignments, options)) {
      return orSayHowToKeepText(() => resolveReference(value, assignments, options),
        ` A value that is exactly "${value}" is read as a reference; portler.yml cannot hold it as text (an env value can come from a use_env file or your shell instead).`);
    }
  }

  let text = value;
  if (options.envValue) {
    assertNoBrokenReference(value, options.config);
    text = value.replaceAll(BROKEN_NEIGHBOUR_REFERENCE, (full, escape: string, project: string) => (escape && neighbourOf(options.config, project) ? full.slice(1) : full));
  }
  return text.replaceAll(options.envValue ? ENV_VALUE_REFERENCE : REFERENCE, (full, escape: string, body: string) => {
    if (body.includes(':') && !isNeighbourReference(body.slice(0, -1), options.config)) return full;
    // `$${a.b}` is the text `${a.b}`, and so on for the broken forms assertNoBrokenReference allows escaped.
    if (escape) return full.slice(1);
    const reference = body.slice(0, -1);
    return orSayHowToKeepText(() => resolveReference(reference, assignments, options), ` If you mean the text "\${${reference}}" itself, write "$\${${reference}}".`);
  });
}

// No `-` after the colon: `${VAR:-a.b}` is a shell default.
const WHOLE_REFERENCE = String.raw`(?:[A-Za-z0-9_-]+:(?!-))?[A-Za-z0-9_-]+\.[A-Za-z0-9_]+\}`;
/** `${a.b}` or `${project:a.b}`, or `$${a.b}` for its text. */
const REFERENCE = new RegExp(String.raw`(\$?)\$\{(${WHOLE_REFERENCE})`, 'g');
/** `${}`, and `${a.b` with no `}` before the next `$`: they look like references but name none. */
const BROKEN_REFERENCE = String.raw`\}|[A-Za-z0-9_-]+\.[A-Za-z0-9_]*(?![A-Za-z0-9_.}])(?![^}$]*\})`;
/** REFERENCE plus the broken forms, so that `$${}` and `$${a.b` give their text. */
const ENV_VALUE_REFERENCE = new RegExp(String.raw`(\$?)\$\{(${BROKEN_REFERENCE}|${WHOLE_REFERENCE})`, 'g');
/** `${project:` followed by anything but `service.property}` or a shell's `:-`, `:+`, `:?` or `:=`. */
const BROKEN_NEIGHBOUR_REFERENCE = /(\$?)\$\{([A-Za-z0-9_-]+):(?![-+?=]|[A-Za-z0-9_-]+\.[A-Za-z0-9_]+\})[^}$]*\}?/g;

/** Says what is wrong with a broken reference in an env value, instead of passing it on as text. */
function assertNoBrokenReference(value: string, config: PortlerConfig | undefined): void {
  for (const [text, escape, project] of value.matchAll(BROKEN_NEIGHBOUR_REFERENCE)) {
    if (escape || !neighbourOf(config, project!)) continue;
    throw new Error(`"${text}" names no value of project "${project}"; write a service and property, like \${${project}:server.url}. If you mean the text "${text}" itself, write "$${text}".`);
  }
  for (const match of value.matchAll(new RegExp(String.raw`(\$?)\$\{(${BROKEN_REFERENCE})`, 'g'))) {
    if (match[1]) continue;
    const body = match[2]!;
    const text = `\${${body}`;
    const keep = `If you mean the text "${text}" itself, write "$${text}".`;
    throw new Error(
      body === '}'
        ? `"\${}" names no reference; write a service and property, like \${web.port}. ${keep}`
        : body.endsWith('.')
          ? `"${text}" names no property; write one and a closing "}", like \${${body}port}. ${keep}`
          : `"${text}" has no closing "}"; write \${${body}}. ${keep}`,
    );
  }
}

// Only where the error starts: an export's own text is resolved by a nested call, which gives its own hint.
function orSayHowToKeepText(resolve: () => string, hint: string): string {
  try {
    return resolve();
  } catch (error) {
    if (error instanceof UnknownReferenceError) throw error.newer ? new UnknownConfigError(`${error.message}${hint}`, error.newer) : new Error(`${error.message}${hint}`);
    throw error;
  }
}

/** A shell command with its references resolved, and the env it needs on top of its own. */
export interface ShellCommand {
  command: string;
  env: EnvMap;
}

/** resolveEnvValue for a command run through `sh -c`: see shellCommandOf. */
export function resolveShellCommand(value: string, assignments: Assignments, options: ResolveOptions = {}): ShellCommand {
  return shellCommandOf(resolveEnvValue(value, assignments, options), value);
}

/**
 * Runs `resolved` with its values out of the `sh -c` command line, which `ps` shows every local user: the text goes in
 * the env, and the shell takes it out of there and evals it, so it means the same as if it were the command itself.
 * A command whose references resolved to nothing new runs as written.
 */
export function shellCommandOf(resolved: string, written: string): ShellCommand {
  if (resolved === written) return { command: written, env: {} };
  return { command: '__portler_command=$PORTLER_COMMAND; unset PORTLER_COMMAND; eval "unset __portler_command; $__portler_command"', env: { PORTLER_COMMAND: resolved } };
}

/**
 * Keys in `skip` are validated but not resolved or returned, so a value that never applies cannot fail on a dangling reference.
 * Entries without a value are left out; `secrets` collects keys whose value read a secret through an export.
 */
export function resolveEnvMap(
  env: UnknownMap,
  assignments: Assignments,
  skip?: ReadonlySet<string>,
  options: ResolveOptions = {},
  secrets?: Set<string>,
): EnvMap {
  const output: EnvMap = {};

  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`invalid env key "${key}" (keys must start with a letter or "_" and contain only letters, digits, and "_")`);
    }
    if (skip?.has(key)) continue;
    const entry = envEntryValue(value);
    if (entry === undefined) continue;
    try {
      output[key] = resolveEnvValue(entry.value, assignments, { ...options, envValue: true, neighbours: true, ...(secrets ? { onSecret: () => secrets.add(key) } : {}) });
    } catch (error) {
      if (!(error instanceof MissingValueError) || !options.onMissingValue) throw error;
      options.onMissingValue(key, error);
    }
  }

  return output;
}
