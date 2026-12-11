/** Downloads for runtimes, `portler check` and `portler update`: HTTPS only (plain HTTP to this machine, for a local
 * mirror), through the mirror rules and the proxy, with an idle timeout. */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { authorizationHeader, loginFor, rewriteUrl } from '../net/mirrors.ts';
import { ConnectionError, request } from '../net/request.ts';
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

/** Aborts when `signal` does, or after IDLE_TIMEOUT_MS without `touch()`. */
function idleController(signal: AbortSignal | undefined, url: string): { signal: AbortSignal; touch: () => void; done: () => void } {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const touch = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new UnreachableError(`${url}: no data for ${IDLE_TIMEOUT_MS / 1000} s`)), IDLE_TIMEOUT_MS);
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
  /** The URL that answered, after mirror rules and redirects. */
  url: string;
}

/** `url` as Portler requests it: after the mirror rules, checked, with the login for its own host, if any. */
function hop(url: string, secure: boolean): { target: URL; authorization?: string } {
  checkUrl(url, secure);
  const target = checkUrl(rewriteUrl(url), secure);
  const login = loginFor(target.hostname);
  return login ? { target, authorization: authorizationHeader(login, target.hostname) } : { target };
}

/** A POST request's body, its type and any other headers. */
export interface PostBody {
  type: string;
  body: string;
  headers?: Record<string, string>;
}

// Redirects are followed here, so every hop passes checkUrl and the mirror rules, and each hop gets only its own
// host's login: one never follows a redirect to another host.
async function open(url: string, signal: AbortSignal, sent?: PostBody): Promise<Opened> {
  let post = sent !== undefined;
  let current = url;
  // Once any hop was https, every later one must be too.
  let secure = false;
  for (let redirects = 0; ; redirects += 1) {
    const { target, authorization } = hop(current, secure);
    secure ||= target.protocol === 'https:';
    let response: IncomingMessage;
    try {
      response = await request(target, {
        method: post ? 'POST' : 'GET',
        headers: {
          'user-agent': 'portler',
          ...(post ? { ...sent!.headers, 'content-type': sent!.type } : {}),
          ...(authorization ? { authorization } : {}),
        },
        ...(post ? { body: sent!.body } : {}),
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof ConnectionError) throw new UnreachableError(error.message);
      throw error;
    }
    const status = response.statusCode ?? 0;
    const location = status >= 300 && status < 400 ? response.headers.location : undefined;
    if (location === undefined) {
      if (status < 200 || status >= 300) {
        response.destroy();
        // GitHub's API allows 60 requests an hour without a login.
        const limit = target.hostname === 'api.github.com' && (status === 403 || status === 429) ? ' (GitHub\'s limit without a login? See logins: for api.github.com)' : '';
        throw new UnreachableError(`${displayUrl(target.href)} answered ${status} ${response.statusMessage ?? ''}`.trim() + limit);
      }
      return { response, url: target.href };
    }
    response.destroy();
    if (redirects >= MAX_REDIRECTS) throw new Error(`${displayUrl(url)}: more than ${MAX_REDIRECTS} redirects`);
    current = new URL(location, target).href;
    // As browsers do: only 307 and 308 repeat a POST.
    if (status !== 307 && status !== 308) post = false;
  }
}

/** Where `url` redirects to, without following it: one request, checked like any other hop. */
export async function redirectTarget(url: string, signal: AbortSignal): Promise<string> {
  const { target, authorization } = hop(url, false);
  let response: IncomingMessage;
  try {
    response = await request(target, { headers: { 'user-agent': 'portler', ...(authorization ? { authorization } : {}) }, signal });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (error instanceof ConnectionError) throw new UnreachableError(error.message);
    throw error;
  }
  response.destroy();
  const status = response.statusCode ?? 0;
  const location = status >= 300 && status < 400 ? response.headers.location : undefined;
  if (location === undefined) throw new UnreachableError(`${displayUrl(target.href)} answered ${status} instead of a redirect`);
  return new URL(location, target).href;
}

const BROKEN_CONNECTION = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'ERR_STREAM_PREMATURE_CLOSE']);

// A connection that breaks while the body streams, as opposed to a disk error while writing it.
function bodyError(error: unknown, url: string): unknown {
  const code = (error as NodeJS.ErrnoException).code;
  return code !== undefined && BROKEN_CONNECTION.has(code) ? new UnreachableError(`${displayUrl(url)}: the connection broke (${(error as Error).message})`) : error;
}

/** Release indexes and checksum lists are a few MiB at most. */
const MAX_TEXT_BYTES = 64 * 1024 ** 2;

/** GET, or POST of `json` when given. */
export async function fetchText(url: string, signal?: AbortSignal, json?: unknown): Promise<string> {
  return (await fetchBytes(url, signal, json === undefined ? undefined : { type: 'application/json', body: JSON.stringify(json) })).toString('utf8');
}

/** fetchText's bytes, or the answer to a POST of `post`; a `.gz` file is unpacked. */
export async function fetchBytes(url: string, signal?: AbortSignal, post?: PostBody): Promise<Buffer> {
  const idle = idleController(signal, url);
  try {
    const { response } = await open(url, idle.signal, post);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      idle.touch();
      size += (chunk as Uint8Array).byteLength;
      if (size > MAX_TEXT_BYTES) throw new Error(`${displayUrl(url)}: more than ${MAX_TEXT_BYTES / 1024 ** 2} MiB, which no release list or checksum file is`);
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    const body = Buffer.concat(chunks);
    return new URL(url).pathname.endsWith('.gz') ? gunzipSync(body, { maxOutputLength: MAX_TEXT_BYTES }) : body;
  } catch (error) {
    if (idle.signal.aborted) throw idle.signal.reason;
    throw bodyError(error, url);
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
  const idle = idleController(signal, url);
  const algorithm = checksum?.algorithm ?? 'sha256';
  const hash = createHash(algorithm);
  let from = url;
  try {
    const opened = await open(url, idle.signal);
    from = opened.url;
    const length = Number(opened.response.headers['content-length']);
    onSize?.(Number.isFinite(length) && length > 0 ? length : undefined, opened.url);
    // node:http stops at a declared Content-Length; a chunked answer has no end of its own.
    let received = 0;
    for await (const chunk of opened.response) {
      idle.touch();
      const bytes = chunk as Buffer;
      received += bytes.length;
      if (received > MAX_DOWNLOAD_BYTES) throw new Error(`${displayUrl(url)} sent more than ${MAX_DOWNLOAD_BYTES} bytes; nothing was installed`);
      hash.update(bytes);
      await writeAll(handle, bytes);
    }
  } catch (error) {
    if (idle.signal.aborted) throw idle.signal.reason;
    throw bodyError(error, url);
  } finally {
    idle.done();
    await handle.close();
  }
  const actual = hash.digest('hex');
  if (checksum && actual !== checksum.hex.toLowerCase()) {
    throw new Error(`${displayUrl(from)} does not match its published checksum (expected ${checksum.algorithm} ${checksum.hex}, got ${actual}); nothing was installed`);
  }
  return { algorithm, hex: actual };
}
