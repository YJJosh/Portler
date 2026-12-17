/**
 * Mirror rules: every URL Portler downloads goes through them first, so a company mirror (JFrog Artifactory, Nexus)
 * can stand in for each upstream site. The format and matching are mise's `url_replacements`
 * (https://mise.jdx.dev/url-replacements.html): a plain key is replaced wherever it occurs, a `regex:` key is a
 * regular expression with `$1` / `${1}` / `${name}` in the replacement, and the first rule that changes the URL wins.
 */
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { networkLayers, normalizeRules, ruleRegExp, userNetwork, type Login, type MirrorRule, type NetworkLayer } from './settings.ts';

export type { MirrorRule } from './settings.ts';

const RULES_VARIABLE = 'PORTLER_URL_REPLACEMENTS';

/** The upstream sites the older per-tool variables replace. Go's files are on dl.google.com, its list on go.dev. */
const LEGACY: ReadonlyArray<[variable: string, upstream: string]> = [
  ['PORTLER_NODE_MIRROR', 'https://nodejs.org/dist'],
  ['PORTLER_GO_MIRROR', 'https://go.dev/dl'],
  ['PORTLER_GO_MIRROR', 'https://dl.google.com/go'],
];

/** Variables that point one of Portler's own lookups somewhere else; their hosts count as mirrors for netrc. */
const ENDPOINTS = ['PORTLER_OSV_API', 'PORTLER_ENDOFLIFE_API', 'PORTLER_RELEASES_URL'];

function envRules(env: NodeJS.ProcessEnv): MirrorRule[] {
  const rules: MirrorRule[] = [];
  const text = env[RULES_VARIABLE]?.trim();
  if (text) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${RULES_VARIABLE} must be a JSON object of URL rules, such as {"https://nodejs.org/dist/": "https://mirror.example.com/node/"}`);
    }
    rules.push(...normalizeRules(parsed, RULES_VARIABLE));
  }
  for (const [variable, upstream] of LEGACY) {
    const value = env[variable]?.trim().replace(/\/+$/, '');
    // Two rules, not a lookahead: mise (Rust's regex crate) skips a rule with one.
    if (value) rules.push(...normalizeRules({ [`regex:^${escapeRegExp(upstream)}/`]: `${value}/`, [`regex:^${escapeRegExp(upstream)}$`]: value }, variable));
  }
  return rules;
}

/** The rules of each place that sets them, in the order of `networkLayers`. */
export function mirrorRuleLayers(env: NodeJS.ProcessEnv = process.env): NetworkLayer<MirrorRule[]>[] {
  return networkLayers('mirrors', envRules(env), (network) => network.urls, env);
}

/** Every rule, first one wins. */
export function mirrorRules(env: NodeJS.ProcessEnv = process.env): MirrorRule[] {
  return mirrorRuleLayers(env).flatMap((layer) => layer.value);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

// `$1`, `${1}`, `${name}` and `$name` as mise (Rust's regex crate) reads them: a bare name takes every word character,
// so `$1_x` names the group `1_x`, and `${1}_x` is group 1 then `_x`. `$$` is a dollar sign.
function expand(template: string, match: RegExpExecArray): string {
  return template.replace(/\$(\$|\{(\w+)\}|(\w+))/g, (whole, escaped: string, braced?: string, bare?: string) => {
    if (escaped === '$') return '$';
    const name = braced ?? bare!;
    const value = /^\d+$/.test(name) ? match[Number(name)] : match.groups?.[name];
    return value ?? '';
  });
}

function apply(rule: MirrorRule, url: string): string {
  // A value that holds its own key (`https://github.com/` → `https://ghproxy.example/https://github.com/`) would match
  // again on a redirect inside the mirror: a URL that already holds the value is left alone.
  if (!rule.from.startsWith('regex:')) return rule.to.includes(rule.from) && url.includes(rule.to) ? url : url.split(rule.from).join(rule.to);
  const pattern = ruleRegExp(rule.from, 'g');
  let result = '';
  let last = 0;
  for (let match = pattern.exec(url); match !== null; match = pattern.exec(url)) {
    result += url.slice(last, match.index) + expand(rule.to, match);
    last = match.index + match[0].length;
    if (match[0] === '') pattern.lastIndex += 1;
  }
  return result + url.slice(last);
}

/** `url` after the first rule that turns it into a different valid URL; `url` itself when none does. */
export function rewriteUrl(url: string, rules: readonly MirrorRule[] = mirrorRules()): string {
  for (const rule of rules) {
    const rewritten = apply(rule, url);
    if (rewritten === url) continue;
    try {
      new URL(rewritten);
    } catch {
      continue;
    }
    return rewritten;
  }
  return url;
}

// ------------------------------------------------------------------------------------------------------------ netrc

let netrcCache: { file: string; entries: Map<string, Login> } | undefined;

export function netrcFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.NETRC?.trim() || path.join(env.HOME || os.homedir(), '.netrc');
}

const NETRC_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' };

/**
 * `machine` entries of a netrc file as curl reads them; `default` is left out, so a login only ever goes to a host
 * named for it. Keywords are read in any case; a value may be `"quoted"` with `\\` escapes; a line starting with `#`
 * is a comment, a `#` elsewhere is text; a `macdef` body runs to the next blank line. A quote not closed on its line
 * makes the whole file unreadable, and the first `login` and `password` of an entry count, so a typo never moves one
 * machine's value onto another. A bare `machine` or `default` where a value goes ends the entry, so a missing value
 * never lets the next machine's login land on this one (quote a password that is one of these words).
 */
export function parseNetrc(file: string): Map<string, Login> {
  const text = file.replace(/^[ \t]*#.*$/gm, '');
  const entries = new Map<string, Login>();
  let at = 0;
  let broken = false;
  const word = (): { text: string; quoted: boolean } | undefined => {
    while (at < text.length && /\s/.test(text[at]!)) at += 1;
    if (at >= text.length) return undefined;
    if (text[at] !== '"') {
      const start = at;
      while (at < text.length && !/\s/.test(text[at]!)) at += 1;
      return { text: text.slice(start, at), quoted: false };
    }
    let value = '';
    at += 1;
    while (at < text.length && text[at] !== '"' && text[at] !== '\n' && text[at] !== '\r') {
      if (text[at] === '\\' && at + 1 < text.length) {
        value += NETRC_ESCAPES[text[at + 1]!] ?? text[at + 1];
        at += 2;
      } else {
        value += text[at];
        at += 1;
      }
    }
    if (text[at] !== '"') broken = true;
    at += 1;
    return { text: value, quoted: true };
  };
  const boundary = (value: { text: string; quoted: boolean }): string | undefined => {
    const lower = value.text.toLowerCase();
    return !value.quoted && (lower === 'machine' || lower === 'default') ? lower : undefined;
  };
  let machine: string | undefined;
  let current: { login?: string; password?: string } = {};
  let pending: string | undefined;
  const finish = (): void => {
    if (machine !== undefined && current.login !== undefined && current.password !== undefined && !entries.has(machine)) {
      entries.set(machine, { username: current.login, password: current.password });
    }
  };
  for (let key = word()?.text.toLowerCase(); key !== undefined && !broken; key = pending ?? word()?.text.toLowerCase()) {
    pending = undefined;
    if (key === 'machine' || key === 'default') {
      finish();
      current = {};
      machine = key === 'machine' ? word()?.text.toLowerCase() : undefined;
    } else if (key === 'login' || key === 'password' || key === 'account') {
      const value = word();
      if (value !== undefined && boundary(value)) pending = boundary(value);
      else if (value !== undefined && key !== 'account') current[key] ??= value.text;
    } else if (key === 'macdef') {
      finish();
      machine = undefined;
      const blank = /\r?\n[ \t]*\r?\n/g;
      blank.lastIndex = at;
      at = blank.exec(text) ? blank.lastIndex : text.length;
    }
  }
  if (broken) return new Map();
  finish();
  return entries;
}

function netrcEntries(env: NodeJS.ProcessEnv): Map<string, Login> {
  const file = netrcFile(env);
  if (netrcCache?.file === file) return netrcCache.entries;
  let entries = new Map<string, Login>();
  try {
    entries = parseNetrc(readFileSync(file, 'utf8'));
  } catch {
    // No netrc: no logins from it.
  }
  netrcCache = { file, entries };
  return entries;
}

function bare(host: string): string {
  return host.replace(/^\[(.*)\]$/, '$1').toLowerCase();
}

/** The hosts the rules and the endpoint variables point at, where a literal host is written. */
export function mirrorHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const hosts = new Set<string>();
  const targets = [...mirrorRules(env).map((rule) => rule.to), ...ENDPOINTS.map((name) => env[name]?.trim() ?? '')];
  for (const target of targets) {
    const host = /^[a-z][a-z0-9+.-]*:\/\/(\[[^\]]+\]|[^/:?#$]+)(?=[/:?#]|$)/i.exec(target)?.[1];
    if (host) hosts.add(bare(host));
  }
  return hosts;
}

/**
 * The login for a request to `host`: the user's config names it, or `~/.netrc` does and the host is a mirror (a rule
 * or an endpoint variable points at it). Never the login of another host, so a redirect elsewhere carries none.
 */
export function loginFor(host: string, env: NodeJS.ProcessEnv = process.env): Login | undefined {
  const name = bare(host);
  const configured = userNetwork(env).logins.get(name);
  if (configured) return configured;
  return mirrorHosts(env).has(name) ? netrcEntries(env).get(name) : undefined;
}

/** `Authorization` for a login: basic with a username, bearer without. */
export function authorizationHeader(login: Login, host: string): string {
  const where = `the login for ${host} (from ~/.portler/config.yml or netrc)`;
  // A line break would end the header, here and in the curl config of an image build.
  if (/[\r\n]/.test(`${login.username ?? ''}${login.password}`)) throw new Error(`${where} has a line break in it, which an Authorization header cannot carry`);
  if (login.username?.includes(':')) throw new Error(`${where} has a ":" in its username, which HTTP basic auth cannot carry`);
  return login.username === undefined ? `Bearer ${login.password}` : `Basic ${Buffer.from(`${login.username}:${login.password}`).toString('base64')}`;
}

/** Forgets the netrc file read earlier, for tests that write one. */
export function resetNetrcCache(): void {
  netrcCache = undefined;
}
