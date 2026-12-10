// Proxy process spawned by `up` as the hidden `portler __proxy <options>`, tracked and stopped like a service.
// Its one argument is the JSON-encoded ProxyServerOptions.
import { urlHostForm } from '../share/tailnet.ts';
import { followAssignments, isProxyServerOptions, PROXY_LISTENING, startProxyServer, startProxyShareServers } from './server.ts';

function fail(message: string): never {
  process.stderr.write(`portler proxy: ${message}\n`);
  process.exit(1);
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
    process.send?.(PROXY_LISTENING);
    process.disconnect?.();
  } catch (error) {
    fail((error as Error).message);
  }
}
