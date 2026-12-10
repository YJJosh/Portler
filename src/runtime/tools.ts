/**
 * The runtimes Portler installs, each read from its own project's release index. Adding one means a new entry here:
 * where its versions and checksums are, which file is for which machine, and what it adds to the environment.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchText } from './http.ts';
import { rewriteUrl } from '../net/mirrors.ts';
import type { RuntimeTarget } from './platform.ts';
import { semverOf } from './versions.ts';
import { globalPortlerDir } from '../ports/locations.ts';
import { isObject } from '../util/guards.ts';
import { fnv1aBase36 } from '../util/hash.ts';
import type { EnvMap } from '../types/index.ts';

export interface Artifact {
  url: string;
  sha256: string;
  /** The folder every entry of the archive is under. */
  top: string;
}

export interface Release {
  /** As the index writes it, without a `v` or `go` prefix. */
  version: string;
  lts: boolean;
  /** The release notes call it a security release (Node only). */
  security: boolean;
  /** Whether the index lists a build for `target`. */
  has(target: RuntimeTarget): boolean;
  artifact(target: RuntimeTarget, signal?: AbortSignal): Promise<Artifact>;
}

export interface ToolEnv {
  /** Folders to put first on PATH. */
  paths: string[];
  /** Variables that replace the env's. */
  env: EnvMap;
  /** Variables set only when the env has none. */
  defaults: EnvMap;
}

/** An OSV.dev package the runtime's advisories are filed under. */
export interface OsvPackage {
  ecosystem: string;
  name: string;
  version: string;
}

export interface RuntimeTool {
  name: string;
  /** Where the index and downloads come from: the project's own site. Mirror rules apply when downloading (src/net/mirrors.ts). */
  source(): string;
  indexUrl(): string;
  /** A selector the tool understands, besides an exact version. */
  validSelector(selector: string): boolean;
  selectorHelp: string;
  parseIndex(text: string): Release[];
  /** `lts` and other named selectors; undefined when the selector is a version or prefix. */
  named?(selector: string, releases: readonly Release[]): Release[] | undefined;
  env(installDir: string): ToolEnv;
  osv(version: string): OsvPackage[];
  /** Whether the index marks security releases, which `portler check` looks for. */
  marksSecurityReleases: boolean;
  /** The endoflife.date product and release cycle. */
  endOfLife(version: string): { product: string; cycle: string };
}


function fail(tool: string, version: string, target: RuntimeTarget): Error {
  return new Error(`${tool} ${version} has no download for ${target.os}-${target.arch}${target.libc === 'musl' ? ' (musl)' : ''}`);
}

// ---------------------------------------------------------------------------------------------------------------- node

const nodeChecksums = new Map<string, Promise<Map<string, string>>>();

// A release's checksums never change, so the file is kept: a generated Dockerfile can then be written offline.
async function readShasums(url: string, signal: AbortSignal | undefined, refresh: boolean): Promise<string> {
  const file = path.join(globalPortlerDir(), 'runtimes', 'node', `shasums-${fnv1aBase36(rewriteUrl(url))}.txt`);
  try {
    if (refresh) throw new Error('refresh');
    return await fs.readFile(file, 'utf8');
  } catch {
    const text = await fetchText(url, signal);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(temp, text);
    await fs.rename(temp, file);
    return text;
  }
}

/** SHASUMS256.txt of one release: file name to sha256. Once per release in a Portler process, unless `refresh`. */
function nodeShasums(base: string, version: string, signal?: AbortSignal, refresh = false): Promise<Map<string, string>> {
  const url = `${base}/v${version}/SHASUMS256.txt`;
  let pending = refresh ? undefined : nodeChecksums.get(url);
  if (!pending) {
    pending = readShasums(url, signal, refresh).then((text) => {
      const sums = new Map<string, string>();
      for (const line of text.split('\n')) {
        const match = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
        if (match) sums.set(match[2]!, match[1]!);
      }
      return sums;
    });
    nodeChecksums.set(url, pending);
    pending.catch(() => nodeChecksums.delete(url));
  }
  return pending;
}

// The index lists builds by these names (`osx-arm64-tar`, `linux-x64-musl`); the file is named by the second form.
function nodeBuild(target: RuntimeTarget): { listed: string; file: string } {
  if (target.os === 'darwin') return { listed: `osx-${target.arch}-tar`, file: `darwin-${target.arch}` };
  const suffix = target.libc === 'musl' ? '-musl' : '';
  return { listed: `linux-${target.arch}${suffix}`, file: `linux-${target.arch}${suffix}` };
}

const node: RuntimeTool = {
  name: 'node',
  source: () => 'https://nodejs.org/dist',
  indexUrl() {
    return `${this.source()}/index.json`;
  },
  validSelector: (selector) => selector === 'lts',
  selectorHelp: 'a version such as 24, 24.11 or 24.11.0, or lts',
  parseIndex(text) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('the Node.js index is not a list');
    const base = this.source();
    return parsed.flatMap((entry): Release[] => {
      if (!isObject(entry) || typeof entry.version !== 'string' || !/^v\d/.test(entry.version) || !Array.isArray(entry.files)) return [];
      const version = entry.version.slice(1);
      const files = new Set(entry.files.filter((file): file is string => typeof file === 'string'));
      return [
        {
          version,
          lts: Boolean(entry.lts),
          security: entry.security === true,
          has: (target) => files.has(nodeBuild(target).listed),
          async artifact(target, signal) {
            const file = `node-v${version}-${nodeBuild(target).file}`;
            // A kept file without this build may be a bad answer from earlier: read it once more.
            const sha256 = (await nodeShasums(base, version, signal)).get(`${file}.tar.gz`) ?? (await nodeShasums(base, version, signal, true)).get(`${file}.tar.gz`);
            if (!sha256) throw fail('node', version, target);
            return { url: `${base}/v${version}/${file}.tar.gz`, sha256, top: file };
          },
        },
      ];
    });
  },
  named: (selector, releases) => (selector === 'lts' ? releases.filter((release) => release.lts) : undefined),
  marksSecurityReleases: true,
  env: (dir) => ({ paths: [`${dir}/bin`], env: {}, defaults: {} }),
  osv: (version) => [{ ecosystem: 'GIT', name: 'https://github.com/nodejs/node', version }],
  endOfLife: (version) => ({ product: 'nodejs', cycle: version.split('.')[0]! }),
};

// ------------------------------------------------------------------------------------------------------------------ go

const GO_ARCH = { x64: 'amd64', arm64: 'arm64' } as const;
/** Where go.dev/dl sends each download. Named here, so a mirror rule for it also works in an image build, where curl
 * follows redirects without Portler's rules. */
const GO_DOWNLOADS = 'https://dl.google.com/go';

const go: RuntimeTool = {
  name: 'go',
  source: () => 'https://go.dev/dl',
  indexUrl() {
    return `${this.source()}/?mode=json&include=all`;
  },
  validSelector: () => false,
  selectorHelp: 'a version such as 1.27 or 1.27.4',
  parseIndex(text) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('the Go index is not a list');
    return parsed.flatMap((entry): Release[] => {
      if (!isObject(entry) || typeof entry.version !== 'string' || !entry.version.startsWith('go') || !Array.isArray(entry.files)) return [];
      const version = entry.version.slice(2);
      const files: unknown[] = entry.files;
      const find = (target: RuntimeTarget) =>
        files.find(
          (file): file is { filename: string; sha256: string } =>
            isObject(file) &&
            file.kind === 'archive' &&
            file.os === target.os &&
            file.arch === GO_ARCH[target.arch] &&
            typeof file.filename === 'string' &&
            /^[\w.-]+\.tar\.gz$/.test(file.filename) &&
            typeof file.sha256 === 'string' &&
            /^[0-9a-f]{64}$/.test(file.sha256),
        );
      return [
        {
          version,
          lts: false,
          security: false,
          has: (target) => find(target) !== undefined,
          async artifact(target) {
            const file = find(target);
            if (!file) throw fail('go', version, target);
            return { url: `${GO_DOWNLOADS}/${file.filename}`, sha256: file.sha256, top: 'go' };
          },
        },
      ];
    });
  },
  marksSecurityReleases: false,
  // GOTOOLCHAIN=local keeps a `toolchain` line in go.mod from fetching another Go than the one asked for.
  env: (dir) => ({ paths: [`${dir}/bin`], env: { GOROOT: dir }, defaults: { GOTOOLCHAIN: 'local' } }),
  // OSV files Go advisories by SemVer: 1.20 is 1.20.0. The standard library and the go command are two packages.
  osv: (version) => {
    const semver = semverOf(version);
    return semver === undefined
      ? []
      : [
          { ecosystem: 'Go', name: 'stdlib', version: semver },
          { ecosystem: 'Go', name: 'toolchain', version: semver },
        ];
  },
  endOfLife: (version) => ({ product: 'go', cycle: version.split('.').slice(0, 2).join('.').replace(/(rc|beta)\d+$/, '') }),
};

/** `['node', '24']` for `node@24`. */
export function splitEntry(entry: string): [string, string] {
  const at = entry.lastIndexOf('@');
  return [entry.slice(0, at), entry.slice(at + 1)];
}

export const RUNTIME_TOOLS: Readonly<Record<string, RuntimeTool>> = { node, go };

export function runtimeTool(name: string): RuntimeTool {
  const tool = Object.hasOwn(RUNTIME_TOOLS, name) ? RUNTIME_TOOLS[name] : undefined;
  if (!tool) throw new Error(`Portler cannot install "${name}"; it installs ${Object.keys(RUNTIME_TOOLS).join(' and ')}`);
  return tool;
}
