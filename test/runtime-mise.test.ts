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
import { hostTarget, targetName } from '../src/runtime/platform.ts';
import { installDir } from '../src/runtime/store.ts';
import { findTool } from '../src/runtime/tools.ts';
import { MISE_VERSION } from '../src/runtime/tools/mise.ts';
import { resetNetworkSettings } from '../src/net/settings.ts';

// ls-remote lists these; `install` writes a program `<tool>-tool` that prints the version. FAKE_MISE_BIN_PATH sends
// bin-paths elsewhere, FAKE_MISE_FAIL makes install fail. Each call's arguments and environment go to the log.
const FAKE_MISE = `#!/bin/sh
log="$(dirname "$0")/../calls.log"
{ echo "ARGS $*"; env | grep -E '^(MISE_|SSL_CERT_FILE=|https_proxy=|PORTLER_TEST_)' | sed 's/^/ENV /'; echo "NETRC $(cat "$MISE_NETRC_FILE" | tr '\\n' ';')"; echo "CWD $(pwd)"; } >> "$log"
case "$1" in
  ls-remote) printf '1.6.0\\n1.7.0\\n1.7.1\\n1.8.0-rc1\\nbad/version\\n' ;;
  install)
    if [ -n "\${FAKE_MISE_FAIL:-}" ]; then echo "mise ERROR no such tool" >&2; exit 1; fi
    tool="\${2%@*}"; version="\${2##*@}"; dir="$MISE_DATA_DIR/installs/$(echo "$tool" | tr ':/' '--')/$version/bin"
    mkdir -p "$dir" && printf '#!/bin/sh\\necho %s\\n' "$version" > "$dir/$(echo "$tool" | tr ':/' '--')-tool" && chmod 755 "$dir"/*
    : > "$dir/not-a-program" ;;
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
const VARIABLES = ['PORTLER_GLOBAL_DIR', 'PORTLER_URL_REPLACEMENTS', 'PORTLER_CONFIG', 'MISE_EXPERIMENTAL', 'FAKE_MISE_BIN_PATH', 'FAKE_MISE_FAIL', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];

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
  server = http.createServer((_request, response) => response.writeHead(200).end('not the mise archive'));
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  globalDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-mise-')));
  process.env.PORTLER_GLOBAL_DIR = globalDir;
  miseDir = installDir('mise', MISE_VERSION, hostTarget());
});

beforeEach(async () => {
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
      await assert.rejects(resolveRuntime(['mise:checked@1.7']), /checksum/i);
      await assert.rejects(fs.access(path.join(miseDir, 'bin', 'mise')));
    } finally {
      delete process.env.PORTLER_URL_REPLACEMENTS;
    }
  });

  it('installs a tool with the checked mise, isolated from the user\'s mise settings, and puts its programs on PATH', async () => {
    await placeFakeMise();
    process.env.MISE_EXPERIMENTAL = '1';
    process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ 'https://github.com/': 'https://mirror.example/gh/' });
    await fs.writeFile(
      path.join(globalDir, 'config.yml'),
      ['logins:', '  mirror.example:', '    username: me', '    password: secret', '  tokens.example:', '    token: abc', 'proxy:', '  https: http://proxy.example:3128', ''].join('\n'),
    );
    const runtime = await resolveRuntime(['mise:aqua:owner/hello@1.7']);
    const dir = installDir('mise:aqua:owner/hello', '1.7.1', hostTarget());
    assert.deepEqual(runtime.paths, [`${dir}/bin`]);
    assert.ok(dir.includes(`${path.sep}mise${path.sep}aqua${path.sep}owner${path.sep}hello${path.sep}`), dir);
    // Programs only, linked from mise's bin folder inside the install.
    assert.deepEqual(await fs.readdir(path.join(dir, 'bin')), ['aqua-owner-hello-tool']);
    assert.ok((await fs.realpath(path.join(dir, 'bin', 'aqua-owner-hello-tool'))).startsWith(path.join(dir, 'mise')));
    const log = await calls();
    assert.match(log, /ARGS ls-remote aqua:owner\/hello/);
    assert.match(log, /ARGS install aqua:owner\/hello@1\.7\.1/);
    assert.match(log, /ENV MISE_NO_CONFIG=1/);
    assert.match(log, /ENV MISE_DISABLE_BACKENDS=asdf,vfox/);
    assert.doesNotMatch(log, /MISE_EXPERIMENTAL/);
    assert.match(log, new RegExp(`ENV MISE_DATA_DIR=${dir}/mise`));
    assert.match(log, /ENV MISE_URL_REPLACEMENTS=\{"https:\/\/github\.com\/":"https:\/\/mirror\.example\/gh\/"\}/);
    assert.match(log, /ENV https_proxy=http:\/\/proxy\.example:3128/);
    // A password login for the mirror; a token has no netrc form.
    assert.match(log, /NETRC machine mirror\.example login me password secret;/);
    assert.doesNotMatch(log, /tokens\.example/);
    // The run's folder, with the netrc in it, is gone after.
    assert.deepEqual(await fs.readdir(path.join(globalDir, 'runtimes', '.mise', 'runs')), []);
  });

  it('removes a failed install and says what mise said', async () => {
    await placeFakeMise();
    process.env.FAKE_MISE_FAIL = '1';
    try {
      await assert.rejects(resolveRuntime(['mise:failing@1.7.0']), /no such tool/);
    } finally {
      delete process.env.FAKE_MISE_FAIL;
    }
    await assert.rejects(fs.access(installDir('mise:failing', '1.7.0', hostTarget())));
  });

  it('refuses a bin folder outside the install', async () => {
    await placeFakeMise();
    process.env.FAKE_MISE_BIN_PATH = '/usr/bin';
    try {
      await assert.rejects(resolveRuntime(['mise:outside@1.7']), /outside the install/);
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
    await assert.rejects(resolveImageRuntimes(['mise:jq@1.7']), /generated image cannot install mise: entries/);
  });
});
