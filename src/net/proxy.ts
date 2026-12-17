/** The proxy for a download, from HTTPS_PROXY / HTTP_PROXY / NO_PROXY as curl reads them (lowercase first). */
import net from 'node:net';
import { userNetwork } from './settings.ts';

/** The lowercase spelling, else the uppercase one; an empty one counts as not set, as in curl. */
function variable(name: string, env: NodeJS.ProcessEnv): string | undefined {
  return env[name.toLowerCase()]?.trim() || env[name.toUpperCase()]?.trim() || undefined;
}

/** The spelling `variable` reads its value from, for messages. */
function spelling(name: string, env: NodeJS.ProcessEnv): string {
  return env[name.toLowerCase()]?.trim() ? name.toLowerCase() : name.toUpperCase();
}

/** For each env proxyEnv made, the variables it took from the user config, with where they are written there. */
const configSources = new WeakMap<NodeJS.ProcessEnv, Record<string, string>>();
/** Where each proxy proxyFor returned was set, so a message about it can say so. */
const proxySources = new WeakMap<URL, string>();

/** Where a proxy was set: `proxy.https in ~/.portler/config.yml`, or the variable (`HTTPS_PROXY`). */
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
  const source = configSources.get(env)?.[name] ?? spelling(name, env);
  const port = url.port || DEFAULT_PORTS[url.protocol] || '';
  const noProxy = variable('no_proxy', env);
  if (noProxy !== undefined && noProxy.split(/[,\s]+/).some((entry) => bypassedBy(entry, host, port))) return undefined;
  let proxy: URL;
  try {
    // A bare `host:port` is an http proxy, as curl reads it.
    proxy = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`);
  } catch {
    throw new Error(`the proxy from ${source} is not a URL`);
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw new Error(`Portler connects through http and https proxies, not ${proxy.protocol.slice(0, -1)} ones (the proxy from ${source})`);
  }
  proxySources.set(proxy, source);
  return proxy;
}

/** The environment's proxy variables, and from the user config's `proxy:` each one the environment does not set, so the
 * environment wins per protocol. ALL_PROXY in the environment names a proxy for both protocols: the config's https and
 * http then count for neither, so the config never overrides a proxy the environment picked. */
export function proxyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const network = userNetwork(env);
  const configured = network.proxy;
  const merged: NodeJS.ProcessEnv = { ...env };
  const sources: Record<string, string> = {};
  configSources.set(merged, sources);
  const envHasAll = variable('all_proxy', env) !== undefined;
  for (const [name, value] of Object.entries(configured)) {
    if (variable(name, env) !== undefined || (name !== 'no_proxy' && envHasAll)) continue;
    merged[name] = value;
    sources[name] = `proxy.${name === 'no_proxy' ? 'no_proxy' : name.replace(/_proxy$/, '')} in ${network.file ?? 'the user config'}`;
    // An empty uppercase one counts as not set here, but a program that reads it first (mise) may not skip it.
    delete merged[name.toUpperCase()];
  }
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
