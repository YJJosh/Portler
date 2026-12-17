/**
 * One HTTP request for Portler's downloads, with node:http and node:https instead of fetch: through the proxy the
 * caller names (an https target through a CONNECT tunnel), and trusting the CAs in ca.ts. Local readiness probes keep
 * using fetch and never go through a proxy.
 */
import http, { STATUS_CODES } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { trustedCertificates } from './ca.ts';
import { proxyAuthorization } from './proxy.ts';

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  /** From proxyFor; undefined for a direct connection. */
  proxy: URL | undefined;
}

/** The server could not be reached, as opposed to an answer Portler did not want. The message says why, without the
 * URL or the proxy: the caller names those. */
export class ConnectionError extends Error {}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, '$1');
}

function portOf(url: URL): number {
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
}

// No SNI for an IP address: TLS forbids it, and Node warns.
function servername(host: string): string | undefined {
  return net.isIP(host) ? undefined : host;
}

// Node rejects with an AggregateError without a message when every address of a host fails (autoSelectFamily).
export function describeNetworkError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  let message = (error as Error).message;
  if (!message && error instanceof AggregateError && error.errors.length > 0) {
    message = `every address failed: ${[...new Set(error.errors.map((inner) => describeNetworkError(inner)))].join('; ')}`;
  }
  if (!message) message = 'the connection failed';
  return code && !message.includes(code) ? `${message} (${code})` : message;
}

/** A tunnel to `target` through `proxy`, as a socket TLS can run on. */
function tunnel(proxy: URL, target: URL, signal: AbortSignal): Promise<Duplex> {
  const authority = `${target.hostname}:${portOf(target)}`;
  const authorization = proxyAuthorization(proxy);
  return new Promise((resolve, reject) => {
    const client = proxy.protocol === 'https:' ? https : http;
    const request = client.request({
      host: hostOf(proxy),
      port: portOf(proxy),
      method: 'CONNECT',
      path: authority,
      headers: { host: authority, ...(authorization ? { 'proxy-authorization': authorization } : {}) },
      agent: false,
      signal,
      ...(proxy.protocol === 'https:' ? { ca: trustedCertificates(), servername: servername(hostOf(proxy)) } : {}),
    });
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new ConnectionError(`the proxy answered ${response.statusCode} ${STATUS_CODES[response.statusCode ?? 0] ?? ''} to CONNECT ${authority}`.replace(/ +to CONNECT/, ' to CONNECT')));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    request.once('error', (error) => {
      reject(signal.aborted ? signal.reason : new ConnectionError(`cannot connect to the proxy: ${describeNetworkError(error)}`));
    });
    request.end();
  });
}

/** Sends one request and resolves with the answer's head; the body is the returned stream. Redirects are the caller's. */
export async function request(url: URL, options: RequestOptions): Promise<http.IncomingMessage> {
  const proxy = options.proxy;
  const headers: Record<string, string> = { ...options.headers };
  if (options.body !== undefined) headers['content-length'] = String(Buffer.byteLength(options.body));
  let requestOptions: https.RequestOptions;
  let client: typeof http | typeof https;

  // Plain http only ever goes to this machine (checkUrl in src/runtime/http.ts), which proxyFor never proxies.
  if (url.protocol === 'https:' && proxy) {
    const socket = await tunnel(proxy, url, options.signal);
    client = https;
    requestOptions = {
      host: hostOf(url),
      port: portOf(url),
      path: `${url.pathname}${url.search}`,
      headers,
      createConnection: () => tls.connect({ socket, host: hostOf(url), servername: servername(hostOf(url)), ca: trustedCertificates(), ALPNProtocols: ['http/1.1'] }),
    };
  } else {
    client = url.protocol === 'https:' ? https : http;
    requestOptions = {
      host: hostOf(url),
      port: portOf(url),
      path: `${url.pathname}${url.search}`,
      headers,
      ...(url.protocol === 'https:' ? { ca: trustedCertificates(), servername: servername(hostOf(url)) } : {}),
    };
  }

  return new Promise((resolve, reject) => {
    // `createConnection` only takes effect without an agent; otherwise `agent: false` keeps no connection for later.
    const outgoing = client.request({ ...requestOptions, method: options.method ?? 'GET', ...(requestOptions.createConnection ? {} : { agent: false }), signal: options.signal });
    outgoing.once('response', resolve);
    outgoing.once('error', (error) => {
      if (options.signal.aborted) reject(options.signal.reason);
      else reject(new ConnectionError(describeNetworkError(error)));
    });
    outgoing.end(options.body);
  });
}
