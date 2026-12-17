/**
 * `mise:<tool>@<version>`: any tool mise installs (`mise:jq@1.7`, `mise:aqua:cli/cli@2`), installed by a mise binary
 * of a fixed version that Portler downloads and checks against the checksums below before it ever runs. That mise
 * reads no config, keeps its files under the global runtimes folder, and is never on PATH.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { hostTarget, type RuntimeTarget } from '../platform.ts';
import { compareVersions, type VersionScheme } from '../versions.ts';
import { InstallerError, type Release, type RuntimeTool } from '../tool.ts';
import { extraCaFiles, trustedCertificates } from '../../net/ca.ts';
import { loginFor, mirrorHosts, mirrorRules } from '../../net/mirrors.ts';
import { isLoopbackHost, proxyEnv, proxyFor, proxyLabel, proxySource } from '../../net/proxy.ts';
import { isPidAlive } from '../../process/pids.ts';
import { fnv1aBase36 } from '../../util/hash.ts';
import { stopChildOnAbort } from '../../util/exec.ts';
import { UserConfigError, userNetwork } from '../../net/settings.ts';
import { maskUrlCredentials } from '../../util/url-credentials.ts';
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
/** mise picks the version (listVersions), so these only serve the installs on this machine when mise cannot be asked:
 * a selector then means itself, or a version that starts with it and a `.`, `-` or `+`. */
const MISE_VERSIONS: VersionScheme = {
  compare: (a, b) => (/^\d/.test(a) && /^\d/.test(b) ? compareVersions(a, b) : a.localeCompare(b, 'en', { numeric: true })),
  isExact: () => false,
  isStable: () => true,
  matches: (version, selector) => version === selector || ['.', '-', '+'].some((separator) => version.startsWith(`${selector}${separator}`)),
};

/** Where mise keeps what is not one install: its download cache, state, and the files a run gets. */
function miseHome(...rest: string[]): string {
  return globalStatePath('runtimes', '.mise', ...rest);
}

/** Whether a rule sends to plain http on another machine; a host made by the rule (`http://$1.example/`) counts. */
function plainHttpElsewhere(target: string): boolean {
  if (!/^http:/i.test(target)) return false;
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

// URLs mise sends a GitHub token with; a plain rule key found in one may move such a request to a mirror.
const GITHUB_URLS = ['https://api.github.com/repos/owner/repo/releases?per_page=100', 'https://github.com/owner/repo/releases/download/v1/file.tar.gz'];

/** A token login for api.github.com from the user config, when no mirror rule could send a GitHub request elsewhere:
 * mise attaches the token to the request it rewrote, and a regular expression may match any GitHub path. */
function githubToken(): string | undefined {
  const login = userNetwork().logins.get('api.github.com');
  if (!login || login.username !== undefined) return undefined;
  const moves = mirrorRules().some((rule) => rule.from.startsWith('regex:') || GITHUB_URLS.some((url) => url.includes(rule.from)));
  return moves ? undefined : login.password;
}

/** NO_PROXY with this machine added, as Portler's own downloads never send it through a proxy: a mirror on localhost
 * would else be asked through the proxy. `*` already means every host. */
function noProxy(env: NodeJS.ProcessEnv): string {
  const listed = env.no_proxy ?? env.NO_PROXY ?? '';
  return listed.trim() === '*' ? '*' : ['localhost', '127.0.0.1', '::1', ...listed.split(',').map((host) => host.trim()).filter(Boolean)].join(',');
}

/** The environment of a mise run: this one without mise settings or forge tokens, plus the folders and network
 * settings Portler gives it. */
async function miseEnv(dataDir: string, runDir: string): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(proxyEnv())) if (!/^(MISE|RTX)_/i.test(name) && !TOKEN_VARIABLES.test(name)) env[name] = value;
  env.no_proxy = env.NO_PROXY = noProxy(env);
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
    // Package lists in the home folder (~/.default-python-packages) that mise installs into a new Python, Ruby, Go or Node.
    MISE_PYTHON_DEFAULT_PACKAGES_FILE: miseHome('no-default-packages'),
    MISE_RUBY_DEFAULT_PACKAGES_FILE: miseHome('no-default-packages'),
    MISE_GO_DEFAULT_PACKAGES_FILE: miseHome('no-default-packages'),
    MISE_NODE_DEFAULT_PACKAGES_FILE: miseHome('no-default-packages'),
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

interface MiseOutput {
  stdout: string;
  /** What mise said on stderr, without its notes on the deprecated default package settings Portler sets, and without
   * its hint to run it with --verbose or MISE_VERBOSE=1: the user does not run this mise, and it reads no MISE_ variable. */
  said: string[];
}

const URL_PATTERN = /https?:\/\/[^\s?#)]+/g;

/** The URL of the request that failed last: one in `last` itself, else the newest one to the host `last` names
 * ("api.github.com after it: …"), else the newest one at all. */
function failedUrl(last: string, text: string): string | undefined {
  const own = last.match(URL_PATTERN)?.[0];
  if (own !== undefined) return own;
  const all = text.match(URL_PATTERN) ?? [];
  const host = /^(?:.*\bfrom )?([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/i.exec(last)?.[1]?.toLowerCase();
  if (host !== undefined) {
    const ofHost = all.filter((url) => {
      try {
        return new URL(url).hostname === host;
      } catch {
        return false;
      }
    });
    return ofHost.at(-1) ?? `https://${host}/`;
  }
  return all.at(-1);
}

/** mise's retry lines for a download it could not get through the proxy, as the one line Portler's own downloads give
 * then, naming where the proxy was set; undefined when mise said nothing like that. */
export function proxyFailure(said: readonly string[], proxyOf: (url: URL) => URL | undefined): string | undefined {
  // Only when mise ended on it: a retry, or a first source mise then left for another ("…, and from api.github.com
  // after it: 403"), that failed through the proxy may not be what failed in the end.
  const last = (said.at(-1) ?? '').split(/, and from /).at(-1)!;
  // reqwest: "tunnel error: failed to create underlying connection: tcp connect error: Connection refused (os error 111)",
  // or "tunnel error: unsuccessful" when the proxy answers the CONNECT with an error.
  const tunnel = /tunnel error: (?:failed to create underlying connection: )?(?:tcp connect error: )?([^()\n]*(?:\(os error \d+\))?)/i.exec(last);
  if (!tunnel) return undefined;
  const url = failedUrl(last, said.join('\n'));
  let target: URL;
  try {
    target = new URL(url ?? 'https://github.com/');
  } catch {
    return undefined;
  }
  const proxy = proxyOf(target);
  if (proxy === undefined) return undefined;
  const reason = tunnel[1]!.trim();
  const source = proxySource(proxy);
  const why = /os error \d+|dns error|timed out|refused|unreachable/i.test(reason)
    ? `cannot connect to the proxy: ${reason}`
    : /authori[sz]ation required|\b407\b/i.test(reason)
      ? 'the proxy wants a login (407); a login goes in the proxy URL, as http://user:password@host:port'
      : `the proxy did not open a connection for it${reason && reason !== 'unsuccessful' ? ` (${reason})` : ''}`;
  return `could not reach ${url ?? 'the download'} (through the proxy ${proxyLabel(proxy)}${source ? ` from ${source}` : ''}): ${why}`;
}

/** Runs mise in a process group of its own, so a cancel also stops what it started before the install is rolled
 * back. Rejects with the end of what mise said. */
function spawnMise(mise: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, proxyOf: (url: URL) => URL | undefined, signal?: AbortSignal): Promise<MiseOutput> {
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
    // mise may name a proxy with its login, or a signed download URL whose query holds a key.
    const said = (): string[] => {
      const lines = stderr.split('\n').map((line) => maskUrlCredentials(line.trim()).replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, '$1?…'))
        .filter((line) => line !== '' && !/deprecated \[setting\.\w+\.default_packages_file\]|Run with --verbose or MISE_VERBOSE=1/.test(line));
      const short = proxyFailure(lines, proxyOf);
      return short === undefined ? lines : [short];
    };
    const finish = (error: Error | undefined): void => {
      void cleanup().then(() => {
        if (signal?.aborted) reject(signal.reason);
        else if (error) reject(error);
        else resolve({ stdout: Buffer.concat(stdout).toString('utf8'), said: said() });
      }, reject);
    };
    child.on('error', (error) => finish(error));
    child.on('close', (code, killed) => {
      const tail = said().slice(-5).join('\n');
      finish(code === 0 ? undefined : new Error(`mise ${args.join(' ')} failed: ${tail || (killed ? `ended by ${killed}` : `exit code ${code}`)}`));
    });
  });
}

/** Runs the mise binary with `args`. `dataDir` is where mise keeps installs. */
async function runMise(mise: string, dataDir: string, args: string[], signal?: AbortSignal): Promise<MiseOutput> {
  await removeDeadRuns();
  await fs.mkdir(miseHome('runs'), { recursive: true, mode: 0o700 });
  const runDir = await fs.mkdtemp(path.join(miseHome('runs'), `run-${process.pid}-`));
  try {
    // The proxy of the URL mise named, as Portler picks it, for the message; a proxy Portler cannot use itself (a
    // socks5:// one) is still mise's to try, and then gets no message of Portler's.
    const proxyOf = (url: URL): URL | undefined => {
      try {
        return proxyFor(url, proxyEnv());
      } catch {
        return undefined;
      }
    };
    return await spawnMise(mise, args, runDir, await miseEnv(dataDir, runDir), proxyOf, signal);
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

/** The mise binary, downloaded and checked first when missing. `entry` is the `mise:` tool it is needed for. */
async function binary(entry: string, signal?: AbortSignal): Promise<string> {
  // Imported when needed: the store reads this module through the tool list.
  const { installRelease } = await import('../store.ts');
  try {
    return path.join(await installRelease(miseBinary, miseRelease, hostTarget(), signal), 'bin', 'mise');
  } catch (error) {
    if (signal?.aborted || error instanceof UserConfigError) throw error;
    throw new InstallerError(`could not get mise ${MISE_VERSION}, the program Portler installs ${entry} with: ${(error as Error).message}`, { cause: error });
  }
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
    // The list differs by mirror: keyed by the rules mise gets, as other lists are by their URL after the rules.
    indexUrl: () => `mise:${short}@${MISE_VERSION}#${fnv1aBase36(JSON.stringify(miseRules()))}`,
    // mise's own rules decide (a listed version itself first, vendor prefixes, aliases such as lts); empty for none.
    async listVersions(selector, signal) {
      const { stdout, said } = await runMise(await binary(name, signal), miseHome('data'), ['latest', `${short}@${selector}`], signal);
      // mise answers nothing both for a version it does not have and when it could not read the list; only the
      // second says why. Thrown, so an answer from earlier is used and the cause is named.
      if (stdout.trim() === '' && said.length > 0) throw new Error(said.slice(-3).join('\n'));
      return stdout;
    },
    validSelector: (selector) => selector === 'latest' || (VERSION.test(selector) && !selector.includes('..')),
    selectorHelp: 'a version as mise reads it (mise latest <tool>@<version>), such as 1, 1.2, temurin-21, lts or latest',
    versions: MISE_VERSIONS,
    parseIndex: (text) => [...new Set(text.split('\n').map((line) => line.trim()))].filter((version) => VERSION.test(version) && !version.includes('..')).map(release),
    // The list holds only what mise picked for the selector.
    named: (_selector, releases) => [...releases],
    async install(dir, version, signal) {
      const mise = await binary(name, signal);
      const data = path.join(dir, 'mise');
      await runMise(mise, data, ['install', `${short}@${version}`], signal);
      const paths = (await runMise(mise, data, ['bin-paths', `${short}@${version}`], signal)).stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      if ((await linkPrograms(dir, paths)) === 0) throw new Error(`mise installed ${short} ${version} without any program`);
    },
    bins: [],
    env: (dir) => ({ paths: [`${dir}/bin`], env: {}, defaults: {} }),
    marksSecurityReleases: false,
  };
  tools.set(name, tool);
  return tool;
}
