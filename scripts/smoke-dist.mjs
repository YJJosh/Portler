// Checks that the built npm package finds its own entry script, which the proxy, --share and k8s forwards run.
import { existsSync } from 'node:fs';
import { selfCommand } from '../dist/src/process/self.js';

const { args } = selfCommand('__proxy', []);
const entry = args.at(-2);
if (!entry?.endsWith('/dist/bin/portler.js') || !existsSync(entry)) {
  throw new Error(`selfCommand points at ${entry}, not the built dist/bin/portler.js`);
}
