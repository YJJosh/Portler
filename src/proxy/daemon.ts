// Proxy process spawned by `up` as the hidden `portler __proxy <options>`, tracked and stopped like a service.
// Its one argument is the JSON-encoded ProxyServerOptions.
import fs from 'node:fs';
import { urlHostForm } from '../share/tailnet.ts';
import { followAssignments, isProxyServerOptions, PROXY_LISTENING, startProxyServer, startProxyShareServers } from './server.ts';

function fail(message: string): never {
  process.stderr.write(`portler proxy: ${message}\n`);
  process.exit(1);
}

/**
 * Calls `onGone` once `project` is gone (deleted, or a worktree removed) or replaced by another folder at that path, on
 * two checks in a row, so a brief rename or mount hiccup does not count. Only ENOENT and ENOTDIR count as gone: an
 * unreadable folder may still be there. Checks every `intervalMs`, never two at once.
 */
export function watchProjectFolder(project: string, onGone: () => void, intervalMs = 5_000): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let identity: string | undefined;
  let misses = 0;
  const check = async (): Promise<void> => {
    const seen = await fs.promises.stat(project).then(
      // Linux reuses a freed inode number at once; the birth time tells a new folder apart (0 where unsupported).
      (stat) => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`,
      (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' || error.code === 'ENOTDIR' ? null : undefined),
    );
    if (stopped) return;
    if (seen === null || (seen !== undefined && identity !== undefined && seen !== identity)) misses += 1;
    else {
      misses = 0;
      identity ??= seen;
    }
    if (misses >= 2) {
      stopped = true;
      onGone();
      return;
    }
    timer = setTimeout(() => void check(), intervalMs);
  };
  void check();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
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
  const options = parseOptions(rawOptions);
  if (!isProxyServerOptions(options)) fail('invalid proxy options');

  try {
    const server = await startProxyServer(options);
    server.on('error', (error) => fail(error.message));
    process.stdout.write(`listening on http://${options.host}:${options.port}\n`);
    for (const shared of await startProxyShareServers(options)) {
      shared.on('error', (error) => fail(error.message));
      const address = shared.address();
      if (address && typeof address === 'object') process.stdout.write(`shared on ${urlHostForm(address.address)}:${address.port}\n`);
    }
    const printRoute = (route: (typeof options.routes)[number]): void => {
      process.stdout.write(`route ${route.prefix} -> ${route.service} (${route.host}:${route.port})\n`);
    };
    options.routes.forEach(printRoute);
    if (options.follow) followAssignments(options.routes, options.follow, printRoute);
    // Its pids.json went with the folder, so no `down` can stop it any more: it stops itself. A foreground `up` stops it.
    if (options.follow && options.detached === true) {
      const { project } = options.follow;
      watchProjectFolder(project, () => {
        process.stderr.write(`portler proxy: ${project} is gone; stopping\n`);
        process.exit(0);
      });
    }
    process.send?.(PROXY_LISTENING);
    process.disconnect?.();
  } catch (error) {
    fail((error as Error).message);
  }
}
