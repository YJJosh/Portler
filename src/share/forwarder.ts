import net from 'node:net';
import { isObject, isPort, isString } from '../util/guards.ts';
import { normalizeIpAddress } from '../util/ip.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { isTailnetAddress } from './tailnet.ts';

/** One service's share listeners: `addresses`:`port` piped to the service on `upstream`:`port`. */
export interface ShareForwardSpec {
  service: string;
  port: number;
  /** The service's own bind host. */
  upstream: string;
  addresses: string[];
  tailnetOnly: boolean;
}

export function isShareForwardSpec(value: unknown): value is ShareForwardSpec {
  return (
    isObject(value) &&
    isString(value.service) &&
    isPort(value.port) &&
    isString(value.upstream) &&
    Array.isArray(value.addresses) &&
    value.addresses.length > 0 &&
    value.addresses.every((ip) => isString(ip) && normalizeIpAddress(ip) !== undefined) &&
    typeof value.tailnetOnly === 'boolean'
  );
}

const UPSTREAM_POLL_MS = 300;
// A service that takes longer than this to open its port is polled every UPSTREAM_POLL_SLOW_MS.
const UPSTREAM_POLL_FAST_FOR_MS = 10_000;
const UPSTREAM_POLL_SLOW_MS = 2_000;
const BIND_RETRY_MS = 2_000;
const BIND_RETRY_MAX_MS = 30_000;

/** The hosts to try for a service bound to `host`; `localhost` may be either loopback family. */
export function upstreamHosts(host: string): string[] {
  return host === 'localhost' ? ['127.0.0.1', '::1'] : [host];
}

function log(spec: ShareForwardSpec, message: string): void {
  process.stderr.write(`[portler share] ${spec.service}: ${message}\n`);
}

function canConnect(host: string, port: number, track: (socket: net.Socket) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    track(socket);
    socket.on('error', () => {});
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy());
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('close', () => resolve(false));
  });
}

async function firstReachable(hosts: readonly string[], port: number, track: (socket: net.Socket) => void): Promise<string | undefined> {
  for (const host of hosts) {
    if (await canConnect(host, port, track)) return host;
  }
  return undefined;
}

const CONNECT_TIMEOUT_MS = 5_000;
// The errors a service that is down for a moment gives; they say nothing about the source address.
const UPSTREAM_DOWN = new Set(['ECONNREFUSED', 'ECONNRESET']);

// Connects from the shared address when the OS allows it, so the service does not see a remote peer as loopback.
function connectUpstream(host: string, port: number, localAddress: string | undefined, track: (socket: net.Socket) => void): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, allowHalfOpen: true, ...(localAddress !== undefined ? { localAddress } : {}) });
    track(socket);
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy(Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' })));
    socket.once('connect', () => {
      socket.setTimeout(0);
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

const SOURCE_PROBE_MS = 1_000;

function sourceTimesOut(host: string, port: number, localAddress: string, track: (socket: net.Socket) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, localAddress });
    track(socket);
    socket.on('error', () => resolve(false));
    socket.setTimeout(SOURCE_PROBE_MS, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function sameFamily(a: string, b: string): boolean {
  return net.isIPv4(a) === net.isIPv4(b);
}

function pipe(client: net.Socket, upstream: net.Socket): void {
  client.pipe(upstream);
  upstream.pipe(client);
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
  upstream.on('close', () => client.destroy());
}

export interface ShareForwarder {
  close: () => Promise<void>;
}

/**
 * Listens once the service accepts connections, so the forwarder never takes a port the service is about to bind.
 * A service already bound to every interface owns the shared address too (Linux refuses the second bind): warn and stop.
 */
export function startShareForwarder(spec: ShareForwardSpec, signal?: AbortSignal): ShareForwarder {
  const servers: net.Server[] = [];
  const sockets = new Set<net.Socket>();
  let closed = false;
  let localSourceWorks = true;
  const stopped = new AbortController();
  // Aborted by close, so a pending retry does not keep the process alive.
  const sleep = (ms: number): Promise<void> => delay(ms, undefined, { signal: stopped.signal }).catch(() => {});

  const track = (socket: net.Socket): void => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };

  const handle = async (client: net.Socket, listenAddress: string, upstreamHost: string): Promise<void> => {
    track(client);
    client.pause();
    // A peer can reset while the upstream connection is still being made.
    client.on('error', () => client.destroy());
    const peer = client.remoteAddress ?? '';
    if (spec.tailnetOnly && !isTailnetAddress(peer)) {
      client.destroy();
      return;
    }
    let upstream: net.Socket;
    const source = localSourceWorks ? [listenAddress, ...spec.addresses].find((address) => sameFamily(address, upstreamHost)) : undefined;
    try {
      upstream = await connectUpstream(upstreamHost, spec.port, source, track);
    } catch (error) {
      if (source === undefined || UPSTREAM_DOWN.has((error as NodeJS.ErrnoException).code ?? '')) {
        client.destroy();
        return;
      }
      if (closed || client.destroyed) {
        client.destroy();
        return;
      }
      try {
        upstream = await connectUpstream(upstreamHost, spec.port, undefined, track);
      } catch {
        // Both failed: the service is down for a moment (e.g. a port-forward restarting), not the source address.
        client.destroy();
        return;
      }
      // Only the source address failed, e.g. a source the OS refuses for a loopback service.
      localSourceWorks = false;
      log(spec, `cannot connect from ${source} (${(error as Error).message}); the service sees shared connections as local`);
    }
    if (closed || client.destroyed) {
      client.destroy();
      upstream.destroy();
      return;
    }
    pipe(client, upstream);
    client.resume();
  };

  const listen = (address: string, upstreamHost: string): Promise<'ok' | 'taken' | 'retry'> =>
    new Promise((resolve) => {
      // Half-open both ways: a client that ends its request still gets the reply.
      const server = net.createServer({ allowHalfOpen: true }, (client) => {
        void handle(client, address, upstreamHost);
      });
      const bindFailed = (error: NodeJS.ErrnoException): void => {
        server.close();
        resolve(error.code === 'EADDRINUSE' ? 'taken' : 'retry');
      };
      server.once('error', bindFailed);
      server.listen({ host: address, port: spec.port, exclusive: true }, () => {
        server.off('error', bindFailed);
        // Node: an accept error (e.g. EMFILE) leaves the server listening; without a listener it would crash this process.
        let warned = false;
        server.on('error', (error) => {
          if (!warned) log(spec, `cannot accept a connection on ${address} (${error.message}); still listening`);
          warned = true;
        });
        if (closed) server.close();
        else servers.push(server);
        resolve('ok');
      });
    });

  const run = async (): Promise<void> => {
    let found: string | undefined;
    const waitingSince = Date.now();
    let waitWarned = false;
    while (!closed) {
      found = await firstReachable(upstreamHosts(spec.upstream), spec.port, track);
      if (found !== undefined) break;
      const slow = Date.now() - waitingSince >= UPSTREAM_POLL_FAST_FOR_MS;
      if (slow && !waitWarned) log(spec, `waiting for the service to accept connections on port ${spec.port} before sharing it`);
      waitWarned ||= slow;
      await sleep(slow ? UPSTREAM_POLL_SLOW_MS : UPSTREAM_POLL_MS);
    }
    if (closed || found === undefined) return;
    const upstreamHost = found;
    // macOS drops a connection from its Tailscale address to loopback without an answer. Found once here, so the
    // first visitor does not wait for the timeout.
    const source = spec.addresses.find((address) => sameFamily(address, upstreamHost));
    if (source !== undefined && !closed && (await sourceTimesOut(upstreamHost, spec.port, source, track))) {
      localSourceWorks = false;
      log(spec, `cannot connect from ${source} (connect timed out); the service sees shared connections as local`);
    }
    // In parallel: one address that is missing for a while must not hold up the others.
    await Promise.all(spec.addresses.map(async (address) => {
      let warned = false;
      let retryMs = BIND_RETRY_MS;
      while (!closed) {
        const result = await listen(address, upstreamHost);
        if (closed) break;
        if (result === 'ok') {
          log(spec, `shared on ${address.includes(':') ? `[${address}]` : address}:${spec.port}`);
          break;
        }
        if (result === 'taken') {
          log(
            spec,
            `${address}:${spec.port} is already in use. If the service listens on all interfaces (0.0.0.0 or ::), ` +
              'it is reachable from every network, not only the shared one; make it listen on 127.0.0.1.',
          );
          break;
        }
        // The address can be missing for a while, e.g. while tailscaled restarts.
        if (!warned) log(spec, `cannot listen on ${address} yet; retrying, less often over time`);
        warned = true;
        await sleep(retryMs);
        retryMs = Math.min(retryMs * 2, BIND_RETRY_MAX_MS);
      }
    }));
  };

  const close = async (): Promise<void> => {
    closed = true;
    stopped.abort();
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  };
  signal?.addEventListener('abort', () => void close(), { once: true });
  void run();
  return { close };
}
