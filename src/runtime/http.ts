/** Downloads for runtimes: HTTPS only (plain HTTP to this machine, for a local mirror), with an idle timeout. */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';

/** No byte for this long ends a request: a stalled connection fails instead of hanging `up`. */
const IDLE_TIMEOUT_MS = 30_000;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The server could not be reached or did not answer with the file, as opposed to a file that failed a check. */
export class UnreachableError extends Error {}

/** `url` without a login, for messages. */
export function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username === '' && parsed.password === '') return url;
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch {
    return url.replace(/\/\/[^/@]*@/, '//');
  }
}

/** `secure`: the download started on https, so no hop may fall back to plain http. */
export function checkUrl(url: string, secure = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`"${displayUrl(url)}" is not a URL`);
  }
  // fetch refuses such a URL anyway, and its error would print the password.
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`${displayUrl(url)}: runtime download URLs cannot carry a login; use a mirror that needs none`);
  }
  if (parsed.protocol === 'https:' || (!secure && parsed.protocol === 'http:' && LOOPBACK.has(parsed.hostname))) return parsed;
  throw new Error(`${url}: runtime downloads use https (plain http only to localhost, and never after https)`);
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

// Redirects are followed here, not by fetch, so every hop has to pass checkUrl.
async function open(url: string, signal: AbortSignal, json?: unknown): Promise<Response> {
  const get: RequestInit = { signal, redirect: 'manual', headers: { 'user-agent': 'portler' } };
  let init: RequestInit = json === undefined
    ? get
    : { signal, redirect: 'manual', method: 'POST', headers: { 'user-agent': 'portler', 'content-type': 'application/json' }, body: JSON.stringify(json) };
  let current = url;
  // Once any hop was https, every later one must be too.
  let secure = false;
  for (let hop = 0; ; hop += 1) {
    secure = checkUrl(current, secure).protocol === 'https:' || secure;
    let response: Response;
    try {
      response = await fetch(current, init);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      const cause = (error as Error & { cause?: Error }).cause;
      throw new UnreachableError(`could not reach ${current}: ${cause?.message ?? (error as Error).message}`);
    }
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (location === null) {
      if (!response.ok) throw new UnreachableError(`${current} answered ${response.status} ${response.statusText}`.trim());
      return response;
    }
    await response.body?.cancel();
    if (hop >= MAX_REDIRECTS) throw new Error(`${url}: more than ${MAX_REDIRECTS} redirects`);
    current = new URL(location, current).href;
    // As browsers do: only 307 and 308 repeat a POST.
    if (response.status !== 307 && response.status !== 308) init = get;
  }
}

/** Where `url` redirects to, without following it: one request, checked like any other hop. */
export async function redirectTarget(url: string, signal: AbortSignal): Promise<string> {
  checkUrl(url);
  let response: Response;
  try {
    response = await fetch(url, { signal, redirect: 'manual', headers: { 'user-agent': 'portler' } });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    const cause = (error as Error & { cause?: Error }).cause;
    throw new UnreachableError(`could not reach ${url}: ${cause?.message ?? (error as Error).message}`);
  }
  await response.body?.cancel();
  const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
  if (location === null) throw new UnreachableError(`${url} answered ${response.status} instead of a redirect`);
  return new URL(location, url).href;
}

// A connection that breaks while the body streams is a fetch TypeError ("terminated"); a disk error is not.
function bodyError(error: unknown, url: string): unknown {
  return error instanceof TypeError ? new UnreachableError(`${url}: the connection broke (${error.message})`) : error;
}

/** Release indexes and checksum lists are a few MiB at most. */
const MAX_TEXT_BYTES = 64 * 1024 ** 2;

/** GET, or POST of `json` when given. */
export async function fetchText(url: string, signal?: AbortSignal, json?: unknown): Promise<string> {
  const idle = idleController(signal, url);
  try {
    const response = await open(url, idle.signal, json);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      idle.touch();
      size += (chunk as Uint8Array).byteLength;
      if (size > MAX_TEXT_BYTES) throw new Error(`${displayUrl(url)}: more than ${MAX_TEXT_BYTES / 1024 ** 2} MiB, which no release list or checksum file is`);
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    if (idle.signal.aborted) throw idle.signal.reason;
    throw bodyError(error, url);
  } finally {
    idle.done();
  }
}

/** Larger than any Node.js or Go archive: a server that keeps sending fails instead of filling the disk. */
const MAX_DOWNLOAD_BYTES = 1024 ** 3;

/** Streams `url` into `file` and throws unless its SHA-256 is `sha256`. `onSize` gets the length once the server says it. */
export async function downloadVerified(url: string, file: string, sha256: string, signal?: AbortSignal, onSize?: (bytes: number | undefined) => void): Promise<void> {
  const handle = await fs.open(file, 'w');
  const idle = idleController(signal, url);
  const hash = createHash('sha256');
  try {
    const response = await open(url, idle.signal);
    const length = Number(response.headers.get('content-length'));
    onSize?.(Number.isFinite(length) && length > 0 ? length : undefined);
    // fetch already stops at a declared Content-Length; a chunked answer has no end of its own.
    let received = 0;
    for await (const chunk of response.body ?? []) {
      idle.touch();
      const bytes = chunk as Uint8Array;
      received += bytes.length;
      if (received > MAX_DOWNLOAD_BYTES) throw new Error(`${url} sent more than ${MAX_DOWNLOAD_BYTES} bytes; nothing was installed`);
      hash.update(bytes);
      await handle.write(bytes);
    }
  } catch (error) {
    if (idle.signal.aborted) throw idle.signal.reason;
    throw bodyError(error, url);
  } finally {
    idle.done();
    await handle.close();
  }
  const actual = hash.digest('hex');
  if (actual !== sha256.toLowerCase()) {
    throw new Error(`${url} does not match its published checksum (expected sha256 ${sha256}, got ${actual}); nothing was installed`);
  }
}
