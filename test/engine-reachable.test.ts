import './own-global-dir.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../src/config/loader.ts';
import { configForRunMode } from '../src/config/index.ts';
import { volumeOwnerNotices } from '../src/process/docker.ts';
import { readPids, writePids } from '../src/process/pids.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let dir: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-engine-reachable-')));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

// A `docker` whose every command fails as the real CLI does when it cannot reach the daemon.
async function unreachableDocker(message: string): Promise<NodeJS.ProcessEnv> {
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'docker'), `#!/bin/sh\necho ${JSON.stringify(message)} >&2\nexit 1\n`, { mode: 0o755 });
  return { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, PORTLER_GLOBAL_DIR: path.join(dir, 'global') };
}

function up(projectDir: string, env: NodeJS.ProcessEnv): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'up', '-d'], { cwd: projectDir, env, encoding: 'utf8', timeout: 30_000 });
  return { status: result.status, output: result.stdout + result.stderr };
}

describe('up when Docker cannot be reached', () => {
  const refused = 'failed to connect to the docker API at unix:///tmp/none.sock; check if the path is correct and if the daemon is running: dial unix /tmp/none.sock: connect: no such file or directory';

  for (const [kind, yaml] of [
    ['an image service', 'services:\n  web:\n    image: alpine:3\n    command: sleep 30\n    healthcheck: none\n'],
    ['a preset database', 'services:\n  db:\n    use: postgres@18\n'],
  ] as const) {
    it(`says so once for ${kind}, starts nothing and reserves no port`, async () => {
      const env = await unreachableDocker(refused);
      const projectDir = path.join(dir, 'app');
      await fs.mkdir(projectDir);
      await fs.writeFile(path.join(projectDir, 'portler.yml'), yaml);
      const { status, output } = up(projectDir, env);
      assert.equal(status, 1, output);
      assert.match(output, /error: Docker is not reachable: failed to connect to the docker API at unix:\/\/\/tmp\/none\.sock;.*\. Start Docker, or check DOCKER_HOST and "docker context"/);
      assert.doesNotMatch(output, /warning|volume|already running/, output);
      assert.equal(await readPids(projectDir), null, 'nothing was recorded');
      const registry = await fs.readFile(path.join(dir, 'global', 'ports.json'), 'utf8').then((text) => JSON.parse(text).ports, () => ({}));
      assert.deepEqual(registry, {});
    });
  }

  it('says so instead of "already running" for a service an earlier run recorded', async () => {
    const env = await unreachableDocker(refused);
    const projectDir = path.join(dir, 'app');
    await fs.mkdir(projectDir);
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  web:\n    image: alpine:3\n    command: sleep 30\n    healthcheck: none\n');
    const startedAt = new Date().toISOString();
    await writePids(projectDir, { version: 1, project: projectDir, startedAt, services: { web: { pid: 4_194_303, command: 'web', cwd: projectDir, startedAt, dockerContainer: 'portler-app-web', runMode: 'local' } } });
    const { status, output } = up(projectDir, env);
    assert.equal(status, 1, output);
    assert.match(output, /error: Docker is not reachable/);
    assert.doesNotMatch(output, /already running/);
  });

  it('refuses a restart of a Docker service before it stops anything', async () => {
    const env = await unreachableDocker(refused);
    const projectDir = path.join(dir, 'app');
    await fs.mkdir(projectDir);
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  web:\n    image: alpine:3\n    command: sleep 30\n    healthcheck: none\n');
    const startedAt = new Date().toISOString();
    const pids = { version: 1 as const, project: projectDir, startedAt, services: { web: { pid: 4_194_303, command: 'web', cwd: projectDir, startedAt, dockerContainer: 'portler-app-web', runMode: 'docker' as const } } };
    await writePids(projectDir, pids);
    const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'restart', 'docker', 'web'], { cwd: projectDir, env, encoding: 'utf8', timeout: 30_000 });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 1, output);
    assert.match(output, /error: Docker is not reachable/);
    assert.doesNotMatch(output, /stopped|warning/, output);
    assert.deepEqual((await readPids(projectDir))?.services, pids.services, 'the entry is kept as it was');
  });

  it('restarts a local service next to a container it cannot inspect', async () => {
    const env = await unreachableDocker(refused);
    const projectDir = path.join(dir, 'app');
    await fs.mkdir(projectDir);
    await fs.writeFile(path.join(projectDir, 'portler.yml'), [
      'services:',
      '  db: { image: alpine:3, command: sleep 30, healthcheck: none }',
      '  api: { command: sleep 30, depends_on: [db], healthcheck: none }',
      '',
    ].join('\n'));
    const startedAt = new Date().toISOString();
    const db = { pid: 4_194_303, command: 'db', cwd: projectDir, startedAt, dockerContainer: 'portler-app-db', runMode: 'local' as const };
    await writePids(projectDir, { version: 1, project: projectDir, startedAt, services: { db } });
    const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'restart', 'api'], { cwd: projectDir, env, encoding: 'utf8', timeout: 30_000 });
    const output = result.stdout + result.stderr;
    const api = (await readPids(projectDir))?.services.api;
    try {
      assert.equal(result.status, 0, output);
      assert.doesNotMatch(output, /not reachable/);
      assert.ok(api, 'api was started');
      assert.deepEqual((await readPids(projectDir))?.services.db, db, 'the container entry is kept');
    } finally {
      if (api) try { process.kill(-api.pid, 'SIGKILL'); } catch {}
    }
  });

  it('names the docker group when the socket refuses this user', async () => {
    const env = await unreachableDocker('permission denied while trying to connect to the docker API at unix:///var/run/docker.sock');
    const projectDir = path.join(dir, 'app');
    await fs.mkdir(projectDir);
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  web:\n    image: alpine:3\n    healthcheck: none\n');
    const { status, output } = up(projectDir, env);
    assert.equal(status, 1, output);
    assert.match(output, /Docker is not reachable: permission denied while trying to connect/);
    if (process.platform === 'linux') assert.match(output, /add your user to the "docker" group/);
    else assert.doesNotMatch(output, /"docker" group/);
  });

  it('says so for a DOCKER_HOST that never answers', async () => {
    const env = await unreachableDocker('Get "http://10.255.255.1:2375/v1.56/version": dial tcp 10.255.255.1:2375: i/o timeout');
    const projectDir = path.join(dir, 'app');
    await fs.mkdir(projectDir);
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  web:\n    image: alpine:3\n    healthcheck: none\n');
    const { status, output } = up(projectDir, env);
    assert.equal(status, 1, output);
    assert.match(output, /Docker is not reachable: Get .*: dial tcp 10\.255\.255\.1:2375: i\/o timeout\. Start Docker/);
  });

  it('says so for a docker context that does not exist', async () => {
    const env = await unreachableDocker('Failed to initialize: unable to resolve docker endpoint: context "gone": context not found: open /home/u/.docker/contexts/meta/x/meta.json: no such file or directory');
    const projectDir = path.join(dir, 'app');
    await fs.mkdir(projectDir);
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  web:\n    image: alpine:3\n    healthcheck: none\n');
    const { status, output } = up(projectDir, env);
    assert.equal(status, 1, output);
    assert.match(output, /Docker is not reachable: Failed to initialize: unable to resolve docker endpoint: context "gone"/);
    assert.equal(await readPids(projectDir), null);
  });
});

describe('the volume owner notices of a service', () => {
  it('are one per writable @ volume of an image built from runtime:, and none for a pinned image', async () => {
    const projectDir = path.join(dir, 'app');
    await fs.mkdir(projectDir);
    await fs.writeFile(path.join(projectDir, 'portler.yml'), [
      'services:',
      '  w: { runtime: node@24, command: node x, volumes: ["@wdata:/data", "@ro:/ro:ro", "plain:/plain"] }',
      '  p: { image: example/p:1, volumes: ["@pdata:/data"] }',
      '',
    ].join('\n'));
    const config = configForRunMode(await loadConfig(projectDir), 'docker');
    const notices = volumeOwnerNotices(config, config.services.w!.docker!);
    assert.equal(notices.length, 1, notices.join('\n'));
    assert.match(notices[0]!, /^\[portler\] volume "portler-[\w-]+-wdata" belongs to root; giving it to user 10001, which the image built from runtime: runs as$/);
    assert.deepEqual(volumeOwnerNotices(config, config.services.p!.docker!), []);
  });
});
