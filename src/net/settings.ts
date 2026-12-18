/**
 * Where Portler's downloads go and how: mirror rules, logins, CA files and the proxy. Three places set them: the
 * machine's admin policy, the environment and the user's own config (`~/.portler/config.yml` or PORTLER_CONFIG);
 * `networkLayers` holds their order. None of it is in portler.yml: a mirror is a fact about the network a machine is
 * in, not about the app, and the same project must work inside and outside that network. See docs/guide/mirrors.md
 * and docs/guide/admin-policy.md.
 */
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseYaml } from '../parse/yaml.ts';
import { globalStatePath } from '../ports/locations.ts';
import { isObject } from '../util/guards.ts';
import { beforeAdvice, UnknownConfigError } from '../update/hint.ts';
import { didYouMean } from '../util/suggest.ts';

/** A problem in the user's own config file: shown as it is, never as the install error of a project or service. */
export class UserConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserConfigError';
  }
}

export interface MirrorRule {
  from: string;
  to: string;
}

export interface Login {
  /** With `password`: HTTP basic auth. Without: `password` is a bearer token. */
  username?: string;
  password: string;
}

export interface UserNetwork {
  file?: string;
  urls: MirrorRule[];
  images: MirrorRule[];
  logins: Map<string, Login>;
  caCerts: string[];
  proxy: Record<string, string>;
}

const USER_KEYS = ['mirrors', 'logins', 'ca_certs', 'proxy'];
const MIRROR_KEYS = ['urls', 'images'];
const LOGIN_KEYS = ['username', 'password', 'password_env', 'token', 'token_env'];
const PROXY_KEYS: Record<string, string> = { https: 'https_proxy', http: 'http_proxy', no_proxy: 'no_proxy' };

function unknownKeys(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue;
    const suggestion = didYouMean(key, allowed);
    throw new UnknownConfigError(`${field}: unknown key "${key}"${suggestion}; use ${allowed.map((name) => `"${name}"`).join(', ')}`, { typo: suggestion !== '' });
  }
}

// A login in a mirror URL would show in messages and generated Dockerfiles; logins go in the user's config or netrc.
// Also without a scheme, and after any run of / or \\ (a URL parser reads a login there too): a plain rule's value can
// replace the middle of a URL.
function hasLogin(url: string): boolean {
  return /^\s*(?:[a-z][a-z0-9+.-]*:)?[/\\]*[^/\\?#]*@/i.test(url);
}

/** `urls:` rules: `from: to`, in the order written. */
export function normalizeRules(value: unknown, field: string): MirrorRule[] {
  if (value === undefined || value === null) return [];
  if (!isObject(value) || Array.isArray(value)) {
    throw new Error(`${field} must map upstream URLs to mirror URLs, such as "https://nodejs.org/dist/": "https://mirror.example.com/node/"`);
  }
  return Object.entries(value).map(([from, to]) => {
    if (typeof to !== 'string' || to.trim() === '' || from === '' || from === 'regex:') throw new Error(`${field}: the rule for "${from}" needs a URL as its value`);
    if (from.startsWith('regex:')) {
      try {
        ruleRegExp(from);
      } catch (error) {
        throw new Error(`${field}: "${from}" is not a regular expression: ${(error as Error).message}`);
      }
    }
    if (hasLogin(to)) throw new Error(`${field}: the mirror URL for "${from}" carries a login; put logins in ~/.portler/config.yml or ~/.netrc instead`);
    return { from, to };
  });
}

/** `images:` rules: an image name prefix (registry, or registry and path), ending in `/`, to the mirror's. */
// Docker reads a first part without a dot or a port, other than `localhost`, as a path on Docker Hub.
function namesRegistry(prefix: string): boolean {
  const first = prefix.slice(0, prefix.indexOf('/'));
  return first.includes('.') || first.includes(':') || first === 'localhost';
}

export function normalizeImageRules(value: unknown, field: string): MirrorRule[] {
  if (value === undefined || value === null) return [];
  if (!isObject(value) || Array.isArray(value)) {
    throw new Error(`${field} must map registries to mirrors, such as "docker.io/": "artifactory.example.com/docker-remote/"`);
  }
  // A registry, then path parts: what Docker takes before the image's own name.
  const prefix = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]+)?\/([a-z0-9._-]+\/)*$/;
  return Object.entries(value).map(([from, to]) => {
    if (!prefix.test(from) || !namesRegistry(from)) throw new Error(`${field}: "${from}" is not a registry with an optional path, ending in "/", such as "docker.io/" or "ghcr.io/acme/"`);
    // Images are matched by the name Docker pulls, where Docker Hub is always `docker.io/`.
    if (/^(index|registry-1)\.docker\.io\//.test(from)) throw new Error(`${field}: write "${from}" as "docker.io/${from.slice(from.indexOf('/') + 1)}"`);
    if (typeof to !== 'string' || !prefix.test(to)) {
      throw new Error(`${field}: the mirror for "${from}" must be a registry with an optional path, ending in "/", without a scheme or login, such as "artifactory.example.com/docker-remote/"`);
    }
    if (!namesRegistry(to)) {
      const registry = to.slice(0, to.indexOf('/'));
      throw new Error(`${field}: the mirror for "${from}" starts with "${registry}", which Docker would read as a path on Docker Hub; name the registry host with a dot or a port, such as "${registry}.example.com/" or "${registry}:5000/"`);
    }
    return { from, to };
  });
}

/** A `regex:` rule's pattern. Rust's `(?P<name>…)`, which mise also takes, is JavaScript's `(?<name>…)`. */
export function ruleRegExp(from: string, flags = ''): RegExp {
  return new RegExp(from.slice('regex:'.length).replace(/(?<!\\)\(\?P</g, '(?<'), flags);
}

/** A proxy variable's value as curl reads it: a bare `host:port` is an http proxy. Undefined when it is no URL. */
export function parseProxyUrl(value: string): URL | undefined {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`);
  } catch {
    return undefined;
  }
}

function stringField(value: Record<string, unknown>, key: string, field: string): string | undefined {
  const item = value[key];
  if (item === undefined || item === null) return undefined;
  if (typeof item !== 'string' || item === '') throw new Error(`${field}.${key} must be a non-empty string`);
  return item;
}

function readLogin(value: unknown, field: string, env: NodeJS.ProcessEnv): Login | undefined {
  if (!isObject(value) || Array.isArray(value)) throw new Error(`${field} must be a mapping with username and password, or a token`);
  unknownKeys(value, LOGIN_KEYS, field);
  const fromEnv = (key: string): string | undefined => {
    const name = stringField(value, key, field);
    if (name === undefined) return undefined;
    const found = env[name];
    // An unset variable leaves this login out, so the same config works where the token is not set.
    return found === undefined || found === '' ? '' : found;
  };
  const username = stringField(value, 'username', field);
  const password = stringField(value, 'password', field) ?? fromEnv('password_env');
  const token = stringField(value, 'token', field) ?? fromEnv('token_env');
  if ((password === undefined) === (token === undefined)) throw new Error(`${field} needs either username with password (or password_env), or token (or token_env)`);
  if (token !== undefined) {
    if (username !== undefined) throw new Error(`${field}: a token goes without a username; use password for basic auth`);
    return token === '' ? undefined : { password: token };
  }
  if (username === undefined || password === undefined) throw new Error(`${field}: password needs a username`);
  return password === '' ? undefined : { username, password };
}

function expandHome(file: string, base: string): string {
  if (file === '~' || file.startsWith('~/')) return path.join(os.homedir(), file.slice(2));
  return path.resolve(base, file);
}

/** The user's config file: PORTLER_CONFIG, or config.yml in the global Portler folder. */
export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.PORTLER_CONFIG?.trim() || globalStatePath('config.yml');
}

function emptyNetwork(file?: string): UserNetwork {
  return { ...(file === undefined ? {} : { file }), urls: [], images: [], logins: new Map(), caCerts: [], proxy: {} };
}

// The network keys of a user config or a policy's `network:`, read into `network`.
function readNetwork(root: Record<string, unknown>, network: UserNetwork, file: string, field: string, env: NodeJS.ProcessEnv): void {
  if (root.mirrors !== undefined && root.mirrors !== null) {
    if (!isObject(root.mirrors) || Array.isArray(root.mirrors)) throw new Error(`${field}mirrors must be a mapping`);
    unknownKeys(root.mirrors, MIRROR_KEYS, `${field}mirrors`);
    network.urls = normalizeRules(root.mirrors.urls, `${field}mirrors.urls`);
    network.images = normalizeImageRules(root.mirrors.images, `${field}mirrors.images`);
  }
  if (root.logins !== undefined && root.logins !== null) {
    if (!isObject(root.logins) || Array.isArray(root.logins)) throw new Error(`${field}logins must map host names to logins`);
    for (const [host, value] of Object.entries(root.logins)) {
      if (!/^[A-Za-z0-9.-]+$|^\[[0-9A-Fa-f:.]+\]$/.test(host)) throw new Error(`${field}logins: "${host}" is not a host name; write the host alone, without scheme, port or path`);
      const login = readLogin(value, `${field}logins.${host}`, env);
      if (login) network.logins.set(host.toLowerCase().replace(/^\[(.*)\]$/, '$1'), login);
    }
  }
  if (root.ca_certs !== undefined && root.ca_certs !== null) {
    const list = typeof root.ca_certs === 'string' ? [root.ca_certs] : root.ca_certs;
    if (!Array.isArray(list) || !list.every((item) => typeof item === 'string' && item !== '')) throw new Error(`${field}ca_certs must be a file or a list of files`);
    network.caCerts = (list as string[]).map((item) => expandHome(item, path.dirname(file)));
  }
  if (root.proxy !== undefined && root.proxy !== null) {
    if (!isObject(root.proxy) || Array.isArray(root.proxy)) throw new Error(`${field}proxy must be a mapping with https, http and no_proxy`);
    unknownKeys(root.proxy, Object.keys(PROXY_KEYS), `${field}proxy`);
    for (const [key, variable] of Object.entries(PROXY_KEYS)) {
      const value = root.proxy[key];
      if (value === undefined || value === null) continue;
      const text = Array.isArray(value) && key === 'no_proxy' && value.every((item) => typeof item === 'string') ? value.join(',') : value;
      if (typeof text !== 'string') throw new Error(`${field}proxy.${key} must be a string${key === 'no_proxy' ? ' or a list of hosts' : ''}`);
      network.proxy[variable] = text;
    }
  }
}

/** Reads the user's config file; an empty result when there is none. Throws on a file Portler cannot use. */
export function parseUserNetwork(text: string, file: string, env: NodeJS.ProcessEnv = process.env): UserNetwork {
  const root = parseYaml(text, file);
  unknownKeys(root, USER_KEYS, file);
  const network = emptyNetwork(file);
  readNetwork(root, network, file, `${file}: `, env);
  return network;
}

let userCache: { file: string; network: UserNetwork } | undefined;

/** The user's network settings, read once per process and file. */
export function userNetwork(env: NodeJS.ProcessEnv = process.env): UserNetwork {
  const file = userConfigPath(env);
  if (userCache?.file === file) return userCache.network;
  let text: string | undefined;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || env.PORTLER_CONFIG?.trim()) {
      throw new UserConfigError(`cannot read the user config ${file}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
    }
  }
  let network: UserNetwork;
  try {
    network = text === undefined ? emptyNetwork() : parseUserNetwork(text, file, env);
  } catch (error) {
    throw new UserConfigError(`the user config ${(error as Error).message}`);
  }
  userCache = { file, network };
  return network;
}

// ------------------------------------------------------------------------------------------------------ admin policy

/** A setting the policy can lock, so that no environment variable or user config overrides it. */
export type LockableSetting = 'mirrors' | 'proxy';
const LOCKABLE: readonly LockableSetting[] = ['mirrors', 'proxy'];
const POLICY_VERSION = 1;
const POLICY_KEYS = ['version', 'network', 'updates'];
const POLICY_NETWORK_KEYS = ['mirrors', 'ca_certs', 'proxy', 'locked'];
const POLICY_UPDATE_KEYS = ['check', 'self_update', 'message'];

export interface Policy {
  file: string;
  network: UserNetwork;
  locked: ReadonlySet<LockableSetting>;
  /** Unset where the policy says nothing: Portler's own default then holds. */
  updates: { check?: boolean; selfUpdate?: boolean; message?: string };
}

/** The admin's policy file for this machine. */
export function systemPolicyPath(): string {
  return process.platform === 'darwin' ? '/Library/Application Support/Portler/policy.yml' : '/etc/portler/policy.yml';
}

const POLICY_STOP = 'Portler does not run until the admin policy is fixed (ask whoever manages this machine)';

function policyError(file: string, problem: string): Error {
  return new Error(`the admin policy ${file} ${problem}; ${POLICY_STOP}`);
}

// Rights in a macOS access control list that let someone change a file or what a folder holds.
const ACL_WRITE = /\ballow\b.*\b(write|append|writeattr|writeextattr|writesecurity|chown|delete|delete_child|add_file|add_subdirectory)\b/;

/** On macOS, whether an access control list on one of `paths` lets anyone write, which the mode does not show. (On
 * Linux the group bits of the mode hold an ACL's mask, so the mode check covers it.) Fails closed. */
function macAclAllowsWrite(paths: string[]): boolean {
  if (process.platform !== 'darwin') return false;
  const listed = spawnSync('/bin/ls', ['-lde', ...paths], { encoding: 'utf8' });
  if (listed.status !== 0) return true;
  return listed.stdout.split('\n').some((line) => /^\s*\d+: /.test(line) && ACL_WRITE.test(line));
}

// The policy's text, once the file and its folder are found to belong to root (PORTLER_POLICY_FILE: root or this user)
// and to be writable only by their owner, so no other user can write a policy that this one then follows. Neither may be
// a symlink. The file is checked and read through one descriptor, so it cannot be swapped in between.
function readPolicyText(file: string, system: boolean): string {
  const me = process.getuid?.();
  const owners = system || me === undefined ? [0] : [0, me];
  const who = system ? 'root' : 'root or you';
  const unreadable = (error: unknown): Error => {
    const code = (error as NodeJS.ErrnoException).code;
    return policyError(file, code === 'ELOOP' ? 'is a symlink' : `cannot be read (${code ?? (error as Error).message})`);
  };
  let folder;
  try {
    folder = lstatSync(path.dirname(file));
  } catch (error) {
    throw unreadable(error);
  }
  if (!folder.isDirectory()) throw policyError(file, `is in ${path.dirname(file)}, which ${folder.isSymbolicLink() ? 'is a symlink' : 'is not a folder'}`);
  if (!owners.includes(folder.uid) || (folder.mode & 0o022) !== 0) throw policyError(file, `is in ${path.dirname(file)}, which must belong to ${who} and be writable only by its owner`);
  let fd: number;
  try {
    // O_NONBLOCK: a named pipe there would else hang the open; fstat below refuses it.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw unreadable(error);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw policyError(file, 'is not a plain file');
    if (!owners.includes(info.uid) || (info.mode & 0o022) !== 0) throw policyError(file, `must belong to ${who} and be writable only by its owner`);
    if (macAclAllowsWrite([path.dirname(file), file])) throw policyError(file, `or its folder has an access control list that lets others change it; remove it with "chmod -N"`);
    return readFileSync(fd, 'utf8');
  } catch (error) {
    throw (error as Error).message.startsWith('the admin policy') ? error : unreadable(error);
  } finally {
    closeSync(fd);
  }
}

function booleanField(value: Record<string, unknown>, key: string, field: string): boolean | undefined {
  const item = value[key];
  if (item === undefined || item === null) return undefined;
  if (typeof item !== 'boolean') throw new Error(`${field}.${key} must be true or false`);
  return item;
}

/**
 * A policy whose only problem is a `version` newer than this Portler reads. A few commands still run then, without
 * any of its settings, so a machine can get the Portler that reads it. Of its update settings, `updates.self_update`
 * and `updates.message` are read as version 1 writes them, so `portler update` never replaces the binary against them.
 */
export class NewerPolicyError extends Error {
  readonly file: string;
  /** `updates.self_update`: true when it is not there; `unreadable` when it, or `updates`, is not as version 1 writes it. */
  readonly selfUpdate: boolean | 'unreadable';
  readonly updateMessage: string | undefined;

  constructor(message: string, file: string, selfUpdate: boolean | 'unreadable', updateMessage: string | undefined) {
    super(message);
    this.file = file;
    this.selfUpdate = selfUpdate;
    this.updateMessage = updateMessage;
  }
}

// What a newer policy says about `portler update`, read only as far as version 1 writes it. New keys elsewhere are what
// a newer version is; in `updates`, which still counts, anything this Portler does not know (a new key, a typo, a
// null) makes self_update unreadable, so the update is refused rather than allowed by mistake.
function newerPolicyUpdates(root: Record<string, unknown>): { selfUpdate: boolean | 'unreadable'; message?: string } {
  if (!Object.hasOwn(root, 'updates')) return { selfUpdate: true };
  const updates = root.updates;
  if (!isObject(updates) || Array.isArray(updates) || Object.keys(updates).some((key) => !POLICY_UPDATE_KEYS.includes(key))) return { selfUpdate: 'unreadable' };
  const value = updates.self_update;
  const selfUpdate = !Object.hasOwn(updates, 'self_update') ? true : typeof value === 'boolean' ? value : 'unreadable';
  return typeof updates.message === 'string' && updates.message.trim() !== '' ? { selfUpdate, message: updates.message } : { selfUpdate };
}

let readingPolicy = false;

/** True while a policy's text is read: it has no answer yet, and asking `currentPolicy` for one would read the file again. */
export function policyIsBeingRead(): boolean {
  return readingPolicy;
}

/** Reads a policy's text. Throws on anything Portler does not know, so a policy never half applies. */
export function parsePolicy(text: string, file: string, env: NodeJS.ProcessEnv = process.env): Policy {
  const before = readingPolicy;
  readingPolicy = true;
  try {
    return policyOf(text, file, env);
  } finally {
    readingPolicy = before;
  }
}

function policyOf(text: string, file: string, env: NodeJS.ProcessEnv): Policy {
  const root = parseYaml(text, file);
  const version = root.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) throw new Error(`${file}: needs "version: ${POLICY_VERSION}"`);
  if (version > POLICY_VERSION) {
    const updates = newerPolicyUpdates(root);
    throw new NewerPolicyError(`${file}: is version ${version}, which needs a newer Portler (this one reads version ${POLICY_VERSION})`, file, updates.selfUpdate, updates.message);
  }
  unknownKeys(root, POLICY_KEYS, file);
  const network = emptyNetwork(file);
  const locked = new Set<LockableSetting>();
  if (root.network !== undefined && root.network !== null) {
    if (!isObject(root.network)) throw new Error(`${file}: network must be a mapping`);
    // Everyone can read the policy, so it holds no secret.
    if (root.network.logins !== undefined) throw new Error(`${file}: network.logins: a policy holds no logins, as every user can read it; put them in each user's ~/.portler/config.yml or ~/.netrc`);
    unknownKeys(root.network, POLICY_NETWORK_KEYS, `${file}: network`);
    readNetwork(root.network, network, file, `${file}: network.`, env);
    for (const [key, variable] of Object.entries(PROXY_KEYS)) {
      const value = network.proxy[variable]?.trim();
      if (key === 'no_proxy' || !value) continue;
      const url = parseProxyUrl(value);
      if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) throw new Error(`${file}: network.proxy.${key} must be an http or https URL`);
      if (url.username !== '' || url.password !== '') throw new Error(`${file}: network.proxy.${key} carries a login, which every user could read; put it in each user's HTTPS_PROXY or config`);
    }
    const lock = root.network.locked;
    if (lock !== undefined && lock !== null) {
      if (!Array.isArray(lock) || !lock.every((item): item is LockableSetting => LOCKABLE.includes(item as LockableSetting))) {
        const names = Array.isArray(lock) && lock.every((item) => typeof item === 'string');
        throw new (names ? UnknownConfigError : Error)(`${file}: network.locked must be a list of ${LOCKABLE.map((name) => `"${name}"`).join(', ')}`);
      }
      for (const item of lock) locked.add(item);
    }
  }
  const updates: Policy['updates'] = {};
  if (root.updates !== undefined && root.updates !== null) {
    if (!isObject(root.updates)) throw new Error(`${file}: updates must be a mapping`);
    unknownKeys(root.updates, POLICY_UPDATE_KEYS, `${file}: updates`);
    const check = booleanField(root.updates, 'check', `${file}: updates`);
    if (check !== undefined) updates.check = check;
    const selfUpdate = booleanField(root.updates, 'self_update', `${file}: updates`);
    if (selfUpdate !== undefined) updates.selfUpdate = selfUpdate;
    const message = stringField(root.updates, 'message', `${file}: updates`);
    if (message !== undefined) updates.message = message;
  }
  return { file, network, locked, updates };
}

let policyCache: { key: string; policy: Policy | undefined; newer?: NewerPolicyError; setAside?: boolean } | undefined;

/**
 * The machine's policy: the system file, or PORTLER_POLICY_FILE where there is none (so a user cannot set a real
 * policy aside); undefined when neither is there. Throws on a policy Portler cannot trust or read.
 */
export function currentPolicy(env: NodeJS.ProcessEnv = process.env): Policy | undefined {
  const value = env.PORTLER_POLICY_FILE?.trim();
  const override = value ? path.resolve(value) : undefined;
  const key = override ?? '';
  if (policyCache?.key === key) {
    if (policyCache.newer && !policyCache.setAside) throw policyCache.newer;
    return policyCache.policy;
  }
  const system = systemPolicyPath();
  let found: { file: string; system: boolean } | undefined;
  try {
    lstatSync(system);
    found = { file: system, system: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw policyError(system, `cannot be read (${(error as NodeJS.ErrnoException).code})`);
    if (override !== undefined) found = { file: override, system: false };
  }
  let policy: Policy | undefined;
  if (found) {
    const text = readPolicyText(found.file, found.system);
    try {
      policy = parsePolicy(text, found.file, env);
    } catch (error) {
      if (error instanceof NewerPolicyError) {
        const newer = new NewerPolicyError(`${error.message}; ${NEWER_STOP}`, error.file, error.selfUpdate, error.updateMessage);
        policyCache = { key, policy: undefined, newer };
        throw newer;
      }
      throw new Error(beforeAdvice((error as Error).message, (problem) => `${problem}; ${POLICY_STOP}`));
    }
  }
  policyCache = { key, policy };
  return policy;
}

const NEWER_STOP = 'update Portler to a version that reads it, or ask whoever manages this machine; until then only update, down, ps, logs and interactive run';

/**
 * Lets this process run without the policy `currentPolicy` found too new: from now on it reads as no policy at all
 * (no mirror, CA, proxy or update setting of it applies). Only for the commands that must work until Portler is
 * updated; `newerPolicy` then still tells `portler update` what the policy says about it.
 */
export function setNewerPolicyAside(): void {
  if (policyCache?.newer) policyCache.setAside = true;
}

/** The policy set aside by `setNewerPolicyAside`, if any. */
export function newerPolicy(): NewerPolicyError | undefined {
  return policyCache?.setAside ? policyCache.newer : undefined;
}

// ------------------------------------------------------------------------------------------------------- precedence

export type NetworkSource = 'policy (locked)' | 'environment' | 'user config' | 'policy';
export interface NetworkLayer<T> {
  source: NetworkSource;
  value: T;
  /** The user config or policy file it was read from; unset for the environment. */
  file?: string;
}

/**
 * The one place that orders the network settings, first first (docs/guide/admin-policy.md#precedence): a policy that
 * locks the setting, the environment, the user config, then the policy as a machine-wide default. Lists (mirror and
 * image rules, CA files) join in this order; a single value (the proxy) comes from the first layer that sets it.
 */
export function networkLayers<T>(setting: LockableSetting | 'ca_certs', fromEnv: T, pick: (network: UserNetwork) => T, env: NodeJS.ProcessEnv = process.env): NetworkLayer<T>[] {
  const policy = currentPolicy(env);
  const locked = policy !== undefined && setting !== 'ca_certs' && policy.locked.has(setting);
  const user = userNetwork(env);
  return [
    ...(policy && locked ? [{ source: 'policy (locked)' as const, value: pick(policy.network), file: policy.file }] : []),
    { source: 'environment', value: fromEnv },
    { source: 'user config', value: pick(user), ...(user.file === undefined ? {} : { file: user.file }) },
    ...(policy && !locked ? [{ source: 'policy' as const, value: pick(policy.network), file: policy.file }] : []),
  ];
}

/** Forgets the files read earlier, for tests. */
export function resetNetworkSettings(): void {
  userCache = undefined;
  policyCache = undefined;
}
