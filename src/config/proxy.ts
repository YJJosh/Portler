import { DEFAULT_HEALTHCHECK_INTERVAL_MS, DEFAULT_HEALTHCHECK_TIMEOUT_MS, PROXY_SERVICE_NAME } from '../constants.ts';
import { usesTcp } from '../ports/transport.ts';
import { isPort } from '../util/guards.ts';
import { UnknownConfigError } from '../update/hint.ts';
import { normalizeIpAddress } from '../util/ip.ts';
import { assertKnownKeys } from './keys.ts';
import { isObject, normalizeStringArray, optionalString } from './scalars.ts';
import type { PortlerConfig, ProxyConfig, ProxyRoute, ServiceConfig, UnknownMap } from '../types/index.ts';

export const PROXY_KEYS = ['allowedHosts', 'allowed_hosts', 'host', 'port', 'routes', 'trusted_proxies'];

function normalizeProxyPort(value: unknown): number | undefined {
  if (value === undefined || value === null || value === 'auto') return undefined;
  if (!isPort(value)) throw new (typeof value === 'string' ? UnknownConfigError : Error)('proxy.port must be "auto" or a port number');
  return value;
}

function normalizeRoutePrefix(rawPrefix: string): string {
  if (!rawPrefix.startsWith('/')) throw new Error(`proxy route "${rawPrefix}" must start with "/"`);
  if (rawPrefix !== '/' && rawPrefix.endsWith('/')) return rawPrefix.slice(0, -1);
  return rawPrefix;
}

/** Routes sorted longest prefix first. Throws for a route to an unknown service or one without a port, and for `clash`,
 * a service that generates the proxy's own PORTLER_PROXY_* names. */
export function normalizeProxyConfig(root: UnknownMap, services: Record<string, ServiceConfig>, clash?: string): ProxyConfig | undefined {
  const rawProxy = root.proxy;
  if (rawProxy === undefined || rawProxy === null) return undefined;
  if (!isObject(rawProxy)) throw new Error('proxy must be an object with routes');
  assertKnownKeys(rawProxy, PROXY_KEYS, 'proxy.');

  if (clash !== undefined) {
    throw new Error(`service name "${clash}" is reserved when a proxy block exists; rename the service`);
  }

  const rawRoutes = rawProxy.routes;
  if (!isObject(rawRoutes) || Object.keys(rawRoutes).length === 0) {
    throw new Error('proxy.routes must map at least one path prefix to a service, e.g. "/: web"');
  }

  const routes: ProxyRoute[] = [];
  const seenPrefixes = new Set<string>();

  for (const [rawPrefix, rawService] of Object.entries(rawRoutes)) {
    const serviceName = optionalString(rawService, `proxy.routes.${rawPrefix}`);
    if (!serviceName) throw new Error(`proxy.routes.${rawPrefix} must name a service`);

    const prefix = normalizeRoutePrefix(rawPrefix);
    if (seenPrefixes.has(prefix)) throw new Error(`proxy route "${prefix}" is defined twice`);
    seenPrefixes.add(prefix);

    const service = services[serviceName];
    if (!service) throw new Error(`proxy route "${prefix}" targets unknown service "${serviceName}"`);
    if (service.port === undefined) {
      throw new Error(`proxy route "${prefix}" targets service "${serviceName}" which has no port`);
    }
    if (!usesTcp(service)) {
      throw new Error(`proxy route "${prefix}" targets service "${serviceName}", whose port is UDP only; the proxy forwards HTTP over TCP`);
    }

    routes.push({ prefix, service: serviceName });
  }

  routes.sort((a, b) => b.prefix.length - a.prefix.length);

  const host = optionalString(rawProxy.host, 'proxy.host');
  if (host !== undefined && (!host || host.trim() !== host)) {
    throw new Error('proxy.host must be a non-empty bind address without surrounding whitespace');
  }
  const trustedProxies = rawProxy.trusted_proxies ?? [];
  if (!Array.isArray(trustedProxies) || !trustedProxies.every((ip) => typeof ip === 'string' && normalizeIpAddress(ip) !== undefined)) {
    throw new Error('proxy.trusted_proxies must be an array of exact IPv4 or IPv6 addresses (no hostnames, wildcards or CIDRs)');
  }

  return {
    host,
    trustedProxies: trustedProxies.map((ip) => normalizeIpAddress(ip)!),
    port: normalizeProxyPort(rawProxy.port),
    routes,
    allowedHosts: normalizeStringArray(rawProxy.allowed_hosts ?? rawProxy.allowedHosts, 'proxy.allowed_hosts'),
  };
}

/** The proxy as a service, so port allocation treats it like any other. */
export function proxyServiceConfig(config: PortlerConfig, proxy: ProxyConfig): ServiceConfig {
  return {
    name: PROXY_SERVICE_NAME,
    cwd: '.',
    port: proxy.port,
    portEnv: [],
    env: {},
    host: proxy.host ?? config.host,
    urlHost: config.share?.urlHost ?? config.urlHost,
    ...(config.share ? { localUrlHost: config.urlHost } : {}),
    protocol: config.protocol,
    preferDeclaredPort: proxy.port !== undefined,
    dependsOn: [],
    // Explicit: the default healthcheck needs a declared port, which `port: auto` lacks.
    healthcheck: {
      type: 'tcp',
      timeoutMs: DEFAULT_HEALTHCHECK_TIMEOUT_MS,
      intervalMs: DEFAULT_HEALTHCHECK_INTERVAL_MS,
    },
  };
}
