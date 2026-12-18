/** Downloads for runtimes, `portler check` and `portler update`: HTTPS only (plain HTTP to this machine, for a local
 * mirror), through the mirror rules and the proxy, with an idle timeout. */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { STATUS_CODES, type IncomingMessage } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { authorizationHeader, loginFor, rewriteUrl } from '../net/mirrors.ts';
import { isLoopbackHost, proxyFor, proxyLabel, proxySource } from '../net/proxy.ts';
import { ConnectionError, request, type RequestOptions } from '../net/request.ts';
import { writeAll } from '../util/write-all.ts';

/** No byte for this long ends a request: a stalled connection fails instead of hanging `up`. */
const IDLE_TIMEOUT_MS = 30_000;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The server could not be reached or did not answer with the file, as opposed to a file that failed a check. */
export class UnreachableError extends Error {}

/** `url` for messages: without a login, and without the query, where a signed download link keeps its key. */
export function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url.replace(/\/\/[^/@]*@/, '//').replace(/[?#].*$/, '');
  }
}

/** Throws unless `url` is https, or http to this machine while `secure` is false (not after an https hop). */
export function checkUrl(url: string, secure = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`"${displayUrl(url)}" is not a URL`);
  }
  // A login in a URL ends up in messages and generated Dockerfiles; netrc keeps it out of both.
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`${displayUrl(url)}: download URLs cannot carry a login; put the mirror's login in ~/.portler/config.yml or ~/.netrc`);
  }
  if (parsed.protocol === 'https:' || (!secure && parsed.protocol === 'http:' && LOOPBACK.has(parsed.hostname))) return parsed;
  throw new Error(`${displayUrl(url)}: runtime downloads use https (plain http only to localhost, and never after https)`);
}

/** What messages name for a download: the request being made, after the mirror rules, with the proxy it goes through. */
interface Attempt {
  label: string;
}

/** The caller's AbortSignal.timeout fired during a request, which the message names. */
export class RequestTimeoutError extends Error {
  name = 'TimeoutError';
}

function labelled(reason: unknown, attempt: Attempt): unknown {
  return (reason as Error | undefined)?.name === 'TimeoutError' ? new RequestTimeoutError(attempt.label, { cause: reason }) : reason;
}

/** The first request of a download, before any redirect. */
interface FirstHop {
  target: URL;
  before: string;
}

/** `target` for messages, with the URL a mirror rule turned into it, the request that redirected to it, and the proxy,
 * or that it goes without one. */
function requestLabel(target: URL, before: string, proxy: URL | undefined, first?: FirstHop): string {
  const notes: string[] = [];
  if (first) notes.push(`redirected from ${displayUrl(first.target.href)}`);
  const source = first ?? { target, before };
  if (new URL(source.before).href !== source.target.href) notes.push(`mirror for ${displayUrl(source.before)}`);
  if (proxy) notes.push(`through the proxy ${proxyLabel(proxy)}${proxySource(proxy) ? ` from ${proxySource(proxy)}` : ''}`);
  else if (!isLoopbackHost(target.hostname)) notes.push('without a proxy');
  return notes.length > 0 ? `${displayUrl(target.href)} (${notes.join(', ')})` : displayUrl(target.href);
}

/** Aborts when `signal` does, or after IDLE_TIMEOUT_MS without `touch()`. */
function idleController(signal: AbortSignal | undefined, attempt: Attempt): { signal: AbortSignal; touch: () => void; done: () => void } {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const touch = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new UnreachableError(`${attempt.label}: no data for ${IDLE_TIMEOUT_MS / 1000} s`)), IDLE_TIMEOUT_MS);
  };
  const onAbort = (): void => controller.abort(signal!.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  touch();
  return {
    signal: controller.signal,
    touch,
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

const MAX_REDIRECTS = 5;

interface Opened {
  response: IncomingMessage;
  /** The URL asked for, after mirror rules but before redirects, so a release shows its own address and not its CDN's. */
  url: string;
}

/** `url` as Portler requests it: after the mirror rules, checked, with the proxy and the login for its own host. */
function hop(url: string, secure: boolean, first?: FirstHop): { target: URL; proxy: URL | undefined; label: string; authorization?: string } {
  checkUrl(url, secure);
  const target = checkUrl(rewriteUrl(url), secure);
  const proxy = proxyFor(target);
  const label = requestLabel(target, url, proxy, first);
  const login = loginFor(target.hostname);
  return login ? { target, proxy, label, authorization: authorizationHeader(login, target.hostname) } : { target, proxy, label };
}

/** request(), with a connection failure as an UnreachableError that names the request. */
async function send(hopped: ReturnType<typeof hop>, options: Omit<RequestOptions, 'proxy'>): Promise<IncomingMessage> {
  try {
    return await request(hopped.target, { ...options, proxy: hopped.proxy });
  } catch (error) {
    if (options.signal.aborted) throw options.signal.reason;
    if (error instanceof ConnectionError) throw new UnreachableError(`could not reach ${hopped.label}: ${error.message}`);
    throw error;
  }
}

/** A POST request's body, its type and any other headers. */
export interface PostBody {
  type: string;
  body: string;
  headers?: Record<string, string>;
}

// Redirects are followed here, so every hop passes checkUrl and the mirror rules, and each hop gets only its own
// host's login: one never follows a redirect to another host.
async function open(url: string, signal: AbortSignal, attempt: Attempt, sent?: PostBody): Promise<Opened> {
  let post = sent !== undefined;
  let current = url;
  // Once any hop was https, every later one must be too.
  let secure = false;
  let first: FirstHop | undefined;
  for (let redirects = 0; ; redirects += 1) {
    const hopped = hop(current, secure, first);
    const { target, authorization } = hopped;
    first ??= { target, before: current };
    attempt.label = hopped.label;
    secure ||= target.protocol === 'https:';
    const response = await send(hopped, {
      method: post ? 'POST' : 'GET',
      headers: {
        'user-agent': 'portler',
        ...(post ? { ...sent!.headers, 'content-type': sent!.type } : {}),
        ...(authorization ? { authorization } : {}),
      },
      ...(post ? { body: sent!.body } : {}),
      signal,
    });
    const status = response.statusCode ?? 0;
    const location = status >= 300 && status < 400 ? response.headers.location : undefined;
    if (location === undefined) {
      if (status < 200 || status >= 300) {
        response.destroy();
        // GitHub's API allows 60 requests an hour without a login.
        const limit = target.hostname === 'api.github.com' && (status === 403 || status === 429) ? ' (GitHub\'s limit without a login? See logins: for api.github.com)' : '';
        // The standard text, not the server's own, which may quote the URL with its query.
        throw new UnreachableError(`${hopped.label} answered ${status} ${STATUS_CODES[status] ?? ''}`.trim() + limit);
      }
      return { response, url: first!.target.href };
    }
    response.destroy();
    if (redirects >= MAX_REDIRECTS) throw new Error(`${hopped.label}: more than ${MAX_REDIRECTS} redirects`);
    current = new URL(location, target).href;
    // As browsers do: only 307 and 308 repeat a POST.
    if (status !== 307 && status !== 308) post = false;
  }
}

/** Where `url` redirects to, without following it: one request, checked like any other hop. */
export async function redirectTarget(url: string, signal: AbortSignal): Promise<string> {
  const hopped = hop(url, false);
  const { target, authorization } = hopped;
  let response: IncomingMessage;
  try {
    response = await send(hopped, { headers: { 'user-agent': 'portler', ...(authorization ? { authorization } : {}) }, signal });
  } catch (error) {
    throw labelled(error, hopped);
  }
  response.destroy();
  const status = response.statusCode ?? 0;
  const location = status >= 300 && status < 400 ? response.headers.location : undefined;
  if (location === undefined) throw new UnreachableError(`${hopped.label} answered ${status} instead of a redirect`);
  return new URL(location, target).href;
}

/** The length the server gives for `url`, or undefined when it gives none. Reads none of the body. */
export async function contentLength(url: string, signal: AbortSignal): Promise<number | undefined> {
  const attempt: Attempt = { label: displayUrl(url) };
  try {
    const { response } = await open(url, signal, attempt);
    response.destroy();
    const length = Number(response.headers['content-length']);
    return Number.isSafeInteger(length) && length > 0 ? length : undefined;
  } catch (error) {
    throw labelled(error, attempt);
  }
}

const BROKEN_CONNECTION = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'ERR_STREAM_PREMATURE_CLOSE']);

// A connection that breaks while the body streams, as opposed to a disk error while writing it.
function bodyError(error: unknown, attempt: Attempt): unknown {
  const code = (error as NodeJS.ErrnoException).code;
  return code !== undefined && BROKEN_CONNECTION.has(code) ? new UnreachableError(`${attempt.label}: the connection broke (${(error as Error).message})`) : error;
}

/** Release indexes and checksum lists are a few MiB at most. */
const MAX_TEXT_BYTES = 64 * 1024 ** 2;

/** GET, or POST of `json` when given. */
export async function fetchText(url: string, signal?: AbortSignal, json?: unknown): Promise<string> {
  return (await fetchBytes(url, signal, json === undefined ? undefined : { type: 'application/json', body: JSON.stringify(json) })).toString('utf8');
}

/** fetchText's bytes, or the answer to a POST of `post`; a `.gz` file is unpacked. */
export async function fetchBytes(url: string, signal?: AbortSignal, post?: PostBody): Promise<Buffer> {
  const attempt: Attempt = { label: displayUrl(url) };
  const idle = idleController(signal, attempt);
  try {
    const { response } = await open(url, idle.signal, attempt, post);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      idle.touch();
      size += (chunk as Uint8Array).byteLength;
      if (size > MAX_TEXT_BYTES) throw new Error(`${attempt.label}: more than ${MAX_TEXT_BYTES / 1024 ** 2} MiB, which no release list or checksum file is`);
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    const body = Buffer.concat(chunks);
    return new URL(url).pathname.endsWith('.gz') ? gunzipSync(body, { maxOutputLength: MAX_TEXT_BYTES }) : body;
  } catch (error) {
    if (idle.signal.aborted) throw labelled(idle.signal.reason, attempt);
    throw bodyError(error, attempt);
  } finally {
    idle.done();
  }
}

/** Larger than any runtime archive: a server that keeps sending fails instead of filling the disk. */
const MAX_DOWNLOAD_BYTES = 2 * 1024 ** 3;

/** A file's published checksum. SHA-1 only where a vendor publishes nothing stronger (some Java builds). */
export interface Checksum {
  algorithm: 'sha256' | 'sha512' | 'sha1';
  hex: string;
}

/** Streams `url` into `file` and throws unless it matches `checksum`; returns the checksum (SHA-256 when none is given,
 * for a file the caller checks otherwise). `onSize` gets the length once the server says it. */
export async function downloadVerified(
  url: string,
  file: string,
  checksum: Checksum | undefined,
  signal?: AbortSignal,
  onSize?: (bytes: number | undefined, from: string) => void,
): Promise<Checksum> {
  const handle = await fs.open(file, 'w');
  const attempt: Attempt = { label: displayUrl(url) };
  const idle = idleController(signal, attempt);
  const algorithm = checksum?.algorithm ?? 'sha256';
  const hash = createHash(algorithm);
  try {
    const opened = await open(url, idle.signal, attempt);
    const length = Number(opened.response.headers['content-length']);
    onSize?.(Number.isFinite(length) && length > 0 ? length : undefined, opened.url);
    // node:http stops at a declared Content-Length; a chunked answer has no end of its own.
    let received = 0;
    for await (const chunk of opened.response) {
      idle.touch();
      const bytes = chunk as Buffer;
      received += bytes.length;
      if (received > MAX_DOWNLOAD_BYTES) throw new Error(`${attempt.label} sent more than ${MAX_DOWNLOAD_BYTES} bytes; nothing was installed`);
      hash.update(bytes);
      await writeAll(handle, bytes);
    }
  } catch (error) {
    if (idle.signal.aborted) throw labelled(idle.signal.reason, attempt);
    throw bodyError(error, attempt);
  } finally {
    idle.done();
    await handle.close();
  }
  const actual = hash.digest('hex');
  if (checksum && actual !== checksum.hex.toLowerCase()) {
    throw new Error(`${attempt.label} does not match its published checksum (expected ${checksum.algorithm} ${checksum.hex}, got ${actual}); nothing was installed`);
  }
  return { algorithm, hex: actual };
}
