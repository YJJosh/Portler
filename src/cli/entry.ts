import { runProxyDaemon } from '../proxy/daemon.ts';
import { runShareWrapper } from '../share/daemon.ts';

/** The `portler` executable: the CLI, or a hidden daemon Portler starts from itself (src/process/self.ts). The
 * daemons skip runCli, so its output and error handling never change how they exit. */
export async function runPortler(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === '__proxy') return runProxyDaemon(args[0]);
  if (command === '__share') return runShareWrapper(args);
  if (command === '__reap') {
    const { runReaper } = await import('./reap.ts');
    return runReaper(args[0]);
  }
  if (command === '__interactive') {
    const { runAddon } = await import('../interactive/addon.ts');
    try {
      return runAddon(args);
    } catch (error) {
      process.stderr.write(`[portler] error: ${(error as Error).message}\n`);
      process.exitCode = 1;
      return;
    }
  }
  if (command === '__update-check') {
    const update = await import('../update/index.ts');
    // A hard stop: a DNS lookup can hang past the request's timeout.
    setTimeout(() => process.exit(0), 2 * update.CHECK_TIMEOUT_MS).unref();
    return update.runUpdateCheck(args[0]);
  }
  // Loaded only here, so a proxy or share-wrapper process does not load the whole CLI.
  const { runCli } = await import('./index.ts');
  return runCli();
}
