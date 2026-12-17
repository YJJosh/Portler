/** Registry mirrors for the images Docker pulls, and apt mirrors for the image Portler builds from `runtime:`. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../src/config/index.ts';
import { configForRunMode } from '../src/config/docker.ts';
import { fullImageName, mirroredImage, pullThroughMirror } from '../src/net/images.ts';
import { normalizeImageRules, resetNetworkSettings } from '../src/net/settings.ts';
import { aptMirrors, imageNetwork, renderDockerBuild, type ImageRuntime } from '../src/runtime/dockerfile.ts';
import { buildSecrets } from '../src/k8s/build.ts';

// The Dockerfile with each install step's script in the step itself, where the checks below read it; the build gets
// it as a secret (see "keeps the install script out of the step").
const inline = (build: { dockerfile: string; scripts: readonly { id: string; content: string }[] }): string =>
  build.dockerfile
    .split('\n')
    .map((line) => {
      const script = build.scripts.find((each) => line.includes(`id=${each.id},`));
      return script ? line.replace(`--mount=type=secret,id=${script.id},required=true `, '').replace(/\[[^\]]*\]$/, JSON.stringify(['sh', '-c', script.content.trimEnd()])) : line;
    })
    .join('\n');

const dirs: string[] = [];
// This machine's own mirror settings stay out of the tests, and come back after them.
const OWN_SETTINGS = ['PORTLER_CONFIG', 'PORTLER_IMAGE_REPLACEMENTS', 'PORTLER_URL_REPLACEMENTS', 'PORTLER_NODE_MIRROR', 'PORTLER_GO_MIRROR'];
const previous = Object.fromEntries(OWN_SETTINGS.map((name) => [name, process.env[name]]));
beforeEach(async () => {
  for (const name of OWN_SETTINGS) delete process.env[name];
  await userConfig([]);
  resetNetworkSettings();
});
afterEach(() => {
  resetNetworkSettings();
  for (const name of OWN_SETTINGS) {
    if (previous[name] === undefined) delete process.env[name];
    else process.env[name] = previous[name];
  }
});
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-image-mirrors-'));
  dirs.push(dir);
  return dir;
}

async function userConfig(lines: string[]): Promise<void> {
  const file = path.join(await tempDir(), 'config.yml');
  await fs.writeFile(file, `${lines.join('\n')}\n`);
  process.env.PORTLER_CONFIG = file;
}

const NODE: ImageRuntime = {
  tool: 'node',
  version: '24.2.0',
  downloads: { amd64: [{ url: 'https://example.test/node.tar.gz', checksum: { algorithm: 'sha256', hex: 'a'.repeat(64) }, format: 'tar.gz', root: 'node' }] },
  bins: ['bin/node'],
  links: {},
  setup: [],
  aptPackages: [],
  env: { paths: [], env: {}, defaults: {} },
};

async function dockerfile(yaml: string[]): Promise<string[]> {
  const dir = await tempDir();
  await fs.writeFile(path.join(dir, 'portler.yml'), `${['services:', '  api:', '    runtime: node@24', '    command: node app.js', ...yaml].join('\n')}\n`);
  const config = configForRunMode(await loadConfig(dir), 'docker');
  const runtimes = new Map([['node@24', NODE]]);
  return inline(renderDockerBuild(config, config.services.api!, runtimes, imageNetwork(runtimes.values()))).split('\n');
}

describe('image mirrors', () => {
  it('names an image as Docker pulls it, and swaps the first matching prefix', () => {
    assert.equal(fullImageName('postgres:18'), 'docker.io/library/postgres:18');
    assert.equal(fullImageName('bitnami/redis'), 'docker.io/bitnami/redis');
    assert.equal(fullImageName('ghcr.io/acme/api:1'), 'ghcr.io/acme/api:1');
    assert.equal(fullImageName('localhost:5000/api'), 'localhost:5000/api');
    // Docker Hub however it is spelled, with `library/` for an official image.
    assert.equal(fullImageName('docker.io/postgres:18'), 'docker.io/library/postgres:18');
    assert.equal(fullImageName('index.docker.io/library/postgres'), 'docker.io/library/postgres');
    assert.equal(fullImageName('registry-1.docker.io/bitnami/redis'), 'docker.io/bitnami/redis');
    const rules = [
      { from: 'docker.io/library/', to: 'art.example.com/hub-official/' },
      { from: 'docker.io/', to: 'art.example.com/hub/' },
      { from: 'ghcr.io/acme/', to: 'art.example.com/ghcr-acme/' },
    ];
    assert.equal(mirroredImage('postgres:18', rules), 'art.example.com/hub-official/postgres:18');
    assert.equal(mirroredImage('bitnami/redis@sha256:abc', rules), 'art.example.com/hub/bitnami/redis@sha256:abc');
    assert.equal(mirroredImage('ghcr.io/acme/api:1', rules), 'art.example.com/ghcr-acme/api:1');
    assert.equal(mirroredImage('ghcr.io/other/api:1', rules), 'ghcr.io/other/api:1');
    assert.equal(mirroredImage('quay.io/x/y', []), 'quay.io/x/y');
    const id = `sha256:${'a'.repeat(64)}`;
    assert.equal(mirroredImage(id, rules), id, 'a local image ID names no repository');
  });

  it('pulls through the mirror only when Docker lacks the image, and tags it with its own name', async () => {
    const rules = [{ from: 'docker.io/', to: 'art.example.com/hub/' }];
    const calls: string[] = [];
    const runner = (present: boolean) => async (command: string, args: string[]) => {
      calls.push([command, ...args].join(' '));
      return { code: args[0] === 'image' && !present ? 1 : 0, stdout: '', stderr: '' };
    };
    assert.equal(await pullThroughMirror('ghcr.io/x/y:1', runner(false), rules), false);
    assert.deepEqual(calls, [], 'no rule: nothing to do');
    assert.equal(await pullThroughMirror('myapp:ci', runner(true), rules), true);
    assert.deepEqual(calls, ['docker image inspect myapp:ci'], 'a local image is left as it is');
    calls.length = 0;
    assert.equal(await pullThroughMirror('postgres:18', runner(false), rules), true);
    assert.deepEqual(calls, ['docker image inspect postgres:18', 'docker pull art.example.com/hub/library/postgres:18', 'docker tag art.example.com/hub/library/postgres:18 postgres:18']);
    calls.length = 0;
    assert.equal(await pullThroughMirror('postgres@sha256:abc', runner(false), rules), false, 'Docker cannot tag a digest: the cluster pulls it as written');
    assert.deepEqual(calls, []);
    await assert.rejects(pullThroughMirror('postgres:18', async (_c, args) => ({ code: args[0] === 'pull' || args[0] === 'image' ? 1 : 0, stdout: '', stderr: 'denied' }), rules), /docker pull art\.example\.com\/hub\/library\/postgres:18 failed: denied/);
    calls.length = 0;
    const engine = process.env.PORTLER_CONTAINER_ENGINE;
    process.env.PORTLER_CONTAINER_ENGINE = 'podman';
    try {
      assert.equal(await pullThroughMirror('postgres:18', runner(false), rules), true);
      assert.deepEqual(calls, ['podman image inspect docker.io/library/postgres:18', 'podman pull art.example.com/hub/library/postgres:18', 'podman tag art.example.com/hub/library/postgres:18 docker.io/library/postgres:18'], 'Podman would tag a bare name as localhost/…');
    } finally {
      if (engine === undefined) delete process.env.PORTLER_CONTAINER_ENGINE;
      else process.env.PORTLER_CONTAINER_ENGINE = engine;
    }
  });

  it('refuses a rule that is not a registry prefix, or a mirror with a scheme or login', () => {
    assert.deepEqual(normalizeImageRules({ 'docker.io/': 'art.example.com:8443/docker-remote/' }, 'mirrors.images'), [{ from: 'docker.io/', to: 'art.example.com:8443/docker-remote/' }]);
    assert.throws(() => normalizeImageRules({ 'docker.io': 'art.example.com/' }, 'mirrors.images'), /"docker\.io" is not a registry with an optional path, ending in "\/"/);
    assert.throws(() => normalizeImageRules({ 'docker.io/': 'https://art.example.com/' }, 'mirrors.images'), /without a scheme or login/);
    assert.throws(() => normalizeImageRules({ 'docker.io/': 'user:pw@art.example.com/' }, 'mirrors.images'), /without a scheme or login/);
    assert.throws(() => normalizeImageRules(['docker.io/'], 'mirrors.images'), /must map registries to mirrors/);
    // Docker would read `registry/library/postgres` as a Docker Hub path.
    assert.throws(() => normalizeImageRules({ 'docker.io/': 'registry/' }, 'mirrors.images'), /"registry", which Docker would read as a path on Docker Hub/);
    assert.throws(() => normalizeImageRules({ 'bitnami/': 'art.example.com/bitnami/' }, 'mirrors.images'), /"bitnami\/" is not a registry/);
    assert.throws(() => normalizeImageRules({ 'index.docker.io/library/': 'art.example.com/hub/' }, 'mirrors.images'), /write "index\.docker\.io\/library\/" as "docker\.io\/library\/"/);
    assert.deepEqual(normalizeImageRules({ 'docker.io/': 'localhost/hub/', 'ghcr.io/': 'registry:5000/' }, 'mirrors.images').map((rule) => rule.to), ['localhost/hub/', 'registry:5000/']);
  });

  it('builds the generated image FROM the mirror, with rules from the environment, then the user config', async () => {
    await userConfig(['mirrors:', '  images:', '    "docker.io/": "art.example.com/hub/"', '    "ghcr.io/": "art.example.com/ghcr/"']);
    const lines = await dockerfile([]);
    assert.equal(lines[2], 'FROM art.example.com/hub/library/debian:13-slim');
    process.env.PORTLER_IMAGE_REPLACEMENTS = '{"docker.io/library/": "env.example.com/official/"}';
    assert.equal(mirroredImage('postgres:18'), 'env.example.com/official/postgres:18');
    assert.equal(mirroredImage('ghcr.io/acme/api:1'), 'art.example.com/ghcr/acme/api:1');
    process.env.PORTLER_IMAGE_REPLACEMENTS = '{"docker.io": "x/"}';
    assert.throws(() => mirroredImage('postgres:18'), /PORTLER_IMAGE_REPLACEMENTS: "docker\.io" is not a registry/);
    delete process.env.PORTLER_IMAGE_REPLACEMENTS;
    assert.equal(lines[3], 'RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git && rm -rf /var/lib/apt/lists/*', 'no apt rule: apt as before');
  });
});

describe('apt mirrors in the generated image', () => {
  it('points Debian\'s sources at the mirror, trusts this machine\'s CAs for https, and reads a login from a secret auth.conf', async () => {
    await userConfig([
      'mirrors:',
      '  urls:',
      '    "http://deb.debian.org/debian/": "https://art.example.com/artifactory/debian/"',
      '    "http://deb.debian.org/debian-security/": "https://art.example.com/artifactory/debian-security/"',
      'logins:',
      '  art.example.com:',
      '    username: ci',
      '    password: s3cret',
    ]);
    const lines = await dockerfile([]);
    const apt = lines[3]!;
    assert.ok(apt.startsWith('RUN --mount=type=secret,id=portler-apt-ca,mode=0444,required=true --mount=type=secret,id=portler-apt-login,target=/etc/apt/auth.conf.d/portler.conf,required=true ["sh","-c",'), apt);
    const script = (JSON.parse(apt.slice(apt.indexOf('[')) as string) as string[])[2]!;
    assert.equal(
      script,
      "cp /etc/apt/sources.list.d/debian.sources /tmp/debian.sources && sed -i -e 's|^URIs: http://deb.debian.org/debian-security$|URIs: https://art.example.com/artifactory/debian-security|' -e 's|^URIs: http://deb.debian.org/debian$|URIs: https://art.example.com/artifactory/debian|' /etc/apt/sources.list.d/debian.sources" +
        ' && apt-get -o Acquire::https::CaInfo=/run/secrets/portler-apt-ca update && apt-get -o Acquire::https::CaInfo=/run/secrets/portler-apt-ca install -y --no-install-recommends ca-certificates curl git && rm -rf /var/lib/apt/lists/*' +
        ' && mv /tmp/debian.sources /etc/apt/sources.list.d/debian.sources',
    );
    assert.ok(!lines.join('\n').includes('s3cret'), 'the password is not in the Dockerfile');
    assert.deepEqual(aptMirrors().aptLoginHosts, ['art.example.com']);

    // What `docker build` gets: the login as an auth.conf line in a variable, and this machine's CAs as a file.
    const secrets = await buildSecrets(imageNetwork([NODE]));
    try {
      assert.equal(secrets.env.PORTLER_BUILD_APT_LOGIN, 'machine art.example.com login ci password s3cret\n');
      assert.ok(secrets.args.join(' ').includes('--secret id=portler-apt-login,env=PORTLER_BUILD_APT_LOGIN'), secrets.args.join(' '));
      const ca = secrets.args[secrets.args.findIndex((arg) => arg.startsWith('id=portler-apt-ca,src='))]!.slice('id=portler-apt-ca,src='.length);
      assert.match(await fs.readFile(ca, 'utf8'), /-----BEGIN CERTIFICATE-----/);
      assert.ok(!secrets.args.join(' ').includes('s3cret'), 'the password is in no argument');
    } finally {
      await secrets.cleanup();
    }
  });

  it('takes a plain http mirror without a CA, and escapes what sed would read', async () => {
    await userConfig(['mirrors:', '  urls:', '    "http://deb.debian.org/debian/": "http://apt.example.com/a|b&c/"']);
    const lines = await dockerfile([]);
    assert.equal(
      lines[3],
      `RUN ${JSON.stringify(['sh', '-c', "cp /etc/apt/sources.list.d/debian.sources /tmp/debian.sources && sed -i -e 's|^URIs: http://deb.debian.org/debian$|URIs: http://apt.example.com/a\\|b\\&c|' /etc/apt/sources.list.d/debian.sources && apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git && rm -rf /var/lib/apt/lists/* && mv /tmp/debian.sources /etc/apt/sources.list.d/debian.sources"])}`,
    );
    resetNetworkSettings();
    await userConfig(['mirrors:', '  urls:', '    "http://deb.debian.org/debian/": "HTTPS://Apt.Example.com/debian/"']);
    assert.deepEqual(aptMirrors().apt, [{ from: 'http://deb.debian.org/debian', to: 'https://apt.example.com/debian' }], 'as parsed: lowercase scheme and host');
  });

  it('warns that a mirror on this machine is out of reach of the build', async () => {
    await userConfig(['mirrors:', '  urls:', '    "http://deb.debian.org/debian/": "http://127.0.0.1:8081/debian/"']);
    const written: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((chunk: string) => written.push(String(chunk)) > 0) as typeof process.stderr.write;
    try {
      assert.deepEqual(aptMirrors().apt, [{ from: 'http://deb.debian.org/debian', to: 'http://127.0.0.1:8081/debian' }]);
    } finally {
      process.stderr.write = write;
    }
    assert.match(written.join(''), /warning: the mirror 127\.0\.0\.1:8081 is on this machine, which an image build cannot reach/);
  });

  it('refuses a login apt would send unencrypted, a token, or one with a space', async () => {
    const withLogin = async (url: string, login: string[]) => {
      resetNetworkSettings();
      await userConfig(['mirrors:', '  urls:', `    "http://deb.debian.org/debian/": "${url}"`, 'logins:', '  apt.example.com:', ...login]);
      return () => aptMirrors();
    };
    assert.throws(await withLogin('http://apt.example.com/debian/', ['    username: u', '    password: p']), /would send unencrypted; use https/);
    assert.throws(await withLogin('https://apt.example.com/debian/', ['    token: t']), /is a token; apt needs a username and password/);
    assert.throws(await withLogin('https://apt.example.com/debian/', ['    username: u', '    password: "p q"']), /has a space/);
    assert.throws(await withLogin('https://apt.example.com/debian/', ['    username: u', '    password: ""']), /empty username or password|non-empty/);
    assert.throws(await withLogin('https://apt.example.com/debian/', ['    username: "u:1"', '    password: p']), /has a ":" in its username/);
    // A rule without a scheme can still build a login into the URL, which would end up in the Dockerfile.
    resetNetworkSettings();
    await userConfig([]);
    process.env.PORTLER_URL_REPLACEMENTS = JSON.stringify({ 'deb.debian.org': 'ci:s3cret@apt.example.com' });
    assert.throws(() => aptMirrors(), (error: Error) => /carries a login/.test(error.message) && !error.message.includes('s3cret'));
  });
});
