/** The bundle the standalone binary runs: it must not load code from disk at run time. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { build } from 'esbuild';
import { bundleDiskLoads, bundleOptions } from '../scripts/binary-bundle.ts';

describe('standalone bundle', () => {
  it('loads only Node built-ins, so the binary never runs a file from its build folder or the current folder', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-bundle-'));
    try {
      const outfile = path.join(dir, 'portler.cjs');
      await build(bundleOptions(path.resolve(import.meta.dirname, '..'), outfile, '24', { version: '0.0.0', presets: {} }));
      assert.deepEqual(bundleDiskLoads(await fs.readFile(outfile, 'utf8')), []);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('reports dynamic imports and requires of anything but a node: built-in', () => {
    const code =
      'require("node:fs"); require("node:fs/promises"); import("./x.js"); require("./y.cjs"); require(name); require("fs");' +
      ' (0, m.createRequire)(__filename)("./z.js"); require.resolve("./r"); process.dlopen(m, "./a.node");';
    assert.deepEqual(bundleDiskLoads(code), [
      'import(',
      'createRequire',
      'require.resolve',
      'dlopen',
      'require("./y.cjs")',
      'require(name)',
      'require("fs")',
    ]);
  });
});
