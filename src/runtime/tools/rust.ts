/**
 * Rust as rustup installs it, without rustup: the version list is mise's (mise-versions.jdx.dev); each release's
 * manifest (static.rust-lang.org/dist/channel-rust-<version>.toml) lists every component's file with its SHA-256.
 * Portler installs the components of rustup's default profile but the docs: rustc, cargo, the standard library,
 * clippy and rustfmt, into one folder.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, keptUsable, type Artifact, type Release, type RuntimeTool } from '../tool.ts';
import type { RuntimeTarget } from '../platform.ts';

const DIST = 'https://static.rust-lang.org/dist';

function triple(target: RuntimeTarget): string {
  const arch = target.arch === 'arm64' ? 'aarch64' : 'x86_64';
  return target.os === 'darwin' ? `${arch}-apple-darwin` : `${arch}-unknown-linux-${target.libc === 'musl' ? 'musl' : 'gnu'}`;
}

/** The package, its folder inside its archive, and whether a release may lack it (clippy came with 1.29). */
function components(target: RuntimeTarget): Array<{ pkg: string; dir: string; optional: boolean }> {
  return [
    { pkg: 'rustc', dir: 'rustc', optional: false },
    { pkg: 'cargo', dir: 'cargo', optional: false },
    { pkg: 'rust-std', dir: `rust-std-${triple(target)}`, optional: false },
    { pkg: 'clippy-preview', dir: 'clippy-preview', optional: true },
    { pkg: 'rustfmt-preview', dir: 'rustfmt-preview', optional: true },
  ];
}

type Manifest = Map<string, Map<string, string>>;

/** The `[pkg.<name>.target.<triple>]` tables of a channel manifest, by `<name>/<triple>`; other tables are left out. */
export function parseRustManifest(text: string): Manifest {
  const tables: Manifest = new Map();
  let current: Map<string, string> | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const header = /^\[pkg\.([\w-]+)\.target\.([\w-]+)\]$/.exec(line);
    if (header) {
      current = new Map();
      tables.set(`${header[1]}/${header[2]}`, current);
      continue;
    }
    if (line.startsWith('[')) {
      current = undefined;
      continue;
    }
    const pair = /^([\w-]+)\s*=\s*(?:"([^"\\]*)"|(true|false))$/.exec(line);
    if (pair && current) current.set(pair[1]!, pair[2] ?? pair[3]!);
  }
  return tables;
}

function artifactOf(table: Map<string, string> | undefined, dir: string): Artifact | undefined {
  if (table?.get('available') !== 'true') return undefined;
  const xz = table.get('xz_url');
  const url = xz ?? table.get('url');
  const hash = xz ? table.get('xz_hash') : table.get('hash');
  if (!url || !hash || !/^https:\/\/[^/]+\/[\w./+-]+\.tar\.(gz|xz)$/.test(url) || !/^[0-9a-f]{64}$/.test(hash)) return undefined;
  const top = url.slice(url.lastIndexOf('/') + 1).replace(/\.tar\.(gz|xz)$/, '');
  return { url, checksum: { algorithm: 'sha256', hex: hash }, format: xz ? 'tar.xz' : 'tar.gz', root: `${top}/${dir}`, skip: ['manifest.in'] };
}

export const rust: RuntimeTool = {
  name: 'rust',
  source: () => 'https://mise-versions.jdx.dev',
  indexUrl() {
    return `${this.source()}/rust`;
  },
  validSelector: () => false,
  selectorHelp: 'a version such as 1, 1.83 or 1.83.0',
  parseIndex(text) {
    return text.split('\n').flatMap((line): Release[] => {
      const version = line.trim();
      if (!/^\d+\.\d+\.\d+$/.test(version)) return [];
      return [
        {
          version,
          lts: false,
          security: false,
          has: () => true,
          async artifacts(target, signal) {
            const artifacts = await keptUsable('rust', `${DIST}/channel-rust-${version}.toml`, signal, (text) => {
              const manifest = parseRustManifest(text);
              const found: Artifact[] = [];
              for (const component of components(target)) {
                const artifact = artifactOf(manifest.get(`${component.pkg}/${triple(target)}`), component.dir);
                if (artifact) found.push(artifact);
                else if (!component.optional) return undefined;
              }
              return found;
            });
            if (!artifacts) throw fail('rust', version, target);
            return artifacts;
          },
        },
      ];
    });
  },
  marksSecurityReleases: false,
  bins: ['bin/rustc', 'bin/cargo'],
  // rustc links with the system C compiler.
  aptPackages: ['gcc', 'libc6-dev'],
  // rust-objcopy (stripping) and rust-lld load libLLVM from lib/rustlib/<triple>/lib, but it is in lib. rustup sets
  // DYLD_FALLBACK_LIBRARY_PATH or LD_LIBRARY_PATH instead, which macOS drops at protected programs such as /bin/sh.
  async prepare(home, target) {
    const lib = path.join(home, 'lib');
    const names = (await fs.readdir(lib).catch(() => [])).filter((name) => name.startsWith('libLLVM') && /\.(dylib|so)(\.|$)/.test(name));
    for (const name of names) {
      // Fails when the link exists already, or the folder is read-only: the install stays as it was.
      await fs.symlink(`../../../${name}`, path.join(lib, 'rustlib', triple(target), 'lib', name)).catch(() => {});
    }
  },
  env: (dir) => ({ paths: [`${dir}/bin`], env: {}, defaults: {} }),
  endOfLife: (version) => ({ product: 'rust', cycle: version.split('.').slice(0, 2).join('.') }),
};
