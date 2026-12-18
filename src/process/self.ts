import { fileURLToPath } from 'node:url';
import { standalone } from '../standalone.ts';

// Only the type-stripping flags a dev checkout needs: flags like --inspect must not be inherited.
export function typeStrippingArgs(): string[] {
  return process.execArgv.filter((arg) => arg.includes('strip-types') || arg.includes('transform-types'));
}

/** How to start this Portler again: the standalone binary runs itself; otherwise Node runs this package's entry
 * script, found from this module, not from argv. */
export function selfInvocation(): { file: string; args: string[] } {
  // A Node single executable sets argv[1] to the name it was started as, so it takes the command directly.
  if (standalone) return { file: process.execPath, args: [] };
  const entry = import.meta.url.endsWith('.ts') ? '../../bin/portler.ts' : '../../bin/portler.js';
  return { file: process.execPath, args: [...typeStrippingArgs(), fileURLToPath(new URL(entry, import.meta.url))] };
}

/** How to run a hidden Portler command (`__proxy`, `__share`, `__k8s-forward`, `__reap`) in a new process. */
export function selfCommand(command: string, args: string[]): { file: string; args: string[] } {
  const self = selfInvocation();
  return { file: self.file, args: [...self.args, command, ...args] };
}
