// How scripts/build-binary.ts bundles Portler for the standalone binary, apart so a test can check the bundle.
import type { BuildOptions } from 'esbuild';

/** esbuild options for one CommonJS file: Node 24 runs a single executable's main only as CommonJS. import.meta is
 * empty there, which is fine: every import.meta.url read sits behind a `standalone` check. */
export function bundleOptions(root: string, outfile: string, nodeMajor: string, standalone: { version: string; presets: Record<string, string> }): BuildOptions {
  return {
    absWorkingDir: root,
    entryPoints: ['bin/portler.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: `node${nodeMajor}`,
    outfile,
    legalComments: 'none',
    define: { PORTLER_STANDALONE: JSON.stringify(standalone) },
    logOverride: { 'empty-import-meta': 'silent' },
    logLevel: 'warning',
  };
}

/** Loads the bundle would make from disk at run time. A single executable resolves them next to the path the bundle
 * was built at (a temp folder another local user could create) or in the current folder, so there must be none. */
export function bundleDiskLoads(code: string): string[] {
  const loaders = code.match(/\bimport\s*\(|\bcreateRequire\b|\brequire\.resolve\b|\bdlopen\b/g) ?? [];
  const requires = (code.match(/\brequire\s*\([^)]*\)/g) ?? []).filter((call) => !/^require\s*\(\s*"node:[\w/]+"\s*\)$/.test(call));
  return [...loaders, ...requires];
}
