// Builds the standalone `portler` executable: Portler bundled into one CommonJS file and injected into an official
// Node.js binary as a single executable application (https://nodejs.org/api/single-executable-applications.html).
// Usage: node --experimental-strip-types scripts/build-binary.ts [--out dir] [target ...]
// Targets: linux-x64, linux-arm64, darwin-arm64, darwin-x64 (default: this machine). Writes portler-<target>.tar.gz
// and its CycloneDX SBOM portler-<target>.cdx.json. The same commit gives the same bytes: file times come from
// SOURCE_DATE_EPOCH (default: the time of the checked-out commit).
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

function output(file: string, args: string[]): Buffer {
  return execFileSync(file, args, { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1024 ** 3 });
}

/** Seconds since 1970 that every file in the archive and the SBOM carry. */
function sourceDateEpoch(): number {
  let text = process.env.SOURCE_DATE_EPOCH;
  if (text === undefined) {
    try {
      text = output('git', ['-C', root, 'log', '-1', '--format=%ct']).toString().trim();
    } catch {
      throw new Error('no commit time to give the files: build from a git checkout, or set SOURCE_DATE_EPOCH');
    }
  }
  if (!/^\d+$/.test(text)) throw new Error(`SOURCE_DATE_EPOCH must be whole seconds since 1970, got "${text}"`);
  return Number(text);
}
const epoch = sourceDateEpoch();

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
// every platform, so one blob serves all targets. It is always the checked official release, never a Node of the same
// version from elsewhere: it also compresses the archives and reports the libraries for the SBOM.
const builder = (await nodeRelease(hostTarget)).node;
const blob = path.join(workDir, 'portler.blob');
const seaConfig = path.join(workDir, 'sea-config.json');
await fs.writeFile(
  seaConfig,
  JSON.stringify({
    // The blob keeps this name as written: a relative one, so no temporary folder name ends up in the binary.
    main: path.basename(bundle),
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
// NODE_OPTIONS is meant for the Node that runs this script; the pinned one may not take it.
const builderEnv = { ...process.env, NODE_OPTIONS: undefined };
execFileSync(builder, ['--experimental-sea-config', seaConfig], { cwd: workDir, stdio: 'inherit', env: builderEnv });
const blobData = await fs.readFile(blob);

// Libraries built into Node.js, as the pinned Node reports them. ABI levels, data and entries without a version are
// left out.
const notLibraries = new Set(['node', 'modules', 'napi', 'unicode', 'cldr', 'tz']);
const nodeVersions = JSON.parse(execFileSync(builder, ['-p', 'JSON.stringify(process.versions)'], { env: builderEnv }).toString()) as Record<string, string>;
const nodeLibraries = Object.entries(nodeVersions)
  .filter(([name, version]) => version !== '' && !notLibraries.has(name))
  .sort(([a], [b]) => (a < b ? -1 : 1));

// What vulnerability scanners match on, for the libraries that have a known one.
const NPM_LIBRARIES = new Set(['acorn', 'amaro', 'cjs_module_lexer', 'undici']);

function libraryIds(name: string, version: string): { purl?: string; cpe?: string } {
  if (NPM_LIBRARIES.has(name)) return { purl: `pkg:npm/${name.replaceAll('_', '-')}@${version}` };
  if (name === 'openssl') return { cpe: `cpe:2.3:a:openssl:openssl:${version}:*:*:*:*:*:*:*` };
  return {};
}

/** A CycloneDX 1.6 SBOM for one archive: the executable, the Node.js release it is built on, and Node's libraries. */
function sbom(target: string, files: Array<{ name: string; data: Buffer }>): string {
  const portlerRef = `pkg:npm/portler@${pkg.version}`;
  const nodeName = `node-v${pinned.version}-${target}.tar.gz`;
  const nodeRef = `pkg:generic/node@${pinned.version}`;
  const document = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: {
      timestamp: new Date(epoch * 1000).toISOString().replace('.000Z', 'Z'),
      component: {
        type: 'application',
        'bom-ref': portlerRef,
        name: 'portler',
        version: pkg.version,
        description: `standalone portler executable for ${target}`,
        licenses: [{ license: { id: 'MIT' } }],
        purl: portlerRef,
        externalReferences: [{ type: 'vcs', url: 'https://github.com/YJJosh/Portler' }],
      },
      properties: [{ name: 'portler:target', value: target }],
    },
    components: [
      ...files.map(({ name, data }) => ({
        type: 'file',
        'bom-ref': `file:${name}`,
        name,
        hashes: [{ alg: 'SHA-256', content: sha256(data) }],
      })),
      {
        type: 'application',
        'bom-ref': nodeRef,
        name: 'node',
        version: pinned.version,
        description: 'Node.js runtime built into the portler executable',
        licenses: [{ license: { id: 'MIT' } }],
        purl: nodeRef,
        cpe: `cpe:2.3:a:nodejs:node.js:${pinned.version}:*:*:*:*:*:*:*`,
        hashes: [{ alg: 'SHA-256', content: pinned.sha256[target]! }],
        externalReferences: [{ type: 'distribution', url: `https://nodejs.org/dist/v${pinned.version}/${nodeName}` }],
        components: nodeLibraries.map(([name, version]) => ({ type: 'library', 'bom-ref': `node:${name}`, name, version, ...libraryIds(name, version) })),
      },
    ],
    dependencies: [
      { ref: portlerRef, dependsOn: [nodeRef] },
      { ref: nodeRef, dependsOn: nodeLibraries.map(([name]) => `node:${name}`) },
    ],
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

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
  if (darwin) run('codesign', ['--sign', '-', '--force', executable]);

  for (const [from, to] of [[path.join(root, 'LICENSE'), 'LICENSE'], [release.license, 'LICENSE.node']] as const) {
    await fs.copyFile(from, path.join(stage, to));
    await fs.chmod(path.join(stage, to), 0o644);
  }
  const names = ['portler', 'LICENSE', 'LICENSE.node'];
  for (const name of names) await fs.utimes(path.join(stage, name), epoch, epoch);
  const archive = path.join(outDir, `portler-${target}.tar.gz`);
  // Owned by root, so a root `tar -x` does not leave the binary writable by the build user's uid. macOS tar also
  // stores extended attributes that GNU tar warns about when it unpacks the archive. ustar holds no access or change
  // times, and the names are listed in a fixed order.
  const tarOptions = process.platform === 'darwin'
    ? ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root', '--no-xattrs', '--no-mac-metadata']
    : ['--owner=0', '--group=0', '--numeric-owner'];
  const tarData = output('tar', ['-cf', '-', '--format', 'ustar', ...tarOptions, '-C', stage, ...names]);
  // The pinned Node compresses, so the bytes do not depend on the Node that runs this script. Its zlib writes no file
  // name and a zero time into the gzip header.
  const gzip = 'process.stdout.write(require("node:zlib").gzipSync(require("node:fs").readFileSync(0), { level: 9 }))';
  await fs.writeFile(archive, execFileSync(builder, ['-e', gzip], { input: tarData, maxBuffer: 1024 ** 3, env: builderEnv }));
  const files = await Promise.all(names.map(async (name) => ({ name, data: await fs.readFile(path.join(stage, name)) })));
  const sbomFile = path.join(outDir, `portler-${target}.cdx.json`);
  await fs.writeFile(sbomFile, sbom(target, files));
  process.stdout.write(`built ${path.relative(root, archive)} and ${path.basename(sbomFile)} (portler ${pkg.version}, Node ${pinned.version})\n`);
}
