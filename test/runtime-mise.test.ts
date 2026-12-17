/**
 * `mise:` entries. A fake mise (a shell script) stands in for the real one, placed where Portler keeps its checked
 * mise; the download of the real one is only tried against a local server that serves the wrong file.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { normalizeRuntime } from '../src/config/runtime.ts';
import { resolveImageRuntimes } from '../src/runtime/dockerfile.ts';
import { resolveRuntime } from '../src/runtime/index.ts';
import { lockEntry } from '../src/runtime/lock.ts';
import { hostTarget, targetName } from '../src/runtime/platform.ts';
import { installDir, planVersion } from '../src/runtime/store.ts';
import { findTool } from '../src/runtime/tools.ts';
import { MISE_VERSION, proxyFailure } from '../src/runtime/tools/mise.ts';
import { resetNetworkSettings } from '../src/net/settings.ts';
import { isPidAlive } from '../src/process/pids.ts';
import { fnv1aBase36 } from '../src/util/hash.ts';

// `latest` answers as mise would (nothing for 9.9); `install` writes a program `<tool>-tool` that prints the version. FAKE_MISE_BIN_PATH sends
// bin-paths elsewhere, FAKE_MISE_FAIL makes install fail. Each call's arguments and environment go to the log.
const FAKE_MISE = `#!/bin/sh
log="$(dirname "$0")/../calls.log"
{ echo "ARGS $*"; env | grep -E '^(MISE_|SSL_CERT_FILE=|https_proxy=|HTTPS_PROXY=|http_proxy=|HTTP_PROXY=|no_proxy=|NO_PROXY=|GITHUB_TOKEN=|GH_TOKEN=)' | sed 's/^/ENV /'; echo "NETRC $(cat "$MISE_NETRC_FILE" | tr '\\n' ';')"; echo "CWD $(pwd)"; } >> "$log"
case "$1" in
  latest)
    echo "mise WARN  deprecated [setting.python.default_packages_file]: Default python package files are deprecated." >&2
    if [ -n "\${FAKE_MISE_OFFLINE:-}" ]; then echo "mise WARN  Remote versions cannot be fetched for $2" >&2; exit 0; fi
    if [ -n "\${FAKE_MISE_TUNNEL:-}" ]; then
      echo "mise WARN  HTTP GET https://api.github.com/repos/koalaman/shellcheck/releases?per_page=100 attempt 2 failed after 189µs (transient): error sending request; retrying in 682ms" >&2
      echo "mise WARN  Remote versions cannot be fetched for koalaman/shellcheck: failed to read GitHub releases of koalaman/shellcheck from mise-versions.jdx.dev (error sending request: client error (Connect): tunnel error: failed to create underlying connection: tcp connect error: Connection refused (os error 111)), and from api.github.com after it: error sending request: client error (Connect): tunnel error: failed to create underlying connection: tcp connect error: Connection refused (os error 111)" >&2
      exit 0
    fi
    case "$2" in
      java@lts) echo '25.0.5.1+2.0.LTS' ;;
      java@kona-17) echo 'kona-17.0.21.1.b1' ;;
      *@9.9) ;;
      *@1.7.0) echo 1.7.0 ;;
      *) echo 1.7.1 ;;
    esac ;;
  install)
    if [ -n "\${FAKE_MISE_FAIL:-}" ]; then printf '%s\\n' "mise ERROR no such tool via https://ci:s3cret@proxy.example:3128 for https://dl.example/file.tar.gz?sig=k3y" "mise ERROR Run with --verbose or MISE_VERBOSE=1 for more information" >&2; exit 1; fi
    if [ "$2" = "slow@1.7.1" ]; then sleep 60 & echo $! > "$(dirname "$0")/../helper.pid"; mkdir -p "$MISE_DATA_DIR/partial"; wait; fi
    tool="\${2%@*}"; version="\${2##*@}"; dir="$MISE_DATA_DIR/installs/$(echo "$tool" | tr ':/' '--')/$version/bin"
    mkdir -p "$dir" && printf '#!/bin/sh\\necho %s\\n' "$version" > "$dir/$(echo "$tool" | tr ':/' '--')-tool" && chmod 755 "$dir"/*
    : > "$dir/not-a-program"; ln -s /bin/sh "$dir/outside-program" ;;
  bin-paths)
    tool="\${2%@*}"; version="\${2##*@}"
    echo "\${FAKE_MISE_BIN_PATH:-$MISE_DATA_DIR/installs/$(echo "$tool" | tr ':/' '--')/$version/bin}" ;;
  *) exit 2 ;;
esac
`;

const HOST = targetName(hostTarget());
let globalDir: string;
let miseDir: string;
let server: http.Server;
const saved: Record<string, string | undefined> = {};
const VARIABLES = [
  'PORTLER_GLOBAL_DIR', 'PORTLER_URL_REPLACEMENTS', 'PORTLER_NODE_MIRROR', 'PORTLER_GO_MIRROR', 'PORTLER_CONFIG', 'MISE_EXPERIMENTAL', 'GITHUB_TOKEN', 'GH_TOKEN',
  'FAKE_MISE_BIN_PATH', 'FAKE_MISE_FAIL', 'FAKE_MISE_OFFLINE', 'FAKE_MISE_TUNNEL', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy',
  'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'PORTLER_POLICY_FILE', 'PORTLER_IMAGE_REPLACEMENTS', 'PORTLER_CA_CERTS',
];

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** Puts the fake mise where Portler keeps its checked mise, with the marker that says it is installed. */
async function placeFakeMise(): Promise<void> {
  await fs.mkdir(path.join(miseDir, 'bin'), { recursive: true });
  await fs.writeFile(path.join(miseDir, 'bin', 'mise'), FAKE_MISE, { mode: 0o755 });
  const marker = { tool: 'mise', version: MISE_VERSION, target: HOST, lts: false, artifacts: [] };
  await fs.writeFile(path.join(miseDir, '.portler-runtime.json'), JSON.stringify(marker));
}

async function calls(): Promise<string> {
  return fs.readFile(path.join(miseDir, 'calls.log'), 'utf8').catch(() => '');
}

before(async () => {
  for (const name of VARIABLES) saved[name] = process.env[name];
  for (const name of VARIABLES) delete process.env[name];
  server = http.createServer((request, response) => (request.url!.startsWith('/missing/') ? response.writeHead(404).end() : response.writeHead(200).end('not the mise archive')));
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  globalDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-mise-')));
  process.env.PORTLER_GLOBAL_DIR = globalDir;
  miseDir = installDir('mise', MISE_VERSION, hostTarget());
});

beforeEach(async () => {
  for (const name of VARIABLES) if (name !== 'PORTLER_GLOBAL_DIR') delete process.env[name];
  resetNetworkSettings();
  await fs.rm(path.join(globalDir, 'config.yml'), { force: true });
});

after(async () => {
  for (const name of VARIABLES) setEnv(name, saved[name]);
  resetNetworkSettings();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(globalDir, { recursive: true, force: true });
});

describe('mise: entries', () => {
  it('runs nothing from a mise download that does not match the pinned checksum', async () => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ 'regex:^https://(.*)$': `${base}/$1` });
    try {
      await assert.rejects(resolveRuntime(['mise:checked@1.7'], undefined), new RegExp(`^Error: could not get mise ${MISE_VERSION.replaceAll('.', '\\.')}, the program Portler installs mise:checked with: \\S+ \\(mirror for https://github\\.com/jdx/mise/releases/\\S+\\) does not match its published checksum`));
      await assert.rejects(fs.access(path.join(miseDir, 'bin', 'mise')));
    } finally {
      delete process.env.PORTLER_URL_REPLACEMENTS;
    }
  });

  it('says that the download of mise itself failed, with the URL and status, not that the tool\'s list could not be read', async () => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ 'regex:^https://(.*)$': `${base}/missing/$1` });
    try {
      await assert.rejects(resolveRuntime(['mise:maven@3'], undefined), (error: Error) => {
        const url = `${base}/missing/github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-`;
        assert.ok(error.message.startsWith(`could not get mise ${MISE_VERSION}, the program Portler installs mise:maven with: ${url}`), error.message);
        assert.match(error.message, /\) answered 404 Not Found$/);
        assert.doesNotMatch(error.message, /release list|No installed version/);
        return true;
      });
    } finally {
      delete process.env.PORTLER_URL_REPLACEMENTS;
    }
  });

  it('installs a tool with the checked mise, isolated from the user\'s mise settings, and puts its programs on PATH', async () => {
    await placeFakeMise();
    process.env.MISE_EXPERIMENTAL = '1';
    process.env.GITHUB_TOKEN = 'from-the-shell';
    process.env.PORTLER_NODE_MIRROR = 'https://mirror.example/node/';
    process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ 'https://github.com/': 'https://mirror.example/gh/', 'http://deb.debian.org/debian/': 'http://apt.example/debian/', 'https://pypi.org/': 'http://apt.example/pypi/', 'regex:^https://(\\w+)\\.example\\.org/': 'http://$1.apt.example/' });
    // A run a killed Portler left: its pid is gone.
    await fs.mkdir(path.join(globalDir, 'runtimes', '.mise', 'runs', 'run-999999999-left'), { recursive: true });
    await fs.writeFile(
      path.join(globalDir, 'config.yml'),
      ['logins:', '  mirror.example:', '    username: me', '    password: secret', '  apt.example:', '    username: plain', '    password: text', '  tokens.example:', '    token: abc', 'proxy:', '  https: http://proxy.example:3128', ''].join('\n'),
    );
    const runtime = await resolveRuntime(['mise:aqua:owner/hello@1.7'], undefined);
    const dir = installDir('mise:aqua:owner/hello', '1.7.1', hostTarget());
    assert.deepEqual(runtime.paths, [`${dir}/bin`]);
    assert.ok(dir.includes(`${path.sep}mise${path.sep}aqua+owner${path.sep}hello${path.sep}`), dir);
    // Programs only, linked from mise's bin folder inside the install; not one that leads out of it.
    assert.deepEqual(await fs.readdir(path.join(dir, 'bin')), ['aqua-owner-hello-tool']);
    assert.ok((await fs.realpath(path.join(dir, 'bin', 'aqua-owner-hello-tool'))).startsWith(path.join(dir, 'mise')));
    const log = await calls();
    assert.match(log, /ARGS latest aqua:owner\/hello@1\.7\n/);
    assert.match(log, /ARGS install aqua:owner\/hello@1\.7\.1/);
    assert.match(log, /ENV MISE_NO_CONFIG=1/);
    assert.match(log, /ENV MISE_DISABLE_BACKENDS=asdf,vfox/);
    assert.doesNotMatch(log, /MISE_EXPERIMENTAL/);
    assert.ok(log.includes(`ENV MISE_DATA_DIR=${dir}/mise\n`));
    // Rules mise's regular expressions can read; none to a plain http mirror elsewhere.
    const rules = JSON.parse(/ENV MISE_URL_REPLACEMENTS=(.*)/.exec(log)![1]!) as Record<string, string>;
    assert.deepEqual(Object.values(rules), ['https://mirror.example/gh/', 'https://mirror.example/node/', 'https://mirror.example/node']);
    assert.doesNotMatch(Object.keys(rules).join(' '), /\(\?=/);
    assert.doesNotMatch(log, /GITHUB_TOKEN/);
    assert.match(log, /ENV https_proxy=http:\/\/proxy\.example:3128/);
    // A mirror on this machine is never asked through the proxy, as for Portler's own downloads.
    assert.match(log, /ENV no_proxy=localhost,127\.0\.0\.1,::1\n/);
    assert.match(log, /ENV NO_PROXY=localhost,127\.0\.0\.1,::1\n/);
    // A password login for the mirror; a token has no netrc form.
    assert.match(log, /NETRC machine mirror\.example login me password secret;/);
    assert.doesNotMatch(log, /tokens\.example/);
    assert.doesNotMatch(log, /apt\.example login/, 'no login for a host reached over plain http');
    assert.match(log, /ENV MISE_PYTHON_DEFAULT_PACKAGES_FILE=.*no-default-packages/);
    assert.match(log, /ENV MISE_GITLAB_GLAB_CLI_TOKENS=false/);
    assert.match(log, /ENV MISE_FORGEJO_FJ_CLI_TOKENS=false/);
    // The run's folder, with the netrc in it, is gone after.
    assert.deepEqual(await fs.readdir(path.join(globalDir, 'runtimes', '.mise', 'runs')), []);
  });

  it('takes the version mise picks, keeps its answer for a day, and names a version mise does not have', async () => {
    await placeFakeMise();
    const pick = async (selector: string) => (await planVersion('mise:java', selector, hostTarget())).version;
    assert.equal(await pick('lts'), '25.0.5.1+2.0.LTS');
    assert.equal(await pick('kona-17'), 'kona-17.0.21.1.b1');
    await assert.rejects(pick('9.9'), /no mise:java release matches mise:java@9\.9/);
    const asked = (await calls()).match(/ARGS latest java@lts/g)?.length;
    assert.equal(await pick('lts'), '25.0.5.1+2.0.LTS');
    assert.equal((await calls()).match(/ARGS latest java@lts/g)?.length, asked, 'the second plan reads the kept answer');
  });

  it('gives mise a GitHub token only from the user config, and refuses a rule mise cannot read', async () => {
    await placeFakeMise();
    await fs.writeFile(path.join(globalDir, 'config.yml'), ['logins:', '  api.github.com:', '    token: from-config', ''].join('\n'));
    await resolveRuntime(['mise:tokened@1.7'], undefined);
    assert.match(await calls(), /ENV GITHUB_TOKEN=from-config/);
    // A rule for part of GitHub's API would take the token along to the mirror.
    process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ 'https://api.github.com/repos/': 'https://mirror.example/gh-api/' });
    await resolveRuntime(['mise:pathrule@1.7'], undefined);
    const lastRun = (await calls()).split('ARGS ').at(-1)!;
    assert.doesNotMatch(lastRun, /GITHUB_TOKEN/);
    process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ 'regex:^https://example\\.org(?=/)': 'https://mirror.example' });
    try {
      await assert.rejects(resolveRuntime(['mise:lookahead@1.7'], undefined), /lookahead or lookbehind/);
    } finally {
      delete process.env.PORTLER_URL_REPLACEMENTS;
    }
  });

  it('gives mise the proxy and the mirror rules a locked admin policy sets, over the environment and the user config', async () => {
    await placeFakeMise();
    const policyDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-mise-policy-')));
    try {
      const policyFile = path.join(policyDir, 'policy.yml');
      await fs.writeFile(policyFile, ['version: 1', 'network:', '  mirrors:', '    urls: { "https://github.com/": "https://policy.example/gh/" }',
        '  proxy: { https: "http://policy-proxy.example:3128", no_proxy: [corp.example] }', '  locked: [mirrors, proxy]', ''].join('\n'), { mode: 0o644 });
      process.env.PORTLER_POLICY_FILE = policyFile;
      await fs.writeFile(path.join(globalDir, 'config.yml'), ['proxy:', '  https: http://user-proxy.example:1', '  http: http://user-proxy.example:1', ''].join('\n'));
      process.env.HTTPS_PROXY = 'http://env-proxy.example:2';
      process.env.HTTP_PROXY = 'http://env-proxy.example:2';
      process.env.NO_PROXY = '*';
      process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ 'https://github.com/': 'https://env.example/gh/' });
      await resolveRuntime(['mise:policed@1.7'], undefined);
      const lastRun = (await calls()).split('ARGS ').at(-1)!;
      assert.match(lastRun, /ENV https_proxy=http:\/\/policy-proxy\.example:3128\n/);
      assert.match(lastRun, /ENV HTTPS_PROXY=http:\/\/policy-proxy\.example:3128\n/, 'both spellings: mise reads the uppercase one first');
      assert.doesNotMatch(lastRun, /http_proxy=|HTTP_PROXY=|env-proxy|user-proxy/i, 'no proxy from the environment or the user config');
      assert.match(lastRun, /ENV NO_PROXY=localhost,127\.0\.0\.1,::1,corp\.example\n/, 'the environment\'s NO_PROXY=* does not get around the policy');
      const rules = JSON.parse(/ENV MISE_URL_REPLACEMENTS=(.*)/.exec(lastRun)![1]!) as Record<string, string>;
      assert.equal(rules['https://github.com/'], 'https://policy.example/gh/', 'the locked rule comes first, and mise keeps the first');
    } finally {
      await fs.rm(policyDir, { recursive: true, force: true });
    }
  });

  it('gives mise a mirror on this machine over plain http, and no rule that turns https into plain http', async () => {
    await placeFakeMise();
    process.env.PORTLER_GO_MIRROR = 'http://localhost';
    process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ 'https:': 'http:' });
    await resolveRuntime(['mise:plain@1.7'], undefined);
    const rules = JSON.parse([...(await calls()).matchAll(/ENV MISE_URL_REPLACEMENTS=(.*)/g)].at(-1)![1]!) as Record<string, string>;
    assert.deepEqual(Object.values(rules), ['http://localhost/', 'http://localhost', 'http://localhost/', 'http://localhost']);
  });

  it('uses the answer from earlier when mise cannot read the list, and says why when there is none', async () => {
    await placeFakeMise();
    const tool = findTool('mise:offline')!;
    const kept = path.join(globalDir, 'runtimes', 'mise', 'offline', `index-${fnv1aBase36(`${tool.indexUrl(hostTarget())}#1.7`)}.json`);
    await fs.mkdir(path.dirname(kept), { recursive: true });
    await fs.writeFile(kept, '1.7.0\n');
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await fs.utimes(kept, twoDaysAgo, twoDaysAgo);
    // A newer install that also starts with 1.7 does not replace mise's answer.
    const newer = installDir('mise:offline', '1.7.1', hostTarget());
    await fs.mkdir(newer, { recursive: true });
    await fs.writeFile(path.join(newer, '.portler-runtime.json'), JSON.stringify({ tool: 'mise:offline', version: '1.7.1', target: HOST, lts: false, artifacts: [] }));
    process.env.FAKE_MISE_OFFLINE = '1';
    assert.equal((await planVersion('mise:offline', '1.7', hostTarget())).version, '1.7.0');
    assert.equal(await fs.readFile(kept, 'utf8'), '1.7.0\n', 'the answer from earlier is kept');
    await assert.rejects(planVersion('mise:offline', '2', hostTarget()), (error: Error) => /cannot be fetched/.test(error.message) && !/deprecated/.test(error.message));
  });

  it('says in one line that mise could not connect to the proxy, and where the proxy was set', async () => {
    await placeFakeMise();
    process.env.FAKE_MISE_TUNNEL = '1';
    const short = (where: string) => (error: Error): boolean => {
      assert.match(error.message, new RegExp(`could not reach https://api\\.github\\.com/repos/koalaman/shellcheck/releases \\(through the proxy http://127\\.0\\.0\\.1:9 from ${where}\\): cannot connect to the proxy: Connection refused \\(os error 111\\)`));
      assert.doesNotMatch(error.message, /mise WARN|retrying|tunnel error/);
      return true;
    };
    process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
    await assert.rejects(planVersion('mise:tunnel', '1', hostTarget()), short('HTTPS_PROXY'));
    delete process.env.HTTPS_PROXY;
    await fs.writeFile(path.join(globalDir, 'config.yml'), 'proxy:\n  https: http://127.0.0.1:9\n');
    resetNetworkSettings();
    await assert.rejects(planVersion('mise:tunnel', '2', hostTarget()), short(`proxy\\.https in ${path.join(globalDir, 'config.yml').replace(/[.]/g, '\\.')}`));
  });

  it('blames the proxy only when mise ended on it, and says what the proxy answered', () => {
    const proxy = new URL('http://127.0.0.1:9');
    const through = () => proxy;
    assert.equal(proxyFailure(['mise WARN  tunnel error: unsuccessful', 'mise ERROR checksum failed for https://dl.example/x'], through), undefined, 'a retry before is not the cause');
    assert.equal(proxyFailure(['mise ERROR https://dl.example/x: tunnel error: Connection refused (os error 111)'], () => undefined), undefined, 'not through a proxy');
    assert.match(proxyFailure(['mise ERROR https://dl.example/x: client error (Connect): tunnel error: proxy authorization required'], through)!, /through the proxy http:\/\/127\.0\.0\.1:9\): the proxy wants a login \(407\)/);
    assert.match(proxyFailure(['mise ERROR https://dl.example/x: tunnel error: unsuccessful'], through)!, /: the proxy did not open a connection for it$/);
    assert.match(
      proxyFailure(['mise WARN  HTTP GET https://mise-versions.jdx.dev/data/x.toml attempt 2 failed: error sending request', 'mise WARN  HTTP GET https://api.github.com/repos/a/b/releases attempt 2 failed', 'mise WARN  Remote versions cannot be fetched for a/b: failed to read from mise-versions.jdx.dev (tunnel error: unsuccessful), and from api.github.com after it: client error (Connect): tunnel error: Connection refused (os error 111)'], through)!,
      /^could not reach https:\/\/api\.github\.com\/repos\/a\/b\/releases \(/,
      'the URL of the request that failed last',
    );
    assert.equal(proxyFailure(['mise WARN  Remote versions cannot be fetched for a/b: failed to read GitHub releases of a/b from mise-versions.jdx.dev (tunnel error: unsuccessful), and from api.github.com after it: 403 Forbidden'], through), undefined, 'the last source failed otherwise');
    assert.match(proxyFailure(['mise ERROR error sending request for url (https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-linux-amd64): client error (Connect): tunnel error: unsuccessful'], through)!, /^could not reach https:\/\/github\.com\/jqlang\/jq\/releases\/download\/jq-1\.7\.1\/jq-linux-amd64 \(through/);
  });

  it('still lets mise try a proxy Portler cannot use itself', async () => {
    await placeFakeMise();
    process.env.ALL_PROXY = 'socks5://127.0.0.1:1080';
    assert.equal((await planVersion('mise:socks', '1.7', hostTarget())).version, '1.7.1');
  });

  it('shows a mistake in the user config as one, also when mise itself is not there yet', async () => {
    await fs.rm(miseDir, { recursive: true, force: true });
    await fs.writeFile(path.join(globalDir, 'config.yml'), 'proxi: {}\n');
    resetNetworkSettings();
    const lock = { file: path.join(globalDir, 'portler.lock'), runtimes: new Map([['mise:noconfig@1.7', { version: '1.7.1' }]]) };
    await assert.rejects(resolveRuntime(['mise:noconfig@1.7'], lock), (error: Error) => {
      assert.match(error.message, /^the user config .*config\.yml: unknown key "proxi" \(did you mean "proxy"\?\)/);
      return true;
    });
  });

  it('never installs into a folder that holds another tool', async () => {
    await placeFakeMise();
    const dir = installDir('mise:taken', '1.7.1', hostTarget());
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, '.portler-runtime.json'), JSON.stringify({ tool: 'mise:other', version: '1.7.1', target: HOST, lts: false, artifacts: [] }));
    await assert.rejects(resolveRuntime(['mise:taken@1.7'], undefined), /holds mise:other/);
    assert.ok(await fs.stat(path.join(dir, '.portler-runtime.json')));
  });

  it('removes a failed install and says what mise said', async () => {
    await placeFakeMise();
    process.env.FAKE_MISE_FAIL = '1';
    try {
      await assert.rejects(resolveRuntime(['mise:failing@1.7.0'], undefined), (error: Error) => {
        assert.match(error.message, /no such tool via https:\/\/ci:\*\*\*@proxy\.example:3128 for https:\/\/dl\.example\/file\.tar\.gz\?…$/);
        assert.doesNotMatch(error.message, /s3cret|k3y/);
        assert.doesNotMatch(error.message, /verbose/i, 'no hint about a setting this mise does not read');
        return true;
      });
    } finally {
      delete process.env.FAKE_MISE_FAIL;
    }
    await assert.rejects(fs.access(installDir('mise:failing', '1.7.0', hostTarget())));
  });

  it('stops mise and what it started on cancel, before it removes the install', async () => {
    await placeFakeMise();
    const pidFile = path.join(miseDir, 'helper.pid');
    await fs.rm(pidFile, { force: true });
    const controller = new AbortController();
    const install = resolveRuntime(['mise:slow@1.7'], undefined, controller.signal);
    let helper = 0;
    for (let tries = 0; helper === 0 && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      helper = Number(await fs.readFile(pidFile, 'utf8').catch(() => '0'));
    }
    assert.ok(helper > 0, 'the fake mise started its helper');
    controller.abort();
    await assert.rejects(install);
    // The helper is this test's own grandchild; a zombie waiting for its reaper counts as stopped.
    assert.equal(isPidAlive(helper), false);
    await assert.rejects(fs.access(installDir('mise:slow', '1.7.1', hostTarget())));
  });

  it('refuses a bin folder outside the install', async () => {
    await placeFakeMise();
    process.env.FAKE_MISE_BIN_PATH = '/usr/bin';
    try {
      await assert.rejects(resolveRuntime(['mise:outside@1.7'], undefined), /outside the install/);
    } finally {
      delete process.env.FAKE_MISE_BIN_PATH;
    }
    await assert.rejects(fs.access(installDir('mise:outside', '1.7.1', hostTarget())));
  });

  it('reads mise tool names and versions that are safe as folders, and keeps them out of generated images', async () => {
    for (const name of ['mise:jq', 'mise:aqua:cli/cli', 'mise:npm:@scope/name', 'mise:cargo:ripgrep']) assert.ok(findTool(name), name);
    for (const name of ['mise:', 'mise:../x', 'mise:a/../b', 'mise:a::b', 'mise:a b', 'mise:a/', 'mise:-x']) assert.equal(findTool(name), undefined, name);
    assert.deepEqual(normalizeRuntime(['mise:jq@latest', 'mise:java@temurin-21'], 'runtime'), ['mise:jq@latest', 'mise:java@temurin-21']);
    assert.throws(() => normalizeRuntime(['mise:jq@1/2'], 'runtime'), /no version Portler understands/);
    await assert.rejects(resolveImageRuntimes(['mise:jq@1.7'], undefined), /generated image cannot install mise: entries/);
  });

  it('locks only the version mise picks, and installs that version without asking mise again', async () => {
    await placeFakeMise();
    const locked = await lockEntry('mise:locked@1.7');
    assert.deepEqual(locked, { version: '1.7.1' });
    await fs.rm(path.join(miseDir, 'calls.log'), { force: true });
    const lock = { file: path.join(globalDir, 'portler.lock'), runtimes: new Map([['mise:locked@1.7', { version: '1.7.0' }]]) };
    const runtime = await resolveRuntime(['mise:locked@1.7'], lock);
    assert.deepEqual(runtime.paths, [`${installDir('mise:locked', '1.7.0', hostTarget())}/bin`]);
    const log = await calls();
    assert.match(log, /ARGS latest locked@1\.7\.0\n/, 'mise is asked whether it knows the exact version');
    assert.match(log, /ARGS install locked@1\.7\.0\n/);
    await fs.rm(path.join(miseDir, 'calls.log'), { force: true });
    await resolveRuntime(['mise:locked@1.7'], { ...lock, file: path.join(globalDir, 'again.lock') });
    assert.equal(await calls(), '', 'an installed locked version runs without mise');

    const fuzzy = { file: lock.file, runtimes: new Map([['mise:fuzzy@1.7', { version: '1.7' }]]) };
    await assert.rejects(resolveRuntime(['mise:fuzzy@1.7'], fuzzy), /mise:fuzzy does not know the version 1\.7 portler\.lock names \(it picks 1\.7\.1\)/);
    const word = { file: lock.file, runtimes: new Map([['mise:word@latest', { version: 'latest' }]]) };
    await assert.rejects(resolveRuntime(['mise:word@latest'], word), /portler\.lock does not fit it, as latest is not a version/);
  });
});
