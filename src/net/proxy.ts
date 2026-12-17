/** The proxy for a download, from HTTPS_PROXY / HTTP_PROXY / NO_PROXY as curl reads them (lowercase first). */
import net from 'node:net';
import { networkLayers, parseProxyUrl, type NetworkLayer, type NetworkSource } from './settings.ts';

/** The lowercase spelling, else the uppercase one; an empty one counts as not set, as in curl. */
function variable(name: string, env: NodeJS.ProcessEnv): string | undefined {
  return env[name.toLowerCase()]?.trim() || env[name.toUpperCase()]?.trim() || undefined;
}

/** The spelling `variable` reads its value from, for messages. */
function spelling(name: string, env: NodeJS.ProcessEnv): string {
  return env[name.toLowerCase()]?.trim() ? name.toLowerCase() : name.toUpperCase();
}

/** Where each proxy proxyFor returned was set, so a message about it can say so. */
const proxySources = new WeakMap<URL, string>();

/** Where a proxy was set: the variable (`HTTPS_PROXY`), `proxy.https in ~/.portler/config.yml`, or the admin policy's key. */
export function proxySource(proxy: URL): string | undefined {
  return proxySources.get(proxy);
}

/** `host` with IPv6 brackets removed and lowercased. */
function bareHost(host: string): string {
  return host.replace(/^\[(.*)\]$/, '$1').toLowerCase();
}

function ipv4Number(address: string): number | undefined {
  if (net.isIPv4(address)) return address.split('.').reduce((value, part) => value * 256 + Number(part), 0);
  return undefined;
}

/** One NO_PROXY entry: `*`, a host or domain (covering its subdomains too, also with a leading `.`, as in curl;
 * `*.domain` only the subdomains), an IP, or an IPv4 CIDR range, each with an optional `:port`. */
function bypassedBy(entry: string, host: string, port: string): boolean {
  let pattern = entry.trim().toLowerCase();
  if (pattern === '') return false;
  if (pattern === '*') return true;
  // `[::1]:8080` and `host:8080` carry a port; a bare IPv6 address has more than one colon and none.
  const withPort = /^\[(.+)\](?::(\d+))?$/.exec(pattern) ?? (pattern.split(':').length === 2 ? /^(.+):(\d+)$/.exec(pattern) : null);
  if (withPort) {
    if (withPort[2] !== undefined && withPort[2] !== port) return false;
    pattern = withPort[1]!;
  }
  pattern = bareHost(pattern);
  const cidr = /^([\d.]+)\/(\d{1,2})$/.exec(pattern);
  if (cidr) {
    const base = ipv4Number(cidr[1]!);
    const address = ipv4Number(host);
    const bits = Number(cidr[2]);
    if (base === undefined || address === undefined || bits > 32) return false;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((base & mask) >>> 0) === ((address & mask) >>> 0);
  }
  if (net.isIP(pattern)) return pattern === host;
  const domain = pattern.replace(/^\*?\./, '');
  return (host === domain && !pattern.startsWith('*.')) || host.endsWith(`.${domain}`);
}

/** localhost, ::1 and 127.0.0.0/8: this machine's own addresses, which no proxy can reach. */
export function isLoopbackHost(hostname: string): boolean {
  const host = bareHost(hostname);
  return host === 'localhost' || host === '::1' || (net.isIPv4(host) && host.startsWith('127.'));
}

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

/**
 * The proxy to reach `url` through, or undefined for a direct connection. Loopback addresses are always direct, as
 * the proxy could not reach this machine's own servers. Throws on a proxy URL Portler cannot use.
 */
export function proxyFor(url: URL, env: NodeJS.ProcessEnv = proxyEnv()): URL | undefined {
  const host = bareHost(url.hostname);
  if (isLoopbackHost(host)) return undefined;
  const own = url.protocol === 'https:' ? 'https_proxy' : 'http_proxy';
  const name = variable(own, env) !== undefined ? own : 'all_proxy';
  const value = variable(name, env);
  if (value === undefined) return undefined;
  const source = proxyVariableSource(name, env);
  const port = url.port || DEFAULT_PORTS[url.protocol] || '';
  const noProxy = variable('no_proxy', env);
  if (noProxy !== undefined && noProxy.split(/[,\s]+/).some((entry) => bypassedBy(entry, host, port))) return undefined;
  const proxy = parseProxyUrl(value);
  if (!proxy) throw new Error(`the proxy from ${source} is not a URL`);
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw new Error(`Portler connects through http and https proxies, not ${proxy.protocol.slice(0, -1)} ones (the proxy from ${source})`);
  }
  proxySources.set(proxy, source);
  return proxy;
}

const PROXY_URLS = ['https_proxy', 'http_proxy', 'all_proxy'];
const PROXY_NAMES = [...PROXY_URLS, 'no_proxy'];

export interface ProxySetting {
  value: string;
  source: NetworkSource;
  /** Where it is written, for messages: the variable (`HTTPS_PROXY`), or the key and its file. */
  where: string;
}

// `proxy.https in ~/.portler/config.yml`, `network.proxy.https in the admin policy /etc/portler/policy.yml`.
function writtenAt(name: string, layer: NetworkLayer<Record<string, string>>, env: NodeJS.ProcessEnv): string {
  if (layer.source === 'environment') return spelling(name, env);
  const key = `proxy.${name === 'no_proxy' ? 'no_proxy' : name.replace(/_proxy$/, '')}`;
  if (layer.source === 'user config') return `${key} in ${layer.file ?? 'the user config'}`;
  return `network.${key} in the admin policy ${layer.file}`;
}

/**
 * Each proxy variable that is set, lowercase, and where it comes from. A policy that locks the proxy sets all of it,
 * NO_PROXY too, and nothing else counts. Otherwise each variable comes from the first layer of `networkLayers` that
 * sets it, so a later layer fills in the protocols an earlier one leaves out. ALL_PROXY (only the environment has it)
 * names a proxy for both protocols: later layers' https and http then count for neither, so they never override a
 * proxy an earlier layer picked.
 */
export function proxySettings(env: NodeJS.ProcessEnv = process.env): Record<string, ProxySetting> {
  const fromEnv: Record<string, string> = {};
  for (const name of PROXY_NAMES) {
    const value = variable(name, env);
    if (value !== undefined) fromEnv[name] = value;
  }
  const all = networkLayers('proxy', fromEnv, (network) => network.proxy, env);
  const layers = all[0]!.source === 'policy (locked)' ? [all[0]!] : all;
  const result: Record<string, ProxySetting> = {};
  let bothPicked = false;
  for (const layer of layers) {
    for (const name of PROXY_NAMES) {
      const value = layer.value[name]?.trim();
      if (!value || result[name] || (bothPicked && name !== 'no_proxy')) continue;
      result[name] = { value, source: layer.source, where: writtenAt(name, layer, env) };
    }
    if (layer.value.all_proxy?.trim()) bothPicked = true;
  }
  return result;
}

/** For each env proxyEnv made, where each of its proxy variables was set. */
const settingSources = new WeakMap<NodeJS.ProcessEnv, Record<string, string>>();

/** Where proxy variable `name` of an env from proxyEnv was set, for messages; else its spelling there. */
export function proxyVariableSource(name: string, env: NodeJS.ProcessEnv): string {
  return settingSources.get(env)?.[name.toLowerCase()] ?? spelling(name, env);
}

/** `env` with the proxy variables `proxySettings` picks in place of its own, each in both spellings: curl reads the
 * lowercase one first, mise (Rust's reqwest) the uppercase one, and both must see the same proxy. */
export function proxyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const name of PROXY_NAMES) {
    delete merged[name];
    delete merged[name.toUpperCase()];
  }
  const sources: Record<string, string> = {};
  for (const [name, setting] of Object.entries(proxySettings(env))) {
    merged[name] = setting.value;
    merged[name.toUpperCase()] = setting.value;
    sources[name] = setting.where;
  }
  settingSources.set(merged, sources);
  return merged;
}

/** The proxy URL for messages: host and port only, never a login. */
export function proxyLabel(proxy: URL): string {
  return `${proxy.protocol}//${proxy.host}`;
}

/** `Proxy-Authorization` for a proxy URL with a login. */
export function proxyAuthorization(proxy: URL): string | undefined {
  if (proxy.username === '' && proxy.password === '') return undefined;
  let credentials: string;
  try {
    credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  } catch {
    throw new Error(`the proxy login${proxySource(proxy) ? ` from ${proxySource(proxy)}` : ''} is not URL-encoded; write a "%" in it as %25`);
  }
  return `Basic ${Buffer.from(credentials).toString('base64')}`;
}
