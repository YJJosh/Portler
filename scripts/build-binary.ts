// Builds the standalone `portler` executable: Portler bundled into one CommonJS file and injected into an official
// Node.js binary as a single executable application (https://nodejs.org/api/single-executable-applications.html).
// Usage: node --experimental-strip-types scripts/build-binary.ts [--out dir] [target ...]
// Targets: linux-x64, linux-arm64, darwin-arm64, darwin-x64 (default: this machine). Writes portler-<target>.tar.gz.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { inject } from 'postject';
import { bundleDiskLoads, bundleOptions } from './binary-bundle.ts';

const root = path.resolve(import.meta.dirname, '..');
const pinned = JSON.parse(await fs.readFile(path.join(import.meta.dirname, 'binary-node.json'), 'utf8')) as {
  version: string;
  sha256: Record<string, string>;
};
const targets = Object.keys(pinned.sha256);

const { values, positionals } = parseArgs({ options: { out: { type: 'string', default: 'dist-bin' } }, allowPositionals: true });
const hostTarget = `${process.platform}-${process.arch}`;
const wanted = positionals.length > 0 ? positionals : [hostTarget];
for (const target of wanted) {
  if (!targets.includes(target)) throw new Error(`unknown target "${target}"; known: ${targets.join(', ')}`);
  if (target.startsWith('darwin-') && process.platform !== 'darwin') throw new Error(`${target} must be built on macOS, which signs it`);
}

const outDir = path.resolve(root, values.out!);
const cacheDir = path.join(root, 'node_modules', '.cache', 'portler-binary');
const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-binary-'));
process.on('exit', () => rmSync(workDir, { recursive: true, force: true }));
await fs.mkdir(cacheDir, { recursive: true });

function run(file: string, args: string[], input?: Buffer): void {
  execFileSync(file, args, input === undefined ? { stdio: 'inherit' } : { input, stdio: ['pipe', 'inherit', 'inherit'] });
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** The official Node.js release for `target`, checked against the hash pinned in binary-node.json. */
const releases = new Map<string, { node: string; license: string }>();

async function nodeRelease(target: string): Promise<{ node: string; license: string }> {
  const known = releases.get(target);
  if (known) return known;
  const name = `node-v${pinned.version}-${target}`;
  const archive = path.join(cacheDir, `${name}.tar.gz`);
  // tar unpacks the very bytes that were hashed: reading the cached file a second time could give other ones.
  let data = existsSync(archive) ? await fs.readFile(archive) : undefined;
  if (data === undefined || sha256(data) !== pinned.sha256[target]) {
    const url = `https://nodejs.org/dist/v${pinned.version}/${name}.tar.gz`;
    process.stdout.write(`downloading ${url}\n`);
    const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`download failed: ${url}: HTTP ${response.status}`);
    data = Buffer.from(await response.arrayBuffer());
    const actual = sha256(data);
    if (actual !== pinned.sha256[target]) throw new Error(`${name}.tar.gz has SHA-256 ${actual}, expected ${pinned.sha256[target]}`);
    // A new name opened with O_EXCL, so the write never follows a symlink that is already there.
    const part = `${archive}.${randomUUID()}.part`;
    await fs.writeFile(part, data, { flag: 'wx' });
    await fs.rename(part, archive);
  }
  const dir = path.join(workDir, 'node', target);
  await fs.mkdir(dir, { recursive: true });
  run('tar', ['-xzf', '-', '-C', dir, `${name}/bin/node`, `${name}/LICENSE`], data);
  const release = { node: path.join(dir, name, 'bin', 'node'), license: path.join(dir, name, 'LICENSE') };
  releases.set(target, release);
  return release;
}

const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as { version: string };
const presetDir = path.join(root, 'presets');
const presets: Record<string, string> = {};
for (const file of (await fs.readdir(presetDir)).filter((name) => name.endsWith('.yml')).sort()) {
  presets[file.slice(0, -'.yml'.length)] = await fs.readFile(path.join(presetDir, file), 'utf8');
}

const bundle = path.join(workDir, 'portler.cjs');
await build(bundleOptions(root, bundle, pinned.version.split('.')[0]!, { version: pkg.version, presets }));
const diskLoads = bundleDiskLoads(await fs.readFile(bundle, 'utf8'));
if (diskLoads.length > 0) throw new Error(`the bundle loads code from disk at run time: ${diskLoads.join(', ')}`);

// The blob comes from the same Node version it is injected into. Without a code cache or snapshot it is the same on
// every platform, so one blob serves all targets.
const builder = process.version === `v${pinned.version}` ? process.execPath : (await nodeRelease(hostTarget)).node;
const blob = path.join(workDir, 'portler.blob');
const seaConfig = path.join(workDir, 'sea-config.json');
await fs.writeFile(
  seaConfig,
  JSON.stringify({
    main: bundle,
    output: blob,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    // NODE_OPTIONS on a machine without Node belongs to the user's services, not to Portler's embedded Node.
    execArgvExtension: 'none',
    // Without it, SIGUSR1 opens the inspector on a port that every local user can connect to.
    execArgv: ['--disable-sigusr1'],
  }),
);
run(builder, ['--experimental-sea-config', seaConfig]);
const blobData = await fs.readFile(blob);

await fs.mkdir(outDir, { recursive: true });
for (const target of wanted) {
  const release = await nodeRelease(target);
  const stage = path.join(workDir, 'stage', target);
  await fs.mkdir(stage, { recursive: true });
  const executable = path.join(stage, 'portler');
  await fs.copyFile(release.node, executable);
  await fs.chmod(executable, 0o755);
  const darwin = target.startsWith('darwin-');
  // macOS kills an arm64 binary whose signature no longer matches, so the injected file is signed again (ad hoc).
  if (darwin) run('codesign', ['--remove-signature', executable]);
  await inject(executable, 'NODE_SEA_BLOB', blobData, {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ...(darwin ? { machoSegmentName: 'NODE_SEA' } : {}),
  });
  // The hardened runtime makes dyld ignore DYLD_INSERT_LIBRARIES, which otherwise crashes Node's lookup of the
  // injected code; V8 still needs JIT memory.
  const entitlements = path.join(import.meta.dirname, 'binary-entitlements.plist');
  if (darwin) run('codesign', ['--sign', '-', '--force', '--options', 'runtime', '--entitlements', entitlements, executable]);

  for (const [from, to] of [[path.join(root, 'LICENSE'), 'LICENSE'], [release.license, 'LICENSE.node']] as const) {
    await fs.copyFile(from, path.join(stage, to));
    await fs.chmod(path.join(stage, to), 0o644);
  }
  const archive = path.join(outDir, `portler-${target}.tar.gz`);
  // Owned by root, so a root `tar -x` does not leave the binary writable by the build user's uid. macOS tar also
  // stores extended attributes that GNU tar warns about when it unpacks the archive.
  const tarOptions = process.platform === 'darwin'
    ? ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root', '--no-xattrs', '--no-mac-metadata']
    : ['--owner=0', '--group=0', '--numeric-owner'];
  run('tar', ['-czf', archive, ...tarOptions, '-C', stage, 'portler', 'LICENSE', 'LICENSE.node']);
  process.stdout.write(`built ${path.relative(root, archive)} (portler ${pkg.version}, Node ${pinned.version})\n`);
}
