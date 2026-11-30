/** Downloads for runtimes: HTTPS only (plain HTTP to this machine, for a local mirror), with an idle timeout. */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';

/** No byte for this long ends a request: a stalled connection fails instead of hanging `up`. */
const IDLE_TIMEOUT_MS = 30_000;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function checkUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`"${url}" is not a URL`);
  }
  if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOOPBACK.has(parsed.hostname))) return parsed;
  throw new Error(`${url}: runtime downloads use https (plain http only to localhost)`);
}

/** Aborts when `signal` does, or after IDLE_TIMEOUT_MS without `touch()`. */
function idleController(signal: AbortSignal | undefined, url: string): { signal: AbortSignal; touch: () => void; done: () => void } {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const touch = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error(`${url}: no data for ${IDLE_TIMEOUT_MS / 1000} s`)), IDLE_TIMEOUT_MS);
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

async function open(url: string, signal: AbortSignal, json?: unknown): Promise<Response> {
  checkUrl(url);
  let response: Response;
  try {
    response = await fetch(
      url,
      json === undefined
        ? { signal, headers: { 'user-agent': 'portler' } }
        : { signal, method: 'POST', headers: { 'user-agent': 'portler', 'content-type': 'application/json' }, body: JSON.stringify(json) },
    );
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    const cause = (error as Error & { cause?: Error }).cause;
    throw new Error(`could not reach ${url}: ${cause?.message ?? (error as Error).message}`);
  }
  // A redirect must not leave https either.
  if (response.url) checkUrl(response.url);
  if (!response.ok) throw new Error(`${url} answered ${response.status} ${response.statusText}`.trim());
  return response;
}

/** GET, or POST of `json` when given. */
export async function fetchText(url: string, signal?: AbortSignal, json?: unknown): Promise<string> {
  const idle = idleController(signal, url);
  try {
    const response = await open(url, idle.signal, json);
    const chunks: Buffer[] = [];
    for await (const chunk of response.body ?? []) {
      idle.touch();
      chunks.push(Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    if (idle.signal.aborted) throw idle.signal.reason;
    throw error;
  } finally {
    idle.done();
  }
}

/** Streams `url` into `file` and throws unless its SHA-256 is `sha256`. `onSize` gets the length once the server says it. */
export async function downloadVerified(url: string, file: string, sha256: string, signal?: AbortSignal, onSize?: (bytes: number | undefined) => void): Promise<void> {
  const idle = idleController(signal, url);
  const handle = await fs.open(file, 'w');
  const hash = createHash('sha256');
  try {
    const response = await open(url, idle.signal);
    const length = Number(response.headers.get('content-length'));
    onSize?.(Number.isFinite(length) && length > 0 ? length : undefined);
    for await (const chunk of response.body ?? []) {
      idle.touch();
      const bytes = chunk as Uint8Array;
      hash.update(bytes);
      await handle.write(bytes);
    }
  } catch (error) {
    if (idle.signal.aborted) throw idle.signal.reason;
    throw error;
  } finally {
    idle.done();
    await handle.close();
  }
  const actual = hash.digest('hex');
  if (actual !== sha256.toLowerCase()) {
    throw new Error(`${url} does not match its published checksum (expected sha256 ${sha256}, got ${actual}); nothing was installed`);
  }
}
