// Proxy process spawned by `up` as the hidden `portler __proxy <options>`, tracked and stopped like a service.
// Its one argument is the JSON-encoded ProxyServerOptions.
import fs from 'node:fs';
import { urlHostForm } from '../share/tailnet.ts';
import { projectStatePath } from '../state/index.ts';
import { recordedBackends } from './backends.ts';
import { followAssignments, isProxyServerOptions, PROXY_LISTENING, startProxyServer, startProxyShareServers } from './server.ts';

function fail(message: string): never {
  process.stderr.write(`portler proxy: ${message}\n`);
  process.exit(1);
}

/**
 * Calls `onGone` once this proxy's project stops recording it: its folder was deleted, moved or replaced, or its
 * `.portler/` removed. Counts only once `pids.json` listed `pid` (`up` records it after the start) or `settled()` says
 * the command that started it is gone, only while `active()` holds, and only on two checks in a row, so a brief hiccup
 * does not count. Checks every `intervalMs` (more often until it is listed), never two at once.
 */
export function watchProjectRecord(
  project: string,
  pid: number,
  onGone: () => void,
  options: { intervalMs?: number; active?: () => boolean; settled?: () => boolean } = {},
): () => void {
  const file = projectStatePath(project, 'pids.json');
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let seen = false;
  let misses = 0;
  // undefined: cannot tell (unreadable, or caught mid-way by another writer).
  const listed = async (): Promise<boolean | undefined> => {
    let text: string;
    try {
      text = await fs.promises.readFile(file, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? false : undefined;
    }
    let services: unknown;
    try {
      services = (JSON.parse(text) as { services?: unknown } | null)?.services;
    } catch {
      return undefined;
    }
    if (!isRecord(services)) return undefined;
    return Object.values(services).some((entry) => isRecord(entry) && entry.pid === pid);
  };
  const check = async (): Promise<void> => {
    const now = await listed();
    if (stopped) return;
    if (now === true) seen = true;
    const counts = seen || (options.settled?.() ?? false);
    misses = now === false && counts && (options.active?.() ?? true) ? misses + 1 : 0;
    if (misses >= 2) {
      stopped = true;
      onGone();
      return;
    }
    const interval = options.intervalMs ?? 5_000;
    timer = setTimeout(() => void check(), seen ? interval : Math.min(interval, 250));
  };
  void check();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOptions(rawOptions: string | undefined): unknown {
  if (!rawOptions) fail('missing options argument');
  try {
    return JSON.parse(rawOptions) as unknown;
  } catch (error) {
    fail(`invalid options JSON: ${(error as Error).message}`);
  }
}

export async function runProxyDaemon(rawOptions: string | undefined): Promise<void> {
  // The command that started it, read before anything can wait.
  const parent = process.ppid;
  const options = parseOptions(rawOptions);
  if (!isProxyServerOptions(options)) fail('invalid proxy options');

  try {
    const findBackend = options.follow ? recordedBackends(options.follow.project) : undefined;
    const server = await startProxyServer(options, findBackend);
    server.on('error', (error) => fail(error.message));
    process.stdout.write(`listening on http://${options.host}:${options.port}\n`);
    for (const shared of await startProxyShareServers(options, findBackend)) {
      shared.on('error', (error) => fail(error.message));
      const address = shared.address();
      if (address && typeof address === 'object') process.stdout.write(`shared on ${urlHostForm(address.address)}:${address.port}\n`);
    }
    const printRoute = (route: (typeof options.routes)[number]): void => {
      process.stdout.write(`route ${route.prefix} -> ${route.service} (${route.host}:${route.port})\n`);
    };
    options.routes.forEach(printRoute);
    if (options.follow) followAssignments(options.routes, options.follow, printRoute);
    // Once its project no longer records it, no `down` can find it any more: it stops itself. Under a foreground `up`
    // that `up` stops it, unless it was killed and left this proxy behind (its parent changed). Once the starting
    // command is gone, it recorded everything it would.
    if (options.follow) {
      const { project } = options.follow;
      const orphaned = (): boolean => process.ppid !== parent;
      watchProjectRecord(project, process.pid, () => {
        process.stderr.write(`portler proxy: ${project} no longer records this proxy; stopping\n`);
        process.exit(0);
      }, { active: () => options.detached === true || orphaned(), settled: orphaned });
    }
    process.send?.(PROXY_LISTENING);
    process.disconnect?.();
  } catch (error) {
    fail((error as Error).message);
  }
}
