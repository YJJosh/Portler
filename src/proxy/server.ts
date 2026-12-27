import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { pipeline } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isObject, isPort, isString } from '../util/guards.ts';
import { normalizeIpAddress } from '../util/ip.ts';
import { isTailnetAddress } from '../share/tailnet.ts';
import type { FindBackend } from './backends.ts';

export interface ProxyTarget {
  /** Normalized route prefix ('/' or '/api' — no trailing slash otherwise). */
  prefix: string;
  /** Service name, used in 502 messages. */
  service: string;
  host: string;
  port: number;
  /** A `share: false` service: the shared listeners refuse this route. */
  local?: true;
}

/** The daemon's one IPC message to `up`: every listener is bound. */
export const PROXY_LISTENING = 'listening';

export interface ProxyServerOptions {
  host: string;
  port: number;
  /** Sorted longest-prefix-first; the first match wins. */
  routes: ProxyTarget[];
  /** Hostnames (no port) the proxy answers for besides loopback names; see isAllowedHost. */
  allowedHosts: string[];
  /** Exact peer IP allowlist; loopback is not implicitly trusted. */
  trustedProxies: string[];
  /** `--share`: more addresses to listen on, besides `host`. */
  shareAddresses?: string[];
  /** `--share`: a connection to one of these local addresses is a shared one, whichever listener took it. */
  sharedAddresses?: string[];
  /** Refuse peers outside the tailnet on shared connections. */
  tailnetOnly?: boolean;
  /** Take route ports from this project's state.json as it changes; see followAssignments. */
  follow?: FollowedState;
  /** Started by `up -d`: no `up` waits on it, so it stops by itself once the project folder is gone. */
  detached?: boolean;
}

export interface FollowedState {
  stateFile: string;
  project: string;
  /** The proxy shares its port (`--share`): a route is local-only when its service is not shared. */
  shared: boolean;
}

function isProxyTarget(value: unknown): value is ProxyTarget {
  return (
    isObject(value) && isString(value.prefix) && isString(value.service) && isString(value.host) && isPort(value.port) &&
    (value.local === undefined || value.local === true)
  );
}

export function isProxyServerOptions(value: unknown): value is ProxyServerOptions {
  return (
    isObject(value) &&
    isString(value.host) &&
    isPort(value.port) &&
    Array.isArray(value.routes) &&
    value.routes.length > 0 &&
    value.routes.every(isProxyTarget) &&
    Array.isArray(value.allowedHosts) &&
    value.allowedHosts.every(isString) &&
    Array.isArray(value.trustedProxies) &&
    value.trustedProxies.every((ip) => isString(ip) && normalizeIpAddress(ip) !== undefined) &&
    (value.shareAddresses === undefined ||
      (Array.isArray(value.shareAddresses) && value.shareAddresses.every((ip) => isString(ip) && normalizeIpAddress(ip) !== undefined))) &&
    (value.sharedAddresses === undefined ||
      (Array.isArray(value.sharedAddresses) && value.sharedAddresses.every((ip) => isString(ip) && normalizeIpAddress(ip) !== undefined))) &&
    (value.tailnetOnly === undefined || typeof value.tailnetOnly === 'boolean') &&
    (value.follow === undefined ||
      (isObject(value.follow) && isString(value.follow.stateFile) && isString(value.follow.project) && typeof value.follow.shared === 'boolean')) &&
    (value.detached === undefined || typeof value.detached === 'boolean')
  );
}

// A partial `up` can start a routed service on a new port while this proxy keeps running;
// state.json then has the new one. The routes change in place; the port of each request comes from FindBackend.
// Only the port: state.json gives a running service the bind host of the current portler.yml, which
// it started before; its port stays until it restarts.
export function followAssignments(
  routes: ProxyTarget[],
  follow: FollowedState,
  onChange: (route: ProxyTarget) => void = () => {},
  intervalMs = 500,
): () => void {
  const reload = async (): Promise<void> => {
    let state: unknown;
    try {
      state = JSON.parse(await fs.promises.readFile(follow.stateFile, 'utf8'));
    } catch {
      return;
    }
    if (!isObject(state) || state.project !== follow.project || !isObject(state.services)) return;
    for (const route of routes) {
      const assignment = Object.hasOwn(state.services, route.service) ? state.services[route.service] : undefined;
      if (!isObject(assignment) || !isPort(assignment.port)) continue;
      // As buildProxyServerOptions decides it: a service restarted with `share: false` is local from now on.
      // Never back: `portler env` writes state.json from an edited config before the service restarts.
      const local = route.local === true || (follow.shared && assignment.localUrlHost === undefined);
      if (assignment.port === route.port && local === (route.local === true)) continue;
      route.port = assignment.port;
      if (local) route.local = true;
      else delete route.local;
      onChange(route);
    }
  };
  const listener = (): void => void reload();
  fs.watchFile(follow.stateFile, { interval: intervalMs, persistent: false }, listener);
  return () => fs.unwatchFile(follow.stateFile, listener);
}

/** Strip the `:port` from a Host header, handling bracketed IPv6 literals. */
export function hostnameOf(hostHeader: string): string {
  const value = hostHeader.trim();

  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value.toLowerCase() : value.slice(0, end + 1).toLowerCase();
  }

  const colon = value.indexOf(':');
  return (colon === -1 ? value : value.slice(0, colon)).toLowerCase();
}

/** DNS-rebinding guard (the proxy has no auth): browsers cannot forge Host, so a page that rebinds attacker.com to 127.0.0.1
 * sends `Host: attacker.com` and is refused. `*.localhost` is always loopback (RFC 6761); IP literals must be loopback. */
export function isAllowedHost(hostHeader: string | undefined, allowedHosts: readonly string[]): boolean {
  // HTTP/1.0 clients send no Host; a browser, and so a rebinding attack, always does.
  if (hostHeader === undefined || hostHeader === '') return true;

  if (!isValidAuthority(hostHeader)) return false;
  const hostname = hostnameOf(hostHeader);
  if (hostname === '') return false;

  if (allowedHosts.some((allowed) => allowed.toLowerCase() === hostname)) return true;
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (hostname === '[::1]' || hostname === '::1') return true;
  // A real IPv4 literal only: a DNS name such as 127.0.0.1.999 must not pass.
  if (net.isIP(hostname) === 4 && Number(hostname.split('.')[0]) === 127) return true;

  return false;
}

// Refuses duplicate Host headers: Node checks only the first, but an upstream with another parser may route on a later one.
function hasAllowedRequestHost(req: IncomingMessage, allowedHosts: readonly string[]): boolean {
  let count = 0;
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    if (req.rawHeaders[index]!.toLowerCase() === 'host') count += 1;
  }
  return count <= 1 && isAllowedHost(req.headers.host, allowedHosts);
}

function rejectForbiddenHost(hostHeader: string | undefined): string {
  return (
    `portler proxy: refusing request with Host "${hostHeader ?? ''}".\n` +
    'The proxy only answers for localhost / loopback names and, with --share, the shared address (DNS-rebinding protection). ' +
    'If you reach this project under another hostname, set proxy.allowed_hosts in portler.yml.\n'
  );
}

/** Routes are sorted longest first. '/api' matches '/api' and '/api/users', not '/apifoo'. */
export function matchRoute(routes: ProxyTarget[], url: string): ProxyTarget | undefined {
  const queryIndex = url.indexOf('?');
  const path = queryIndex === -1 ? url : url.slice(0, queryIndex);

  for (const route of routes) {
    if (route.prefix === '/') return route;
    if (path === route.prefix || path.startsWith(`${route.prefix}/`)) return route;
  }

  return undefined;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

// Header names listed in the Connection header are hop-by-hop too.
function connectionListedHeaders(connectionHeader: string | string[] | undefined): Set<string> {
  const names = new Set<string>();
  const raw = Array.isArray(connectionHeader) ? connectionHeader.join(',') : (connectionHeader ?? '');

  for (const token of raw.split(',')) {
    const name = token.trim().toLowerCase();
    if (name) names.add(name);
  }

  return names;
}

// Dropped from client requests: the proxy sets X-Forwarded-For/Proto/Host itself.
function isForwardingHeader(name: string): boolean {
  return name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-');
}

// A single authority, not a URL, list, userinfo or scoped IP. Underscores pass: invalid in public DNS, but
// container names such as `my_app` use them.
function isValidAuthority(value: string): boolean {
  const match = /^(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9._-]+)(?::([0-9]+))?$/.exec(value);
  if (!match) return false;
  if (match[2] !== undefined && (Number(match[2]) < 1 || Number(match[2]) > 65535)) return false;
  const hostname = match[1]!;
  if (hostname.startsWith('[')) return net.isIP(hostname.slice(1, -1)) === 6;
  return hostname.length <= 253 && hostname.replace(/\.$/, '').split('.').every(
    (label) => label.length <= 63 && /^[a-zA-Z0-9_](?:[a-zA-Z0-9_-]*[a-zA-Z0-9_])?$/.test(label),
  );
}

// Shared by HTTP and upgrades: trust only a validated, explicitly allowlisted peer.
function forwardingHeaders(req: IncomingMessage, options: ProxyServerOptions): Record<string, string> {
  const remoteAddress = req.socket.remoteAddress ?? 'unknown';
  const peer = normalizeIpAddress(remoteAddress);
  const trusted = peer !== undefined && options.trustedProxies.some((ip) => normalizeIpAddress(ip) === peer);
  const connectionListed = connectionListedHeaders(req.headers.connection);
  const supported = (name: string): string | undefined => {
    const value = req.headers[name];
    return trusted && !connectionListed.has(name) && typeof value === 'string' ? value : undefined;
  };
  const proto = supported('x-forwarded-proto');
  const host = supported('x-forwarded-host');
  const chain = supported('x-forwarded-for')?.split(',').map((ip) => ip.trim());
  const validChain = chain && chain.length > 0 && chain.every((ip) => normalizeIpAddress(ip) !== undefined);
  const headers: Record<string, string> = {
    'x-forwarded-for': validChain ? `${chain.join(', ')}, ${remoteAddress}` : remoteAddress,
    'x-forwarded-proto': proto === 'http' || proto === 'https' ? proto : 'http',
  };
  if (host && isAllowedHost(host, options.allowedHosts)) {
    headers['x-forwarded-host'] = host;
  } else if (req.headers.host) {
    headers['x-forwarded-host'] = req.headers.host;
  }
  return headers;
}

function forwardedRequestHeaders(req: IncomingMessage, options: ProxyServerOptions): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  const connectionListed = connectionListedHeaders(req.headers.connection);

  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP_HEADERS.has(name) || isForwardingHeader(name)) continue;
    // The body is forwarded, so its Content-Length is too, even when Connection lists it: without it the
    // upstream would read the body as the next request.
    if (connectionListed.has(name) && name !== 'content-length') continue;
    headers[name] = value;
  }

  // Keep the checked Host even when Connection lists it; otherwise http.request
  // sends the upstream's own address.
  if (req.headers.host !== undefined) headers.host = req.headers.host;
  // Node decoded the client's chunked body, and http.request chunk-encodes only some methods by itself: without
  // this, a chunked DELETE or OPTIONS body would reach the upstream unframed and read as the next request.
  if (req.headers['transfer-encoding'] !== undefined) headers['transfer-encoding'] = 'chunked';
  return { ...headers, ...forwardingHeaders(req, options) };
}

function forwardedResponseHeaders(upstreamRes: IncomingMessage): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  const connectionListed = connectionListedHeaders(upstreamRes.headers.connection);

  for (const [name, value] of Object.entries(upstreamRes.headers)) {
    if (value === undefined || HOP_BY_HOP_HEADERS.has(name) || connectionListed.has(name)) continue;
    headers[name] = value;
  }

  return headers;
}

function notRunningMessage(route: ProxyTarget): string {
  return `portler proxy: service "${route.service}" is not running\n`;
}

// A shared visitor learns only the service name; the address and socket error stay with this machine.
function badGatewayMessage(route: ProxyTarget, error: Error, shared: boolean): string {
  if (shared) return `portler proxy: service "${route.service}" is not reachable\n`;
  return `portler proxy: service "${route.service}" is not reachable at ${route.host}:${route.port} (${error.message})\n`;
}

async function handleRequest(options: ProxyServerOptions, shared: boolean, req: IncomingMessage, res: ServerResponse, findBackend?: FindBackend): Promise<void> {
  if (!hasAllowedRequestHost(req, options.allowedHosts)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(rejectForbiddenHost(req.headers.host));
    return;
  }

  const matched = matchRoute(options.routes, req.url ?? '/');

  if (!matched) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`portler proxy: no route matches ${req.url ?? '/'}\n`);
    return;
  }
  // A shared visitor to a route known to be local starts no lookup.
  const backend = findBackend && !(shared && matched.local) ? await findBackend(matched.service) : matched;
  if (res.destroyed) return;
  if (shared && backend?.local) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`portler proxy: service "${matched.service}" is not shared (share: false)\n`);
    return;
  }
  if (backend === undefined) {
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(notRunningMessage(matched));
    return;
  }
  const route = { ...matched, port: backend.port };

  const upstream = http.request({
    host: route.host,
    port: route.port,
    method: req.method,
    // Route prefixes are not stripped.
    path: req.url,
    headers: forwardedRequestHeaders(req, options),
  });

  const badGateway = (detail: string): void => {
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`portler proxy: service "${route.service}" ${detail}\n`);
  };
  upstream.on('response', (upstreamRes) => {
    // A 1xx here is a 101 without an Upgrade header (Node passes other 1xx as 'information'): no answer to a plain request.
    if ((upstreamRes.statusCode ?? 0) < 200) {
      upstreamRes.destroy();
      badGateway('switched protocols on a plain request');
      return;
    }
    try {
      res.writeHead(upstreamRes.statusCode ?? 502, forwardedResponseHeaders(upstreamRes));
    } catch {
      // Node throws on a status it cannot send (below 100, say); one bad answer must not end the whole proxy.
      upstreamRes.destroy();
      badGateway('sent a response the proxy cannot forward');
      return;
    }
    // pipeline, not pipe: a backend that drops mid-response must end the client's response too, not leave it waiting.
    pipeline(upstreamRes, res, () => {});
  });
  // A switch of protocols the client did not ask for: Node hands it over here, and without a handler the client waits forever.
  upstream.on('upgrade', (_upstreamRes, upstreamSocket) => {
    upstreamSocket.destroy();
    badGateway('switched protocols on a plain request');
  });

  upstream.on('error', (error) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(badGatewayMessage(route, error, shared));
  });

  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

// Strips the same headers as HTTP. The client's Connection list is not relayed: it could nominate our
// forwarding headers as hop-by-hop upstream.
function rawUpgradeHead(req: IncomingMessage, options: ProxyServerOptions): string {
  const lines = [`${req.method} ${req.url ?? '/'} HTTP/${req.httpVersion}`];
  const connectionListed = connectionListedHeaders(req.headers.connection);

  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = req.rawHeaders[index]!.toLowerCase();
    if (name === 'host' || isForwardingHeader(name) || HOP_BY_HOP_HEADERS.has(name) || connectionListed.has(name)) continue;
    lines.push(`${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}`);
  }
  // The single checked Host, even when Connection lists it.
  if (req.headers.host !== undefined) lines.push(`Host: ${req.headers.host}`);
  lines.push('Connection: Upgrade', `Upgrade: ${req.headers.upgrade}`);
  for (const [name, value] of Object.entries(forwardingHeaders(req, options))) lines.push(`${name}: ${value}`);

  return `${lines.join('\r\n')}\r\n\r\n`;
}

async function handleUpgrade(
  options: ProxyServerOptions, shared: boolean, req: IncomingMessage, socket: net.Socket, head: Buffer, findBackend?: FindBackend,
): Promise<void> {
  socket.on('error', () => {});

  // WebSockets are not covered by the same-origin policy, so they need the Host check too.
  if (!hasAllowedRequestHost(req, options.allowedHosts)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }

  const matched = matchRoute(options.routes, req.url ?? '/');
  if (!matched) {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    return;
  }
  // A body would wait behind the switch of protocols, which a backend may wait for the body to decide.
  if (req.headers['transfer-encoding'] !== undefined || (req.headers['content-length'] ?? '0') !== '0') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  const backend = findBackend && !(shared && matched.local) ? await findBackend(matched.service) : matched;
  // The client may have gone meanwhile; a relay started now would never see its end.
  if (socket.destroyed || socket.readableEnded) {
    socket.destroy();
    return;
  }
  if (shared && backend?.local) {
    socket.resume();
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  if (backend === undefined) {
    // Read on, or bytes the client already sent keep the refused socket open.
    socket.resume();
    socket.end(`HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${notRunningMessage(matched)}`);
    return;
  }
  const route = { ...matched, port: backend.port };

  let handshakeSent = false;
  const upstream = net.connect(route.port, route.host, () => {
    handshakeSent = true;
    // latin1: Node decoded the client's header bytes as latin1, so this writes them back unchanged.
    upstream.write(rawUpgradeHead(req, options), 'latin1');
    relayUpgradeResponse(upstream, socket, head);
  });

  upstream.on('error', (error) => {
    if (handshakeSent) {
      socket.destroy();
      return;
    }
    socket.end(
      `HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${badGatewayMessage(route, error, shared)}`,
    );
  });

  upstream.on('close', () => socket.destroy());
  socket.on('close', () => upstream.destroy());
}

const MAX_UPGRADE_RESPONSE_HEAD = 64 * 1024;

// The client's bytes go upstream only once the backend switched protocols: a backend that answers the upgrade like a
// plain request would read them as further requests, past the proxy's checks. Informational answers (103) pass through.
// Until then the client's bytes are held (and read, so its close is noticed).
function relayUpgradeResponse(upstream: net.Socket, socket: net.Socket, head: Buffer): void {
  let received = Buffer.alloc(0);
  let held = head;
  const hold = (chunk: Buffer): void => {
    held = Buffer.concat([held, chunk]);
    if (held.length > MAX_UPGRADE_RESPONSE_HEAD) close();
  };
  const close = (): void => {
    upstream.destroy();
    socket.destroy();
  };
  const badGateway = (): void => {
    upstream.destroy();
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  };
  const onEnd = (): void => badGateway();
  const onData = (chunk: Buffer): void => {
    received = Buffer.concat([received, chunk]);
    for (;;) {
      const end = received.indexOf('\r\n\r\n');
      if (end === -1 || end > MAX_UPGRADE_RESPONSE_HEAD) {
        if (end > MAX_UPGRADE_RESPONSE_HEAD || received.length > MAX_UPGRADE_RESPONSE_HEAD) {
          upstream.off('data', onData);
          badGateway();
        }
        return;
      }
      const status = /^HTTP\/1\.[01] (\d{3})[ \r]/.exec(received.toString('latin1', 0, 13))?.[1];
      if (status !== undefined && status.startsWith('1') && status !== '101') {
        socket.write(received.subarray(0, end + 4));
        received = received.subarray(end + 4);
        continue;
      }
      upstream.off('data', onData);
      upstream.off('end', onEnd);
      socket.off('data', hold);
      if (status === '101') {
        socket.off('end', close);
        socket.write(received);
        if (held.length > 0) upstream.write(held);
        socket.pipe(upstream);
      } else {
        // Declined: the client gets the answer on a connection that closes, since the proxy no longer reads
        // requests from it; its later bytes are dropped.
        socket.write(Buffer.concat([withConnectionClose(received.subarray(0, end)), received.subarray(end)]));
        socket.on('data', () => {});
        socket.once('end', close);
        relayDeclinedBody(upstream, socket, received.subarray(0, end).toString('latin1'), received.length - end - 4);
        return;
      }
      upstream.pipe(socket);
      return;
    }
  };
  socket.on('data', hold);
  socket.once('end', close);
  upstream.on('data', onData);
  upstream.once('end', onEnd);
}

// A backend keeps its side open after a declined upgrade: the connection closes once the answer's body is through.
// The body's end is known from its length or status; a chunked or unframed one ends when the backend closes.
function relayDeclinedBody(upstream: net.Socket, socket: net.Socket, head: string, alreadySent: number): void {
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1]);
  const length = /\r\ncontent-length:[ \t]*(\d+)[ \t]*(?:\r\n|$)/i.exec(head)?.[1];
  const remaining = status === 204 || status === 304 ? 0 : length === undefined || /\r\ntransfer-encoding:/i.test(head) ? undefined : Number(length);
  const finish = (): void => {
    upstream.destroy();
    socket.end();
  };
  if (remaining === undefined) {
    upstream.pipe(socket);
    return;
  }
  let left = remaining - alreadySent;
  if (left <= 0) return finish();
  upstream.on('data', (chunk: Buffer) => {
    socket.write(chunk.subarray(0, left));
    left -= chunk.length;
    if (left <= 0) finish();
  });
  upstream.once('end', () => socket.end());
}

function withConnectionClose(head: Buffer): Buffer {
  const lines = head.toString('latin1').split('\r\n');
  const kept = lines.filter((line, index) => index === 0 || !/^(connection|keep-alive)\s*:/i.test(line));
  return Buffer.from([...kept, 'Connection: close'].join('\r\n'), 'latin1');
}

// By the address the connection came in on, so a proxy on 0.0.0.0 treats its tailnet connections as shared too.
// Decided once per connection; a socket without a local address counts as shared, the stricter side.
function isSharedConnection(options: ProxyServerOptions, socket: net.Socket): boolean {
  if (!options.sharedAddresses?.length) return false;
  const local = normalizeIpAddress(socket.localAddress ?? '');
  return local === undefined || options.sharedAddresses.includes(local);
}

function createProxyServer(options: ProxyServerOptions, findBackend?: FindBackend): http.Server {
  const shared = new WeakSet<net.Socket>();
  const server = http.createServer((req, res) => {
    handleRequest(options, shared.has(req.socket), req, res, findBackend).catch(() => res.destroy());
  });
  server.on('upgrade', (req, socket, head) => {
    handleUpgrade(options, shared.has(req.socket), req, socket as net.Socket, head, findBackend).catch(() => socket.destroy());
  });
  server.on('connection', (socket: net.Socket) => {
    if (!isSharedConnection(options, socket)) return;
    if (options.tailnetOnly && !isTailnetAddress(socket.remoteAddress ?? '')) socket.destroy();
    else shared.add(socket);
  });
  return server;
}

function listen(server: http.Server, port: number, host: string): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

/** Resolves once the server is listening. With `findBackend`, each request asks it for the port instead of using the route's. */
export function startProxyServer(options: ProxyServerOptions, findBackend?: FindBackend): Promise<http.Server> {
  return listen(createProxyServer(options, findBackend), options.port, options.host);
}

/** One listener per share address, on the proxy's port. Closing them is up to the caller. */
export async function startProxyShareServers(options: ProxyServerOptions, findBackend?: FindBackend): Promise<http.Server[]> {
  const servers: http.Server[] = [];
  try {
    for (const address of options.shareAddresses ?? []) {
      const server = createProxyServer(options, findBackend);
      servers.push(await listen(server, options.port, address));
    }
  } catch (error) {
    for (const server of servers) server.close();
    throw error;
  }
  return servers;
}
