// Builds the interactive app as the one file that a standalone `portler` installs and runs: interactive/ and the npm
// packages it uses, in one CommonJS file that loads only Node's own modules. The same commit gives the same bytes.
// Usage: node --experimental-strip-types scripts/build-interactive.ts [--out dir]
// Needs `npm ci` here and in interactive/. Writes portler-interactive.js for the version in package.json.
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { bundleDiskLoads } from './binary-bundle.ts';
import { bundledPackages, interactiveBundleOptions } from './interactive-bundle.ts';
import { ADDON_FILE, addonHeader } from '../src/interactive/addon.ts';

const root = path.resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: { out: { type: 'string', default: 'dist-bin' } } });
const modules = path.join(root, 'interactive', 'node_modules');
if (!existsSync(modules)) throw new Error('interactive/node_modules is missing: run "npm ci" in interactive/ first');

const readJson = async <T>(file: string): Promise<T> => JSON.parse(await fs.readFile(file, 'utf8')) as T;
const { version } = await readJson<{ version: string }>(path.join(root, 'package.json'));
const node = await readJson<{ version: string }>(path.join(import.meta.dirname, 'binary-node.json'));

const result = await build(interactiveBundleOptions(root, node.version.split('.')[0]!, version));
// esbuild keeps the entry's `#!` line, which is only valid at the very start of a file.
const code = `${addonHeader(version)}\n${result.outputFiles![0]!.text.replace(/^#!.*\n/, '')}`;
// pi-tui names some of Node's modules without `node:`.
const diskLoads = bundleDiskLoads(code).filter((load) => !isBuiltin(/^require\("([^"]+)"\)$/.exec(load)?.[1] ?? ''));
if (diskLoads.length > 0) throw new Error(`the app loads code from disk at run time: ${diskLoads.join(', ')}`);

const MIT = await fs.readFile(path.join(root, 'LICENSE'), 'utf8');

/** A package's licence as it ships it. pi-tui ships none, only `"license": "MIT"` and its author. */
async function notice(dir: string): Promise<string> {
  const { name, ...pkg } = await readJson<{ name: string; version: string; license?: string; author?: string | { name: string } }>(path.join(dir, 'package.json'));
  const file = (await fs.readdir(dir)).find((entry) => /^licen[cs]e/i.test(entry));
  let text = file === undefined ? undefined : await fs.readFile(path.join(dir, file), 'utf8');
  if (text === undefined) {
    const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
    if (pkg.license !== 'MIT' || !author) throw new Error(`${name} has no licence file and is not an MIT package with an author; add its notice by hand`);
    text = MIT.replace(/^Copyright .*$/m, `Copyright (c) ${author}`);
  }
  return `${name} ${pkg.version} (${pkg.license})\n\n${text.trim()}\n`;
}

const notices = [`portler-interactive ${version} (MIT)\n\n${MIT.trim()}\n`];
for (const folder of bundledPackages(result.metafile!.outputs)) notices.push(await notice(path.join(root, 'interactive', folder)));
const footer = `/*\nLicences of the code in this file:\n\n${notices.join('\n----\n\n').replaceAll('*/', '* /')}*/\n`;

const out = path.resolve(root, values.out!);
await fs.mkdir(out, { recursive: true });
const file = path.join(out, ADDON_FILE);
await fs.writeFile(file, `${code}${footer}`);
process.stdout.write(`built ${path.relative(root, file)} (for portler ${version}, ${(await fs.stat(file)).size} bytes)\n`);
