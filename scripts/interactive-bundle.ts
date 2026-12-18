// How scripts/build-interactive.ts bundles interactive/ into the one file a `portler` binary runs (src/interactive/addon.ts).
import path from 'node:path';
import type { BuildOptions, Plugin } from 'esbuild';
import { ADDON_FILE } from '../src/interactive/addon.ts';

/** pi-tui looks for its native helpers (clipboard, modifier keys) in node_modules and next to the executable. The app
 * uses neither, and the add-on must load no code from disk. */
const noNativeHelpers: Plugin = {
  name: 'no-native-helpers',
  setup(build) {
    build.onLoad({ filter: /[\\/]pi-tui[\\/]dist[\\/]native-platform\.js$/ }, () => ({
      contents: 'export function getNativePlatformHelper() {}\nexport function getNativeClipboard() {}\n',
    }));
    build.onLoad({ filter: /[\\/]pi-tui[\\/]dist[\\/]native-module-path\.js$/ }, () => ({ contents: 'export function getNativeModuleCandidates() { return []; }\n' }));
  },
};

/** esbuild options for one CommonJS file that starts the app. `version` is the Portler it belongs to. */
export function interactiveBundleOptions(root: string, nodeMajor: string, version: string): BuildOptions {
  return {
    absWorkingDir: path.join(root, 'interactive'),
    entryPoints: ['bin/portler-interactive.ts'],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    target: `node${nodeMajor}`,
    outfile: ADDON_FILE,
    legalComments: 'none',
    define: { PORTLER_ADDON_VERSION: JSON.stringify(version) },
    plugins: [noNativeHelpers],
    logOverride: { 'empty-import-meta': 'silent' },
    logLevel: 'warning',
  };
}

/** The folders of the npm packages whose code is in the bundle, from esbuild's metafile: relative to interactive/. */
export function bundledPackages(outputs: Record<string, { inputs: Record<string, { bytesInOutput: number }> }>): string[] {
  const inputs = Object.values(outputs).flatMap((output) => Object.entries(output.inputs));
  const folders = inputs.flatMap(([file, { bytesInOutput }]) => (bytesInOutput > 0 ? [/^(.*(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1] ?? ''] : []));
  return [...new Set(folders.filter(Boolean))].sort();
}
