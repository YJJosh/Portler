/** Downloads through a proxy, a company CA, mirror rules and netrc logins. The mirror is a local https server with a
 * test CA (test/fixtures/tls), and the proxy a local CONNECT proxy that sends every host to it. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { extraCaFiles } from '../src/net/ca.ts';
import { authorizationHeader, loginFor, mirrorHosts, mirrorRules, parseNetrc, resetNetrcCache, rewriteUrl } from '../src/net/mirrors.ts';
import { parseUserNetwork, resetNetworkSettings } from '../src/net/settings.ts';
import { loadConfig } from '../src/config/index.ts';
import { VERSION } from '../src/constants.ts';
import { proxyEnv, proxyFor } from '../src/net/proxy.ts';
import { downloadVerified, fetchText, RequestTimeoutError } from '../src/runtime/http.ts';
import { describeNetworkError, request } from '../src/net/request.ts';

const TLS = path.resolve(import.meta.dirname, 'fixtures/tls');
const VARIABLES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'PORTLER_CA_CERTS', 'NODE_EXTRA_CA_CERTS', 'PORTLER_URL_REPLACEMENTS', 'PORTLER_NODE_MIRROR', 'PORTLER_GO_MIRROR', 'NETRC', 'PORTLER_CONFIG', 'PORTLER_GLOBAL_DIR', 'PORTLER_RELEASES_URL', 'TEST_TOKEN'];
const saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));

function setEnv(values: Record<string, string>): void {
  for (const name of VARIABLES) delete process.env[name];
  // A global folder without a config file, unless a test names one.
  Object.assign(process.env, { PORTLER_GLOBAL_DIR: path.join(os.tmpdir(), 'portler-net-test-no-global') }, values);
  resetNetrcCache();
  resetNetworkSettings();
}

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetNetrcCache();
  resetNetworkSettings();
});

describe('connection errors', () => {
  it('give a reason when every address of a host failed', async () => {
    const timedOut = (address: string) => Object.assign(new Error(`connect ETIMEDOUT ${address}`), { code: 'ETIMEDOUT' });
    const every = Object.assign(new AggregateError([timedOut('192.0.2.1:443'), timedOut('[2001:db8::1]:443')], ''), { code: 'ETIMEDOUT' });
    assert.equal(describeNetworkError(every), 'every address failed: connect ETIMEDOUT 192.0.2.1:443; connect ETIMEDOUT [2001:db8::1]:443');
    assert.equal(describeNetworkError(Object.assign(new Error(''), { code: 'ECONNRESET' })), 'the connection failed (ECONNRESET)');
    assert.equal(describeNetworkError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), 'socket hang up (ECONNRESET)');

    // localhost has one or two addresses here (an IPv6 one may be unreachable); either way the reason names the refusal.
    const closed = await new Promise<number>((resolve) => {
      const server = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = server.address() as net.AddressInfo;
        server.close(() => resolve(port));
      });
    });
    const reason = String.raw`(every address failed: )?connect E[A-Z]+ \S+(; connect E[A-Z]+ \S+)*$`;
    await assert.rejects(request(new URL(`http://localhost:${closed}/x`), { signal: new AbortController().signal, proxy: undefined }), new RegExp(`^Error: ${reason}`));
    await assert.rejects(request(new URL(`http://localhost:${closed}/x`), { signal: new AbortController().signal, proxy: undefined }), /ECONNREFUSED/);
    // The download names the request around that reason.
    await assert.rejects(fetchText(`http://localhost:${closed}/x`), new RegExp(String.raw`could not reach http://localhost:\d+/x: ${reason}`));
  });
});

describe('proxyFor', () => {
  const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

  it('reads HTTPS_PROXY for https and HTTP_PROXY for http, lowercase first, and ALL_PROXY for both', () => {
    assert.equal(proxyFor(new URL('https://a.example/x'), env({ HTTPS_PROXY: 'http://upper:1', https_proxy: 'http://lower:2' }))?.host, 'lower:2');
    assert.equal(proxyFor(new URL('http://a.example/x'), env({ HTTPS_PROXY: 'http://s:1', HTTP_PROXY: 'proxy.corp:3128' }))?.href, 'http://proxy.corp:3128/');
    assert.equal(proxyFor(new URL('https://a.example/x'), env({ ALL_PROXY: 'http://all:9' }))?.host, 'all:9');
    assert.equal(proxyFor(new URL('https://a.example/x'), env({ HTTP_PROXY: 'http://only-http:1' })), undefined);
    assert.equal(proxyFor(new URL('https://a.example/x'), env({ https_proxy: '', HTTPS_PROXY: 'http://upper:1' }))?.host, 'upper:1', 'an empty lowercase variable counts as not set, as in curl');
  });

  it('goes direct to loopback and to what NO_PROXY lists', () => {
    const proxy = { HTTPS_PROXY: 'http://proxy:1' };
    assert.equal(proxyFor(new URL('https://localhost:8443/x'), env(proxy)), undefined);
    assert.equal(proxyFor(new URL('https://127.0.0.1/x'), env(proxy)), undefined);
    assert.equal(proxyFor(new URL('https://[::1]/x'), env(proxy)), undefined);
    assert.equal(proxyFor(new URL('https://127.mirror.example/x'), env(proxy))?.host, 'proxy:1', 'a name is no loopback address');
    const cases: Array<[string, string, boolean]> = [
      ['*', 'https://any.example/', true],
      ['corp.example', 'https://corp.example/', true],
      ['corp.example', 'https://art.corp.example/', true],
      ['.corp.example', 'https://corp.example/', true],
      ['.corp.example', 'https://art.corp.example/', true],
      ['*.corp.example', 'https://art.corp.example/', true],
      ['*.corp.example', 'https://corp.example/', false],
      ['corp.example', 'https://notcorp.example/', false],
      ['art.corp.example:8443', 'https://art.corp.example:8443/', true],
      ['art.corp.example:8443', 'https://art.corp.example/', false],
      ['10.0.0.0/8', 'https://10.20.30.40/', true],
      ['10.0.0.0/8', 'https://11.0.0.1/', false],
      ['192.168.1.5', 'https://192.168.1.5/', true],
      ['fd00::1', 'https://[fd00::1]/', true],
      ['[fd00::1]:443', 'https://[fd00::1]/', true],
    ];
    for (const [noProxy, url, direct] of cases) {
      assert.equal(proxyFor(new URL(url), env({ ...proxy, NO_PROXY: `other.example, ${noProxy}` })) === undefined, direct, `NO_PROXY=${noProxy} ${url}`);
    }
  });

  it('refuses a proxy kind it cannot use, without printing the proxy login', () => {
    assert.throws(() => proxyFor(new URL('https://a.example/'), env({ HTTPS_PROXY: 'socks5://user:secret@proxy:1080' })), (error: Error) => {
      assert.match(error.message, /http and https proxies, not socks5/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  });
});

describe('mirror rules', () => {
  it('replaces a plain key wherever it occurs, and a regex key with its groups; the first rule that changes the URL wins', () => {
    const rules = mirrorRules({
      PORTLER_URL_REPLACEMENTS: JSON.stringify({
        'https://nothing.example/': 'https://never.example/',
        'regex:^https://github\\.com/([^/]+)/([^/]+)/releases/download/(?<rest>.+)': 'https://art.corp/artifactory/github/$1/${2}/${rest}',
        'https://github.com/': 'https://art.corp/artifactory/github-all/',
      }),
    } as NodeJS.ProcessEnv);
    assert.equal(rewriteUrl('https://github.com/oven-sh/bun/releases/download/bun-v1.2.0/bun.zip', rules), 'https://art.corp/artifactory/github/oven-sh/bun/bun-v1.2.0/bun.zip');
    assert.equal(rewriteUrl('https://github.com/oven-sh/bun/archive/main.zip', rules), 'https://art.corp/artifactory/github-all/oven-sh/bun/archive/main.zip');
    assert.equal(rewriteUrl('https://nodejs.org/dist/index.json', rules), 'https://nodejs.org/dist/index.json');
    const rust = mirrorRules({ PORTLER_URL_REPLACEMENTS: JSON.stringify({ 'regex:^https://(?P<host>[a-z.]+)/(\\w+)': 'https://m.corp/${host}/$2_x/${2}_y' }) } as NodeJS.ProcessEnv);
    assert.equal(rewriteUrl('https://a.example/dist', rust), 'https://m.corp/a.example//dist_y', 'Rust named groups, and $2_x names a group "2_x" as in mise');
    const inside = mirrorRules({ PORTLER_URL_REPLACEMENTS: JSON.stringify({ 'https://github.com/': 'https://ghproxy.example/https://github.com/' }) } as NodeJS.ProcessEnv);
    assert.equal(rewriteUrl('https://ghproxy.example/https://github.com/a/b', inside), 'https://ghproxy.example/https://github.com/a/b', 'a URL holding the value is not rewritten again');
    const shorter = mirrorRules({ PORTLER_URL_REPLACEMENTS: JSON.stringify({ 'https://art.corp/remote-old/': 'https://art.corp/', '/dist/': '/' }) } as NodeJS.ProcessEnv);
    assert.equal(rewriteUrl('https://art.corp/remote-old/node/v1.tgz', shorter), 'https://art.corp/node/v1.tgz', 'a value inside its key still rewrites');
    assert.equal(rewriteUrl('https://dl.example/dist/x', shorter), 'https://dl.example/x');
  });

  it('turns PORTLER_NODE_MIRROR and PORTLER_GO_MIRROR into rules for their upstream sites', () => {
    const rules = mirrorRules({ PORTLER_NODE_MIRROR: 'https://art.corp/node/', PORTLER_GO_MIRROR: 'https://art.corp/go' } as NodeJS.ProcessEnv);
    assert.equal(rewriteUrl('https://nodejs.org/dist/v24.1.0/SHASUMS256.txt', rules), 'https://art.corp/node/v24.1.0/SHASUMS256.txt');
    assert.equal(rewriteUrl('https://go.dev/dl/?mode=json&include=all', rules), 'https://art.corp/go/?mode=json&include=all');
    assert.equal(rewriteUrl('https://dl.google.com/go/go1.27.1.linux-amd64.tar.gz', rules), 'https://art.corp/go/go1.27.1.linux-amd64.tar.gz', 'where go.dev sends the downloads');
    assert.equal(rewriteUrl('https://nodejs.org/distribution', rules), 'https://nodejs.org/distribution');
    // A mirror named by host alone still counts as one, for its netrc login.
    assert.deepEqual([...mirrorHosts({ PORTLER_NODE_MIRROR: 'https://nodejs.mirror.corp' } as NodeJS.ProcessEnv)], ['nodejs.mirror.corp']);
    // A host the rule builds is no host: no netrc login goes to its first part.
    const built = JSON.stringify({ 'regex:^https://([^.]+)\\.example\\.org/': 'https://github.com$1.mirror.corp/' });
    assert.deepEqual([...mirrorHosts({ PORTLER_URL_REPLACEMENTS: built } as NodeJS.ProcessEnv)], []);
  });

  it('refuses rules that are not a JSON object of strings or not a regular expression', () => {
    assert.throws(() => mirrorRules({ PORTLER_URL_REPLACEMENTS: '["a"]' } as NodeJS.ProcessEnv), /must map upstream URLs to mirror URLs/);
    assert.throws(() => mirrorRules({ PORTLER_URL_REPLACEMENTS: '{' } as NodeJS.ProcessEnv), /must be a JSON object/);
    assert.throws(() => mirrorRules({ PORTLER_URL_REPLACEMENTS: '{"a": 1}' } as NodeJS.ProcessEnv), /needs a URL/);
    assert.throws(() => mirrorRules({ PORTLER_URL_REPLACEMENTS: '{"regex:(": "b"}' } as NodeJS.ProcessEnv), /not a regular expression/);
  });

  it('refuses a login no Authorization header can carry', () => {
    assert.equal(authorizationHeader({ password: 'tok' }, 'art.corp'), 'Bearer tok');
    assert.throws(() => authorizationHeader({ password: 'tok\n' }, 'art.corp'), /the login for art\.corp \(from ~\/\.portler\/config\.yml or netrc\) has a line break/);
    assert.throws(() => authorizationHeader({ username: 'a:b', password: 'p' }, 'art.corp'), /has a ":" in its username/);
  });

  it('reads machine entries from netrc and leaves out default', () => {
    const entries = parseNetrc('# company mirror\nmachine art.corp login ci password s3cret\ndefault login anon password x\nmachine other.corp\n  login a\n  password b\n');
    assert.deepEqual(Object.fromEntries(entries), { 'art.corp': { username: 'ci', password: 's3cret' }, 'other.corp': { username: 'a', password: 'b' } });
    const quoted = parseNetrc('machine a.corp login "x\\"y" password "two words#1"\nmacdef init\nmachine b.corp login m password m\n\nmachine c.corp login c password p#q\n');
    assert.deepEqual(Object.fromEntries(quoted), { 'a.corp': { username: 'x"y', password: 'two words#1' }, 'c.corp': { username: 'c', password: 'p#q' } }, 'quotes, escapes and a macro body as curl reads them');
    assert.deepEqual(Object.fromEntries(parseNetrc('# c\nmachine h login me password #abc\nmachine i\nlogin you\npassword\n  # rotated\n"#x"\n')), { h: { username: 'me', password: '#abc' }, i: { username: 'you', password: '#x' } }, 'only a line starting with # is a comment');
    assert.deepEqual(Object.fromEntries(parseNetrc('machine art.corp login u password p\nMachine evil.corp login x password y\nMACHINE other.corp\nLOGIN o\nPassword q\n')), { 'art.corp': { username: 'u', password: 'p' }, 'evil.corp': { username: 'x', password: 'y' }, 'other.corp': { username: 'o', password: 'q' } }, 'keywords in any case');
    assert.deepEqual(Object.fromEntries(parseNetrc('machine a login u password p\nmachine b login x password "open\n')), {}, 'a quote left open makes the file unreadable');
    assert.deepEqual(
      Object.fromEntries(parseNetrc('machine b.corp login me password "abc\nmachine a.corp login "svc user" password a-secret\n')),
      {},
      'a quote ends at its line, so it never takes the next machine in',
    );
    assert.deepEqual(Object.fromEntries(parseNetrc('machine a login me password pw LOGIN you password pw2\n')), { a: { username: 'me', password: 'pw' } }, 'the first value counts');
    assert.deepEqual(Object.fromEntries(parseNetrc('machine h login me password\nmachine other login u password p\n')), { other: { username: 'u', password: 'p' } }, 'a missing value never takes the next machine\'s login');
    assert.deepEqual(Object.fromEntries(parseNetrc('macdef init\r\ncd x\r\n\r\nmachine h login a password macdef\r\nmachine j login b password c\r\n')), { h: { username: 'a', password: 'macdef' }, j: { username: 'b', password: 'c' } }, 'CRLF macro bodies, and macdef as a value');
  });
});

describe('the user config', () => {
  const file = '/home/me/.portler/config.yml';

  it('reads mirrors, logins, CA files and the proxy from the user config', () => {
    const network = parseUserNetwork(
      [
        'mirrors:',
        '  urls:',
        '    "https://nodejs.org/dist/": "https://art.corp/artifactory/nodejs/"',
        'logins:',
        '  art.corp: { username: ci, password_env: TEST_TOKEN }',
        '  ghcr.example: { token: abc }',
        '  unset.example: { token_env: NOT_SET_ANYWHERE }',
        'ca_certs: [certs/corp.pem, /etc/ssl/corp.pem]',
        'proxy:',
        '  https: http://proxy.corp:3128',
        '  no_proxy: [corp.example, 10.0.0.0/8]',
        '',
      ].join('\n'),
      file,
      { TEST_TOKEN: 'tok' } as NodeJS.ProcessEnv,
    );
    assert.deepEqual(network.urls, [{ from: 'https://nodejs.org/dist/', to: 'https://art.corp/artifactory/nodejs/' }]);
    assert.deepEqual(Object.fromEntries(network.logins), { 'art.corp': { username: 'ci', password: 'tok' }, 'ghcr.example': { password: 'abc' } }, 'a login whose variable is unset is left out');
    assert.deepEqual(network.caCerts, ['/home/me/.portler/certs/corp.pem', '/etc/ssl/corp.pem']);
    assert.deepEqual(network.proxy, { https_proxy: 'http://proxy.corp:3128', no_proxy: 'corp.example,10.0.0.0/8' });
  });

  it('refuses a user config it cannot use, and a login in any mirror URL', () => {
    const parse = (text: string) => () => parseUserNetwork(text, file, {} as NodeJS.ProcessEnv);
    assert.throws(parse('mirror: {}'), /unknown key "mirror"/);
    assert.throws(parse('logins:\n  "https://art.corp": { token: x }'), /is not a host name/);
    assert.throws(parse('logins:\n  art.corp: { username: ci }'), /either username with password/);
    assert.throws(parse('logins:\n  art.corp: { username: ci, token: x }'), /a token goes without a username/);
    assert.throws(parse('mirrors:\n  urls:\n    "https://a/": "https://ci:pw@art.corp/"'), /carries a login/);
  });

  it('says a mistake in the user config is one there, not an install error of the project', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-userconfig-'));
    try {
      const config = path.join(dir, 'config.yml');
      await fs.writeFile(config, 'proxi:\n  https: http://127.0.0.1:47811\n');
      await fs.writeFile(path.join(dir, 'portler.yml'), 'runtime: node@22.22.1\n');
      const { spawnSync } = await import('node:child_process');
      const run = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', path.resolve(import.meta.dirname, '../bin/portler.ts'), 'x', '--', 'node', '--version'], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global'), PORTLER_CONFIG: config, PORTLER_NO_UPDATE_CHECK: '1' },
      });
      assert.equal(run.status, 1, run.stderr);
      assert.equal(run.stderr, `[portler] error: the user config ${config}: unknown key "proxi" (did you mean "proxy"?); use "mirrors", "logins", "ca_certs", "proxy"\n  If that is not a typo, it may be something from a newer Portler than this ${VERSION}. To update, run: git pull\n`);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses mirrors in portler.yml: they belong to the machine, not the project', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-project-'));
    try {
      await fs.writeFile(path.join(dir, 'portler.yml'), 'mirrors:\n  urls:\n    "https://nodejs.org/dist/": "https://art.corp/node/"\nservices:\n  x:\n    command: "true"\n');
      await assert.rejects(loadConfig(dir), /portler\.yml cannot hold "mirrors:": mirror rules belong to the machine, not the project\. Put them in ~\/\.portler\/config\.yml/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("tries the environment's rules first, then the user config's", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-config-'));
    try {
      const config = path.join(dir, 'config.yml');
      await fs.writeFile(config, 'mirrors:\n  urls:\n    "https://a.example/": "https://user.example/"\n    "https://b.example/": "https://user.example/b/"\n');
      setEnv({ PORTLER_CONFIG: config, PORTLER_URL_REPLACEMENTS: '{"https://a.example/": "https://env.example/"}' });
      assert.equal(rewriteUrl('https://a.example/x'), 'https://env.example/x');
      assert.equal(rewriteUrl('https://b.example/x'), 'https://user.example/b/x');
      assert.equal(rewriteUrl('https://c.example/x'), 'https://c.example/x');
      setEnv({ PORTLER_CONFIG: path.join(dir, 'missing.yml') });
      assert.throws(() => rewriteUrl('https://a.example/'), /cannot read .*missing\.yml: ENOENT/, 'a named config file must exist');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('gives a host the login the user config names for it, and a netrc login only to a host a rule or endpoint points at', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-config-'));
    try {
      const config = path.join(dir, 'config.yml');
      const netrc = path.join(dir, 'netrc');
      await fs.writeFile(config, 'mirrors:\n  urls:\n    "regex:^https://github\\\\.com/(.+)": "https://art.corp/github/$1"\nlogins:\n  api.github.com: { token_env: TEST_TOKEN }\n');
      await fs.writeFile(netrc, 'machine github.com login me password git-token\nmachine art.corp login ci password s3cret\nmachine releases.corp login r password rel\n');
      setEnv({ PORTLER_CONFIG: config, NETRC: netrc, TEST_TOKEN: 'ghp_x', PORTLER_RELEASES_URL: 'https://releases.corp/portler' });
      assert.deepEqual(loginFor('api.github.com'), { password: 'ghp_x' });
      assert.deepEqual(loginFor('art.corp'), { username: 'ci', password: 's3cret' });
      assert.deepEqual(loginFor('releases.corp'), { username: 'r', password: 'rel' });
      assert.equal(loginFor('github.com'), undefined, 'netrc has it, but no rule points at github.com');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('fills each proxy the environment does not name from the user config', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-config-'));
    try {
      const config = path.join(dir, 'config.yml');
      await fs.writeFile(config, 'proxy:\n  https: http://config-proxy:3128\n  http: http://config-http:8080\n');
      setEnv({ PORTLER_CONFIG: config, HTTP_PROXY: 'http://env-http:1' });
      assert.equal(proxyFor(new URL('https://a.example/'))?.host, 'config-proxy:3128', 'HTTP_PROXY names no proxy for https');
      assert.equal(proxyFor(new URL('http://a.example/'))?.host, 'env-http:1');
      assert.equal(proxyEnv().https_proxy, 'http://config-proxy:3128');
      assert.equal(proxyEnv().http_proxy, 'http://env-http:1', 'the environment\'s HTTP_PROXY, in both spellings, so mise reads the same one');
      assert.equal(proxyEnv().HTTP_PROXY, 'http://env-http:1');
      assert.equal(proxyEnv().HTTPS_PROXY, 'http://config-proxy:3128', 'the config\'s, in both spellings');
      setEnv({ PORTLER_CONFIG: config, https_proxy: 'http://env-https:1' });
      assert.equal(proxyFor(new URL('http://a.example/'))?.host, 'config-http:8080');
      setEnv({ PORTLER_CONFIG: config, HTTPS_PROXY: '' });
      assert.equal(proxyFor(new URL('https://a.example/'))?.host, 'config-proxy:3128', 'an empty variable counts as not set, as in curl');
      assert.equal(proxyEnv().HTTPS_PROXY, 'http://config-proxy:3128', 'the empty one does not stay next to the config\'s');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('says where a proxy it cannot use came from: the user config or the variable', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-config-'));
    try {
      const config = path.join(dir, 'config.yml');
      await fs.writeFile(config, 'proxy:\n  https: "not a url"\n  http: socks5://config-http:1080\n');
      setEnv({ PORTLER_CONFIG: config });
      assert.throws(() => proxyFor(new URL('https://a.example/')), (error: Error) => error.message === `the proxy from proxy.https in ${config} is not a URL`);
      assert.throws(() => proxyFor(new URL('http://a.example/')), /not socks5 ones \(the proxy from proxy\.http in .*config\.yml\)$/);
      setEnv({ PORTLER_CONFIG: config, https_proxy: 'not a url' });
      assert.throws(() => proxyFor(new URL('https://a.example/')), /^Error: the proxy from https_proxy is not a URL$/);
      setEnv({ PORTLER_CONFIG: config, ALL_PROXY: 'socks5://all:1080' });
      assert.throws(() => proxyFor(new URL('https://a.example/')), /\(the proxy from ALL_PROXY\)$/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('takes the proxy from the user config unless the environment sets one', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-config-'));
    try {
      const config = path.join(dir, 'config.yml');
      await fs.writeFile(config, 'proxy:\n  https: http://config-proxy:3128\n  http: http://config-http:8080\n  no_proxy: internal.example\n');
      setEnv({ PORTLER_CONFIG: config });
      assert.equal(proxyFor(new URL('https://a.example/'))?.host, 'config-proxy:3128');
      assert.equal(proxyFor(new URL('https://internal.example/')), undefined);
      setEnv({ PORTLER_CONFIG: config, HTTPS_PROXY: 'http://env-proxy:1' });
      assert.equal(proxyFor(new URL('https://a.example/'))?.host, 'env-proxy:1');
      assert.equal(proxyEnv().https_proxy, 'http://env-proxy:1', 'the environment\'s variable wins in either case, in lowercase');
      setEnv({ PORTLER_CONFIG: config, ALL_PROXY: 'http://env-all:1' });
      assert.equal(proxyFor(new URL('https://a.example/'))?.host, 'env-all:1', 'any proxy from the environment replaces the config\'s');
      assert.equal(proxyFor(new URL('https://internal.example/')), undefined, 'the config\'s no_proxy still counts');
      assert.equal(proxyEnv().http_proxy, undefined, 'ALL_PROXY names the proxy for http too');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------------------------------- the mirror and the proxy

interface Seen {
  path: string;
  host: string;
  authorization?: string;
}

describe('downloads through a proxy and a mirror with its own CA', () => {
  const seen: Seen[] = [];
  const tunnels: Array<{ authority: string; authorization?: string }> = [];
  let mirror: https.Server;
  let mirrorPort = 0;
  let proxy: http.Server;
  let proxyPort = 0;
  let proxyLogin: string | undefined;
  const tunnelSockets = new Set<net.Socket>();
  let dir = '';
  const payload = Buffer.from('runtime archive bytes\n'.repeat(1000));
  const payloadSum = createHash('sha256').update(payload).digest('hex');

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-net-'));
    const [key, cert] = await Promise.all([fs.readFile(path.join(TLS, 'server.key')), fs.readFile(path.join(TLS, 'server.pem'))]);
    mirror = https.createServer({ key, cert }, (request, response) => {
      seen.push({ path: request.url!, host: request.headers.host!, ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}) });
      if (request.url === '/index.json') return void response.end('{"ok":true}');
      if (request.url === '/archive.tar.gz') return void response.end(payload);
      if (request.url === '/hang') return;
      if (request.url === '/to-gone') {
        response.writeHead(302, { location: `https://other.test:${mirrorPort}/gone` });
        return void response.end();
      }
      if (request.url === '/release.tar.gz') {
        response.writeHead(302, { location: `https://other.test:${mirrorPort}/archive.tar.gz` });
        return void response.end();
      }
      if (request.url === '/to-other') {
        response.writeHead(302, { location: `https://other.test:${mirrorPort}/index.json` });
        return void response.end();
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => mirror.listen(0, '127.0.0.1', resolve));
    mirrorPort = (mirror.address() as net.AddressInfo).port;

    proxy = http.createServer((_request, response) => {
      response.writeHead(405);
      response.end();
    });
    proxy.on('connect', (request, socket: net.Socket, head) => {
      const authorization = request.headers['proxy-authorization'];
      tunnels.push({ authority: request.url!, ...(authorization ? { authorization } : {}) });
      if (proxyLogin !== undefined && authorization !== `Basic ${Buffer.from(proxyLogin).toString('base64')}`) {
        socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        return;
      }
      tunnelSockets.add(socket);
      const upstream = net.connect(mirrorPort, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      tunnelSockets.add(upstream);
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    proxyPort = (proxy.address() as net.AddressInfo).port;
  });

  after(async () => {
    // A CONNECT tunnel leaves the HTTP server, so closing the server's connections misses it.
    for (const socket of tunnelSockets) socket.destroy();
    mirror.closeAllConnections();
    proxy.closeAllConnections();
    await Promise.all([new Promise((resolve) => mirror.close(resolve)), new Promise((resolve) => proxy.close(resolve))]);
    await fs.rm(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    seen.length = 0;
    tunnels.length = 0;
    proxyLogin = undefined;
  });

  it('refuses a server whose certificate no trusted CA signed, and trusts one from PORTLER_CA_CERTS', async () => {
    setEnv({});
    await assert.rejects(fetchText(`https://localhost:${mirrorPort}/index.json`), /could not reach https:\/\/localhost:\d+\/index\.json: .*(self-signed|unable to verify|certificate)/i);
    setEnv({ PORTLER_CA_CERTS: path.join(TLS, 'ca.pem') });
    assert.equal(await fetchText(`https://localhost:${mirrorPort}/index.json`), '{"ok":true}');
    const ca = path.join(TLS, 'ca.pem');
    assert.deepEqual(extraCaFiles({ PORTLER_CA_CERTS: `a.pem${path.delimiter}b.pem`, NODE_EXTRA_CA_CERTS: ca } as NodeJS.ProcessEnv), ['a.pem', 'b.pem', ca]);
    assert.deepEqual(extraCaFiles({ NODE_EXTRA_CA_CERTS: path.join(dir, 'gone.pem') } as NodeJS.ProcessEnv), [], 'a missing NODE_EXTRA_CA_CERTS file is left out, as Node.js does');
  });

  it('names a CA file it cannot read', async () => {
    setEnv({ PORTLER_CA_CERTS: path.join(dir, 'missing.pem') });
    await assert.rejects(fetchText(`https://localhost:${mirrorPort}/index.json`), /cannot read the CA certificate file .*missing\.pem/);
  });

  it('names HTTPS_PROXY when its login is not URL-encoded', async () => {
    setEnv({ HTTPS_PROXY: `http://ci:50%off@127.0.0.1:${proxyPort}`, PORTLER_CA_CERTS: path.join(TLS, 'ca.pem') });
    await assert.rejects(fetchText(`https://mirror.test:${mirrorPort}/index.json`), /proxy login from HTTPS_PROXY is not URL-encoded; write a "%" in it as %25/);
  });

  it('tunnels https through HTTPS_PROXY with the proxy login, and checks the certificate of the host it asked for', async () => {
    setEnv({ HTTPS_PROXY: `http://ci:p%40ss@127.0.0.1:${proxyPort}`, PORTLER_CA_CERTS: path.join(TLS, 'ca.pem') });
    proxyLogin = 'ci:p@ss';
    assert.equal(await fetchText(`https://mirror.test:${mirrorPort}/index.json`), '{"ok":true}');
    assert.deepEqual(tunnels, [{ authority: `mirror.test:${mirrorPort}`, authorization: `Basic ${Buffer.from('ci:p@ss').toString('base64')}` }]);
    assert.equal(seen[0]?.host, `mirror.test:${mirrorPort}`);
    await assert.rejects(fetchText(`https://wrong.example:${mirrorPort}/index.json`), /altnames|does not match|certificate/i);
  });

  it('says when the proxy refuses, without its login', async () => {
    setEnv({ HTTPS_PROXY: `http://ci:wrong@127.0.0.1:${proxyPort}`, PORTLER_CA_CERTS: path.join(TLS, 'ca.pem') });
    proxyLogin = 'ci:right';
    await assert.rejects(fetchText(`https://mirror.test:${mirrorPort}/index.json`), (error: Error) => {
      assert.match(error.message, new RegExp(`^could not reach https://mirror\\.test:\\d+/index\\.json \\(through the proxy http://127\\.0\\.0\\.1:${proxyPort} from HTTPS_PROXY\\): the proxy answered 407 Proxy Authentication Required to CONNECT mirror\\.test:\\d+$`));
      assert.doesNotMatch(error.message, /wrong/);
      return true;
    });
  });

  it('names the mirror URL it asked, the upstream one and the proxy when a download fails, without the proxy login', async () => {
    setEnv({
      HTTPS_PROXY: `http://ci:s3cret@127.0.0.1:${proxyPort}`,
      PORTLER_CA_CERTS: path.join(TLS, 'ca.pem'),
      PORTLER_URL_REPLACEMENTS: JSON.stringify({ 'https://upstream.test/dist/': `https://mirror.test:${mirrorPort}/` }),
    });
    proxyLogin = 'ci:s3cret';
    await assert.rejects(fetchText('https://upstream.test/dist/gone.json'), (error: Error) => {
      assert.equal(error.message, `https://mirror.test:${mirrorPort}/gone.json (mirror for https://upstream.test/dist/gone.json, through the proxy http://127.0.0.1:${proxyPort} from HTTPS_PROXY) answered 404 Not Found`);
      return true;
    });
    const via = `mirror for https://upstream.test/dist/to-gone, through the proxy http://127.0.0.1:${proxyPort} from HTTPS_PROXY`;
    await assert.rejects(fetchText('https://upstream.test/dist/to-gone'), (error: Error) => {
      assert.equal(error.message, `https://other.test:${mirrorPort}/gone (redirected from https://mirror.test:${mirrorPort}/to-gone, ${via}) answered 404 Not Found`);
      return true;
    });
    await assert.rejects(fetchText('https://upstream.test/dist/hang', AbortSignal.timeout(200)), (error: Error) => {
      assert.ok(error instanceof RequestTimeoutError);
      assert.equal(error.name, 'TimeoutError', 'callers that look for a timeout by name still find it');
      assert.equal(error.message, `https://mirror.test:${mirrorPort}/hang (mirror for https://upstream.test/dist/hang, through the proxy http://127.0.0.1:${proxyPort} from HTTPS_PROXY)`);
      return true;
    });
    setEnv({});
    await assert.rejects(fetchText('https://portler-test.invalid'), /^Error: could not reach https:\/\/portler-test\.invalid\/ \(without a proxy\): /, 'no mirror is named where none was used');
    await assert.rejects(fetchText('https://portler-test.invalid/index.json'), /^Error: could not reach https:\/\/portler-test\.invalid\/index\.json \(without a proxy\): /);
  });

  it('skips the proxy for hosts in NO_PROXY', async () => {
    setEnv({ HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: 'localhost', PORTLER_CA_CERTS: path.join(TLS, 'ca.pem') });
    assert.equal(await fetchText(`https://localhost:${mirrorPort}/index.json`), '{"ok":true}');
    assert.equal(tunnels.length, 0);
  });

  it('sends upstream URLs to the mirror a rule names, with its netrc login, and never a login to the upstream or past a redirect to another host', async () => {
    const netrc = path.join(dir, 'netrc');
    await fs.writeFile(netrc, `machine mirror.test login ci password s3cret\nmachine upstream.test login no password never\nmachine other.test login no password never\n`);
    setEnv({
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
      PORTLER_CA_CERTS: path.join(TLS, 'ca.pem'),
      NETRC: netrc,
      PORTLER_URL_REPLACEMENTS: JSON.stringify({ 'https://upstream.test/dist/': `https://mirror.test:${mirrorPort}/` }),
    });
    assert.equal(await fetchText('https://upstream.test/dist/index.json'), '{"ok":true}');
    const file = path.join(dir, 'download');
    let from = '';
    await downloadVerified('https://upstream.test/dist/archive.tar.gz', file, { algorithm: 'sha256', hex: payloadSum }, undefined, (_size, url) => (from = url));
    assert.deepEqual(await fs.readFile(file), payload);
    assert.equal(from, `https://mirror.test:${mirrorPort}/archive.tar.gz`);
    const login = `Basic ${Buffer.from('ci:s3cret').toString('base64')}`;
    assert.deepEqual(seen.map((request) => [request.path, request.authorization]), [['/index.json', login], ['/archive.tar.gz', login]]);
    // A release that redirects to a CDN is named by its own URL, not the CDN's.
    await downloadVerified('https://upstream.test/dist/release.tar.gz', file, { algorithm: 'sha256', hex: payloadSum }, undefined, (_size, url) => (from = url));
    assert.equal(from, `https://mirror.test:${mirrorPort}/release.tar.gz`);

    // A redirect to a host no rule names gets no login, though netrc has one for it.
    seen.length = 0;
    await fetchText('https://upstream.test/dist/to-other');
    assert.deepEqual(seen.map((request) => [request.host, request.authorization]), [[`mirror.test:${mirrorPort}`, login], [`other.test:${mirrorPort}`, undefined]]);

    // Without a rule, the upstream gets no login either.
    seen.length = 0;
    setEnv({ HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, PORTLER_CA_CERTS: path.join(TLS, 'ca.pem'), NETRC: netrc });
    await fetchText(`https://upstream.test:${mirrorPort}/index.json`);
    assert.deepEqual(seen.map((request) => request.authorization), [undefined]);
  });

  it('refuses a rule that leads to plain http anywhere but this machine', async () => {
    setEnv({ PORTLER_URL_REPLACEMENTS: JSON.stringify({ 'https://upstream.test/': 'http://mirror.test/' }) });
    await assert.rejects(fetchText('https://upstream.test/index.json'), /use https \(plain http only to localhost/);
  });
});
