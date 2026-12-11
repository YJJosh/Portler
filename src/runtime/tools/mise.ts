/**
 * `mise:<tool>@<version>`: any tool mise installs (`mise:jq@1.7`, `mise:aqua:cli/cli@2`), installed by a mise binary
 * of a fixed version that Portler downloads and checks against the checksums below before it ever runs. That mise
 * reads no config, keeps its files under the global runtimes folder, and is never on PATH.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { hostTarget, type RuntimeTarget } from '../platform.ts';
import { compareVersions, isExact, type VersionScheme } from '../versions.ts';
import type { Release, RuntimeTool } from '../tool.ts';
import { extraCaFiles, trustedCertificates } from '../../net/ca.ts';
import { loginFor, mirrorHosts, mirrorRules, rewriteUrl } from '../../net/mirrors.ts';
import { isLoopbackHost, proxyEnv } from '../../net/proxy.ts';
import { isPidAlive } from '../../process/pids.ts';
import { fnv1aBase36 } from '../../util/hash.ts';
import { stopChildOnAbort } from '../../util/exec.ts';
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

// mise's own name of a tool, with an optional backend (`aqua:cli/cli`, `npm:@scope/name`). Its parts become folders,
// and toolFolder turns a second `:` into `+`, which a name therefore cannot hold.
const NAME = /^mise:((?:[a-z][a-z0-9-]*:)?[A-Za-z0-9@_][A-Za-z0-9._@/-]*)$/;
// A version goes into a folder name: no `/`, nothing a shell or Dockerfile reads.
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]*$/;
// What mise 2026.12.6 counts as a prerelease when it resolves a prefix or `latest` (two checks: `-rc1`, `3.16.0a2`).
const PRERELEASE = /(^Available versions:|-src|[-.]dev|-latest|-stm|[-.]rc|-milestone|-alpha|-beta|[-.]pre|-next|-test|-nightly|-canary|-experimental|-insider|-edge|snapshot|master|\d(?:alpha|beta|rc)\d*\b)/i;
const PRERELEASE_SUFFIX = /[0-9][-_.]?(?:alpha|beta|preview|pre|rc|a|b|c|dev)[-_.]?[0-9]*(?:$|[^a-z0-9])/i;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** Versions as mise resolves them: a prefix matches `<prefix>`, `<prefix>.…` and `<prefix>-…` (and `<prefix>+…` after a
 * number), and the last match in mise's own list order wins (`ls-remote` prints that order). `order` is filled from it. */
function miseVersions(order: Map<string, number>): VersionScheme {
  return {
    compare: (a, b) => {
      const left = order.get(a);
      const right = order.get(b);
      return left !== undefined && right !== undefined ? left - right : compareVersions(a, b);
    },
    isExact: (selector) => /^\d/.test(selector) && isExact(selector),
    isStable: (version) => !PRERELEASE.test(version) && !PRERELEASE_SUFFIX.test(version),
    // A prerelease only as its exact version, as mise leaves prereleases out of a prefix.
    matches: (version, selector) =>
      version === selector ||
      (!PRERELEASE.test(version) &&
        !PRERELEASE_SUFFIX.test(version) &&
        (new RegExp(`^${escapeRegExp(selector)}([-.].+)?$`).test(version) || (/^\d/.test(selector) && version.startsWith(`${selector}+`)))),
  };
}

/** Where mise keeps what is not one install: its download cache, state, and the files a run gets. */
function miseHome(...rest: string[]): string {
  return globalStatePath('runtimes', '.mise', ...rest);
}

/** Whether a rule sends to plain http on another machine; a host made by the rule (`http://$1.example/`) counts. */
function plainHttpElsewhere(target: string): boolean {
  if (!/^http:\/\//i.test(target)) return false;
  const host = /^http:\/\/(\[[^\]]+\]|[^/:?#$]+)(?=[/:?#]|$)/i.exec(target)?.[1]?.replace(/^\[(.*)\]$/, '$1');
  return host === undefined || !isLoopbackHost(host.toLowerCase());
}

function plainHttpHost(target: string): string | undefined {
  return plainHttpElsewhere(target) ? /^http:\/\/(\[[^\]]+\]|[^/:?#$]+)/i.exec(target)?.[1]?.replace(/^\[(.*)\]$/, '$1').toLowerCase() : undefined;
}

/** The mirror rules as mise's url_replacements. Portler downloads plain http only from this machine, so a rule to a
 * plain http mirror elsewhere (an apt mirror) is left out. mise (Rust's regex crate) cannot read a lookaround. */
function miseRules(): Record<string, string> {
  const rules: Record<string, string> = {};
  for (const rule of mirrorRules()) {
    if (plainHttpElsewhere(rule.to)) continue;
    if (rule.from.startsWith('regex:') && /\(\?<?[=!]/.test(rule.from)) {
      throw new Error(`mise cannot use the mirror rule "${rule.from}": it has a lookahead or lookbehind, which mise's regular expressions lack`);
    }
    rules[rule.from] ??= rule.to;
  }
  return rules;
}

/** A netrc with the user and password logins Portler would send to each host. Hosts reached over plain http get none. */
function netrcText(): string {
  const hosts = new Set([...mirrorHosts(), ...userNetwork().logins.keys()]);
  // mise would send a login over plain http, which Portler never does: such a host gets none, should a redirect lead there.
  for (const rule of mirrorRules()) hosts.delete(plainHttpHost(rule.to) ?? '');
  const lines: string[] = [];
  for (const host of hosts) {
    const login = loginFor(host);
    if (!login?.username) continue;
    // netrc words end at white space, and a quote is not read the same way everywhere.
    if (/[\s"]/.test(`${host}${login.username}${login.password}`)) {
      process.stderr.write(`[portler] runtime: the login for ${host} has a space or quote in it, which mise's netrc cannot carry; mise downloads from ${host} without it\n`);
      continue;
    }
    lines.push(`machine ${host} login ${login.username} password ${login.password}`);
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

// Variables mise reads a forge token from. A token goes only to the host it is for: see githubToken.
const TOKEN_VARIABLES = /^(GITHUB_TOKEN|GH_TOKEN|GITHUB_API_TOKEN|GITLAB_TOKEN|GL_TOKEN|FORGEJO_TOKEN|GITEA_TOKEN)$/i;

/** A token login for api.github.com from the user config, when no mirror rule sends GitHub's API elsewhere. */
function githubToken(): string | undefined {
  const login = userNetwork().logins.get('api.github.com');
  if (!login || login.username !== undefined) return undefined;
  return rewriteUrl('https://api.github.com/') === 'https://api.github.com/' && rewriteUrl('https://github.com/') === 'https://github.com/' ? login.password : undefined;
}

/** The environment of a mise run: this one without mise settings or forge tokens, plus the folders and network
 * settings Portler gives it. */
async function miseEnv(dataDir: string, runDir: string): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(proxyEnv())) if (!/^(MISE|RTX)_/i.test(name) && !TOKEN_VARIABLES.test(name)) env[name] = value;
  const netrc = path.join(runDir, 'netrc');
  await fs.writeFile(netrc, netrcText(), { mode: 0o600 });
  if (extraCaFiles().length > 0) {
    // SSL_CERT_FILE may replace the trusted list, so it holds all of Portler's, not only the extra ones.
    const bundle = path.join(runDir, 'ca.pem');
    await fs.writeFile(bundle, `${trustedCertificates().join('\n')}\n`, { mode: 0o644 });
    env.SSL_CERT_FILE = bundle;
  }
  const token = githubToken();
  return {
    ...env,
    ...(token === undefined ? {} : { GITHUB_TOKEN: token }),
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
    // The gh, glab and fj logins in the home folder are tokens the user gave those tools, not Portler.
    MISE_GITHUB_GH_CLI_TOKENS: 'false',
    MISE_GITLAB_GLAB_CLI_TOKENS: 'false',
    MISE_FORGEJO_FJ_CLI_TOKENS: 'false',
    // Portler keeps the version list itself, per set of mirror rules.
    MISE_FETCH_REMOTE_VERSIONS_CACHE: '0',
    // mise would otherwise report each install to mise-versions.jdx.dev.
    MISE_USE_VERSIONS_HOST_TRACK: '0',
    // Package lists in the home folder (~/.default-python-packages) that mise installs into a new Python, Ruby or Go.
    MISE_PYTHON_DEFAULT_PACKAGES_FILE: miseHome('no-default-packages'),
    MISE_RUBY_DEFAULT_PACKAGES_FILE: miseHome('no-default-packages'),
    MISE_GO_DEFAULT_PACKAGES_FILE: miseHome('no-default-packages'),
    MISE_NETRC_FILE: netrc,
    MISE_URL_REPLACEMENTS: JSON.stringify(miseRules()),
  };
}

/** Removes the folders of runs whose Portler is gone (killed while mise ran): their netrc holds logins. */
async function removeDeadRuns(): Promise<void> {
  for (const name of await fs.readdir(miseHome('runs')).catch(() => [])) {
    const pid = Number(/^run-(\d+)-/.exec(name)?.[1]);
    if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) await fs.rm(miseHome('runs', name), { recursive: true, force: true });
  }
}

/** Runs mise in a process group of its own, so a cancel also stops what it started before the install is rolled
 * back. Resolves with stdout; rejects with the end of stderr. */
function spawnMise(mise: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Without a signal nothing could stop the group, so it stays in Portler's and gets its Ctrl-C.
    const child = spawn(mise, args, { cwd, env, detached: signal !== undefined, stdio: ['ignore', 'pipe', 'pipe'] });
    const cleanup = stopChildOnAbort(child, signal);
    const stdout: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8192);
    });
    const finish = (error: Error | undefined): void => {
      void cleanup().then(() => {
        if (signal?.aborted) reject(signal.reason);
        else if (error) reject(error);
        else resolve(Buffer.concat(stdout).toString('utf8'));
      }, reject);
    };
    child.on('error', (error) => finish(error));
    child.on('close', (code, killed) => {
      const said = stderr.trim().split('\n').slice(-5).join('\n');
      finish(code === 0 ? undefined : new Error(`mise ${args.join(' ')} failed: ${said || (killed ? `ended by ${killed}` : `exit code ${code}`)}`));
    });
  });
}

/** Runs the mise binary with `args`; its stdout. `dataDir` is where mise keeps installs. */
async function runMise(mise: string, dataDir: string, args: string[], signal?: AbortSignal): Promise<string> {
  await removeDeadRuns();
  await fs.mkdir(miseHome('runs'), { recursive: true, mode: 0o700 });
  const runDir = await fs.mkdtemp(path.join(miseHome('runs'), `run-${process.pid}-`));
  try {
    return await spawnMise(mise, args, runDir, await miseEnv(dataDir, runDir), signal);
  } finally {
    await fs.rm(runDir, { recursive: true, force: true });
  }
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Links each program in mise's bin folders for the install into `<dir>/bin`; the first folder wins a name. Folders
 * and programs must really be inside the install: one elsewhere would not go with it, and could be anything. */
async function linkPrograms(dir: string, binPaths: string[]): Promise<number> {
  const root = await fs.realpath(dir);
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin, { mode: 0o755 });
  let count = 0;
  for (const folder of binPaths) {
    const real = await fs.realpath(folder).catch(() => undefined);
    if (real === undefined) continue;
    if (!inside(root, real)) throw new Error(`mise put a bin folder outside the install: ${folder}`);
    for (const name of await fs.readdir(real)) {
      const file = path.join(real, name);
      const target = await fs.realpath(file).catch(() => undefined);
      if (target === undefined || !inside(root, target)) continue;
      const stat = await fs.stat(target);
      if (!stat.isFile() || (stat.mode & 0o111) === 0) continue;
      const link = path.join(bin, name);
      if (await fs.lstat(link).then(() => true, () => false)) continue;
      await fs.symlink(path.relative(path.join(root, 'bin'), file), link);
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
  const order = new Map<string, number>();
  const release = (version: string): Release => ({ version, lts: false, security: false, has: () => true, artifacts: async () => [] });
  const tool: RuntimeTool = {
    name,
    source: () => `mise ${MISE_VERSION}`,
    // The list differs by mirror: keyed by the rules mise gets, as other lists are by their URL after the rules.
    indexUrl: () => `mise:${short}@${MISE_VERSION}#${fnv1aBase36(JSON.stringify(miseRules()))}`,
    async listVersions(signal) {
      return runMise(await binary(signal), miseHome('data'), ['ls-remote', short], signal);
    },
    validSelector: (selector) => selector === 'latest' || (VERSION.test(selector) && !selector.includes('..')),
    selectorHelp: 'a version mise lists for it (mise ls-remote), a prefix such as 1, 1.2 or temurin-21, or latest',
    versions: miseVersions(order),
    parseIndex(text) {
      const versions = [...new Set(text.split('\n').map((line) => line.trim()))].filter((version) => VERSION.test(version) && !version.includes('..'));
      for (const [index, version] of versions.entries()) order.set(version, index);
      return versions.map(release);
    },
    // As mise reads `latest`: the last stable version that starts with a digit.
    named: (selector, releases) => (selector === 'latest' ? releases.filter((candidate) => /^\d/.test(candidate.version)) : undefined),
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
