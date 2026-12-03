import { runProxyDaemon } from '../proxy/daemon.ts';
import { runShareWrapper } from '../share/daemon.ts';

/** The `portler` executable: the CLI, or a hidden daemon Portler starts from itself (src/process/self.ts). The
 * daemons skip runCli, so its output and error handling never change how they exit. */
export async function runPortler(argv = process.argv.slice(2)): Promise<void> {
  const [command, ...args] = argv;
  if (command === '__proxy') return runProxyDaemon(args[0]);
  if (command === '__share') return runShareWrapper(args);
  // Loaded only here, so a proxy or share-wrapper process does not load the whole CLI.
  const { runCli } = await import('./index.ts');
  return runCli();
}
