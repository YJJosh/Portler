/**
 * `mise:<tool>@<version>`: any tool mise installs (`mise:jq@1.7`, `mise:aqua:cli/cli@2`), installed by a mise binary
 * of a fixed version that Portler downloads and checks against the checksums below before it ever runs. That mise
 * reads no config, keeps its files under the global runtimes folder, and is never on PATH.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { hostTarget, type RuntimeTarget } from '../platform.ts';
import { compareVersions, isExact, matchesSelector, type VersionScheme } from '../versions.ts';
import type { Release, RuntimeTool } from '../tool.ts';
import { extraCaFiles, trustedCertificates } from '../../net/ca.ts';
import { loginFor, mirrorHosts, mirrorRules } from '../../net/mirrors.ts';
import { proxyEnv } from '../../net/proxy.ts';
import { userNetwork } from '../../net/settings.ts';
import { globalStatePath } from '../../ports/locations.ts';

/** The mise Portler runs. A new version needs the SHA-256 of each file from its release's SHASUMS256.txt. */
export const MISE_VERSION = '2026.12.6';
const MISE_SHA256: Readonly<Record<string, string>> = {
  'linux-x64': '073b574ef96a105ce36b0a7cfd714f5f2030b4da6639a5189e08cf95d32377a8',
  'linux-arm64': 'b9feb492d97f0005cb26c6f3be4a7f217cd14937be6d3eae1214254e1cf2a8b6',
  'linux-x64-musl': '63f11b397341161da357890df744606eae4734f8adfa9253ffefc6c106590424',
  'linux-arm64-musl': 'e32ee2b14b1576ec934e1faf711b087f2a38b85404cf47cda388bc5d22948986',
  'macos-x64': '048b6f7858c66efc1d862911045a2df51dfaa2f2b13f8fbdb7ddf5af7506a9d9',
  'macos-arm64': '6d227bb105a16b01d4a60b3c91c2a9e65787657dbefb30c5569b66548d064e51',
};

function miseTarget(target: RuntimeTarget): string {
  return `${target.os === 'darwin' ? 'macos' : 'linux'}-${target.arch}${target.libc === 'musl' ? '-musl' : ''}`;
}

/** The mise binary itself, installed like any runtime (`runtimes/mise/<version>-<machine>/bin/mise`). */
export const miseBinary: RuntimeTool = {
  name: 'mise',
  source: () => 'https://github.com/jdx/mise',
  indexUrl: () => 'https://github.com/jdx/mise/releases',
  validSelector: () => false,
  selectorHelp: MISE_VERSION,
  parseIndex: () => [miseRelease],
  bins: ['bin/mise'],
  env: () => ({ paths: [], env: {}, defaults: {} }),
  marksSecurityReleases: false,
};

export const miseRelease: Release = {
  version: MISE_VERSION,
  lts: false,
  security: false,
  has: (target) => Object.hasOwn(MISE_SHA256, miseTarget(target)),
  async artifacts(target) {
    const name = `mise-v${MISE_VERSION}-${miseTarget(target)}.tar.gz`;
    return [
      {
        url: `https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/${name}`,
        checksum: { algorithm: 'sha256', hex: MISE_SHA256[miseTarget(target)]! },
        format: 'tar.gz',
        root: 'mise',
      },
    ];
  },
};

// mise's own name of a tool, with an optional backend (`aqua:cli/cli`, `npm:@scope/name`). Its parts become folders.
const NAME = /^mise:((?:[a-z][a-z0-9-]*:)?[A-Za-z0-9@_][A-Za-z0-9._@/+-]*)$/;
// A version goes into a folder name: no `/`, nothing a shell or Dockerfile reads.
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]*$/;
const UNSTABLE = /(^|[^a-z])(alpha|beta|rc|dev|pre|preview|snapshot|nightly|ea|canary)([^a-z]|$)/i;

function isNumeric(version: string): boolean {
  return /^\d/.test(version);
}

/** Plain numbers as for the other tools; a version with a name first (`temurin-21.0.1`) by prefix, as mise reads it. */
const MISE_VERSIONS: VersionScheme = {
  compare: (a, b) => (isNumeric(a) && isNumeric(b) ? compareVersions(a, b) : a.localeCompare(b, 'en', { numeric: true })),
  isExact: (selector) => isNumeric(selector) && isExact(selector),
  isStable: (version) => !UNSTABLE.test(version),
  matches: (version, selector) =>
    isNumeric(selector) ? matchesSelector(version, selector) : version === selector || version.startsWith(`${selector}.`) || version.startsWith(`${selector}-`),
};

/** Where mise keeps what is not one install: its download cache, state, and the files a run gets. */
function miseHome(...rest: string[]): string {
  return globalStatePath('runtimes', '.mise', ...rest);
}

/** A netrc with the logins of the mirror hosts and the hosts the user config names, for one mise run. mise reads
 * only user and password logins from it; a token login has no netrc form. Undefined when there is none. */
function netrcText(): string | undefined {
  const hosts = new Set([...mirrorHosts(), ...userNetwork().logins.keys()]);
  const lines: string[] = [];
  for (const host of hosts) {
    const login = loginFor(host);
    // netrc words end at white space, and a quote is not read the same way everywhere.
    if (!login?.username || /[\s"]/.test(`${host}${login.username}${login.password}`)) continue;
    lines.push(`machine ${host} login ${login.username} password ${login.password}`);
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : undefined;
}

/** The environment of a mise run: this one without any MISE_ setting, plus the folders and network settings Portler
 * gives it. */
async function miseEnv(dataDir: string, runDir: string): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(proxyEnv())) if (!/^(MISE|RTX)_/i.test(name)) env[name] = value;
  const rules: Record<string, string> = {};
  for (const rule of mirrorRules()) rules[rule.from] ??= rule.to;
  const netrc = path.join(runDir, 'netrc');
  await fs.writeFile(netrc, netrcText() ?? '', { mode: 0o600 });
  if (extraCaFiles().length > 0) {
    // SSL_CERT_FILE replaces the trusted list, so it holds all of Portler's, not only the extra ones.
    const bundle = path.join(runDir, 'ca.pem');
    await fs.writeFile(bundle, `${trustedCertificates().join('\n')}\n`, { mode: 0o644 });
    env.SSL_CERT_FILE = bundle;
  }
  return {
    ...env,
    MISE_DATA_DIR: dataDir,
    MISE_CACHE_DIR: miseHome('cache'),
    MISE_STATE_DIR: miseHome('state'),
    MISE_CONFIG_DIR: miseHome('config'),
    MISE_SYSTEM_CONFIG_DIR: miseHome('system'),
    MISE_GLOBAL_CONFIG_FILE: miseHome('config', 'config.toml'),
    // No mise.toml or .tool-versions of the project or the home folder is read.
    MISE_NO_CONFIG: '1',
    MISE_YES: '1',
    // Plugins of these backends are code from a git repository, run without a checksum.
    MISE_DISABLE_BACKENDS: 'asdf,vfox',
    MISE_NETRC_FILE: netrc,
    MISE_URL_REPLACEMENTS: JSON.stringify(rules),
  };
}

const RUN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Removes the folders of runs a crash left behind: their netrc holds logins. */
async function removeOldRuns(): Promise<void> {
  for (const name of await fs.readdir(miseHome('runs')).catch(() => [])) {
    const stat = await fs.stat(miseHome('runs', name)).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs > RUN_MAX_AGE_MS) await fs.rm(miseHome('runs', name), { recursive: true, force: true });
  }
}

/** Runs the mise binary with `args`; its stdout. `dataDir` is where mise keeps installs. */
async function runMise(mise: string, dataDir: string, args: string[], signal?: AbortSignal): Promise<string> {
  await removeOldRuns();
  await fs.mkdir(miseHome('runs'), { recursive: true, mode: 0o700 });
  const runDir = await fs.mkdtemp(path.join(miseHome('runs'), 'run-'));
  try {
    const env = await miseEnv(dataDir, runDir);
    const { stdout } = await promisify(execFile)(mise, args, { cwd: runDir, env, signal, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    if (signal?.aborted) throw error;
    const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim().split('\n').slice(-5).join('\n');
    throw new Error(`mise ${args.join(' ')} failed${stderr ? `: ${stderr}` : `: ${(error as Error).message}`}`);
  } finally {
    await fs.rm(runDir, { recursive: true, force: true });
  }
}

/** Links each program in mise's bin folders for the install into `<dir>/bin`; the first folder wins a name. */
async function linkPrograms(dir: string, binPaths: string[]): Promise<number> {
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin, { mode: 0o755 });
  let count = 0;
  for (const folder of binPaths) {
    const relative = path.relative(dir, folder);
    // A bin folder outside the install would not move or go with it.
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`mise put a bin folder outside the install: ${folder}`);
    for (const name of await fs.readdir(folder).catch(() => [])) {
      const file = path.join(folder, name);
      const stat = await fs.stat(file).catch(() => undefined);
      if (!stat?.isFile() || (stat.mode & 0o111) === 0) continue;
      const link = path.join(bin, name);
      if (await fs.lstat(link).then(() => true, () => false)) continue;
      await fs.symlink(path.relative(bin, file), link);
      count += 1;
    }
  }
  return count;
}

/** The mise binary, downloaded and checked first when missing. */
async function binary(signal?: AbortSignal): Promise<string> {
  // Imported when needed: the store reads this module through the tool list.
  const { installRelease } = await import('../store.ts');
  return path.join(await installRelease(miseBinary, miseRelease, hostTarget(), signal), 'bin', 'mise');
}

const tools = new Map<string, RuntimeTool>();

/** The tool for a `mise:` entry's name, or undefined when `name` is not one. */
export function miseTool(name: string): RuntimeTool | undefined {
  const match = NAME.exec(name);
  if (!match || match[1]!.split(/[:/]/).some((part) => part === '' || part === '.' || part === '..')) return undefined;
  const known = tools.get(name);
  if (known) return known;
  const short = match[1]!;
  const release = (version: string): Release => ({ version, lts: false, security: false, has: () => true, artifacts: async () => [] });
  const tool: RuntimeTool = {
    name,
    source: () => `mise ${MISE_VERSION}`,
    indexUrl: () => `mise:${short}`,
    async listVersions(signal) {
      return runMise(await binary(signal), miseHome('data'), ['ls-remote', short], signal);
    },
    validSelector: (selector) => selector === 'latest' || (VERSION.test(selector) && !selector.includes('..')),
    selectorHelp: 'a version mise lists for it (mise ls-remote), a prefix such as 1 or 1.2, or latest',
    versions: MISE_VERSIONS,
    parseIndex: (text) => [...new Set(text.split('\n').map((line) => line.trim()))].filter((version) => VERSION.test(version) && !version.includes('..')).map(release),
    named: (selector, releases) => (selector === 'latest' ? [...releases] : undefined),
    async install(dir, version, signal) {
      const mise = await binary(signal);
      const data = path.join(dir, 'mise');
      await runMise(mise, data, ['install', `${short}@${version}`], signal);
      const paths = (await runMise(mise, data, ['bin-paths', `${short}@${version}`], signal)).split('\n').map((line) => line.trim()).filter(Boolean);
      if ((await linkPrograms(dir, paths)) === 0) throw new Error(`mise installed ${short} ${version} without any program`);
    },
    bins: [],
    env: (dir) => ({ paths: [`${dir}/bin`], env: {}, defaults: {} }),
    marksSecurityReleases: false,
  };
  tools.set(name, tool);
  return tool;
}
