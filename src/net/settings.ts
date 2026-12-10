/**
 * Where Portler's downloads go and how: mirror rules, logins, CA files and the proxy. Two places set them, first one
 * wins: the environment and the user's own config (`~/.portler/config.yml` or PORTLER_CONFIG). None of it is in
 * portler.yml: a mirror is a fact about the network a machine is in, not about the app, and the same project must
 * work inside and outside that network. See docs/guide/mirrors.md.
 */
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseYaml } from '../parse/yaml.ts';
import { globalPortlerDir } from '../ports/locations.ts';
import { isObject } from '../util/guards.ts';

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
    if (!allowed.includes(key)) throw new Error(`${field}: unknown key "${key}"; use ${allowed.map((name) => `"${name}"`).join(', ')}`);
  }
}

// A login in a mirror URL would show in messages and generated Dockerfiles; logins go in the user's config or netrc.
function hasLogin(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url);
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
  return env.PORTLER_CONFIG?.trim() || path.join(globalPortlerDir(), 'config.yml');
}

/** Reads the user's config file; an empty result when there is none. Throws on a file Portler cannot use. */
export function parseUserNetwork(text: string, file: string, env: NodeJS.ProcessEnv = process.env): UserNetwork {
  const root = parseYaml(text, file);
  unknownKeys(root, USER_KEYS, file);
  const network: UserNetwork = { file, urls: [], images: [], logins: new Map(), caCerts: [], proxy: {} };
  if (root.mirrors !== undefined && root.mirrors !== null) {
    if (!isObject(root.mirrors) || Array.isArray(root.mirrors)) throw new Error(`${file}: mirrors must be a mapping`);
    unknownKeys(root.mirrors, MIRROR_KEYS, `${file}: mirrors`);
    network.urls = normalizeRules(root.mirrors.urls, `${file}: mirrors.urls`);
    network.images = normalizeImageRules(root.mirrors.images, `${file}: mirrors.images`);
  }
  if (root.logins !== undefined && root.logins !== null) {
    if (!isObject(root.logins) || Array.isArray(root.logins)) throw new Error(`${file}: logins must map host names to logins`);
    for (const [host, value] of Object.entries(root.logins)) {
      if (!/^[A-Za-z0-9.-]+$|^\[[0-9A-Fa-f:.]+\]$/.test(host)) throw new Error(`${file}: logins: "${host}" is not a host name; write the host alone, without scheme, port or path`);
      const login = readLogin(value, `${file}: logins.${host}`, env);
      if (login) network.logins.set(host.toLowerCase().replace(/^\[(.*)\]$/, '$1'), login);
    }
  }
  if (root.ca_certs !== undefined && root.ca_certs !== null) {
    const list = typeof root.ca_certs === 'string' ? [root.ca_certs] : root.ca_certs;
    if (!Array.isArray(list) || !list.every((item) => typeof item === 'string' && item !== '')) throw new Error(`${file}: ca_certs must be a file or a list of files`);
    network.caCerts = (list as string[]).map((item) => expandHome(item, path.dirname(file)));
  }
  if (root.proxy !== undefined && root.proxy !== null) {
    if (!isObject(root.proxy) || Array.isArray(root.proxy)) throw new Error(`${file}: proxy must be a mapping with https, http and no_proxy`);
    unknownKeys(root.proxy, Object.keys(PROXY_KEYS), `${file}: proxy`);
    for (const [key, variable] of Object.entries(PROXY_KEYS)) {
      const value = root.proxy[key];
      if (value === undefined || value === null) continue;
      const text = Array.isArray(value) && key === 'no_proxy' && value.every((item) => typeof item === 'string') ? value.join(',') : value;
      if (typeof text !== 'string') throw new Error(`${file}: proxy.${key} must be a string${key === 'no_proxy' ? ' or a list of hosts' : ''}`);
      network.proxy[variable] = text;
    }
  }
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
      throw new Error(`cannot read ${file}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
    }
  }
  const network = text === undefined ? { urls: [], images: [], logins: new Map(), caCerts: [], proxy: {} } : parseUserNetwork(text, file, env);
  userCache = { file, network };
  return network;
}

/** Forgets the files read earlier, for tests. */
export function resetNetworkSettings(): void {
  userCache = undefined;
}
