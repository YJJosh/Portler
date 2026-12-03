import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { applyDockerMode, applyImageOverrides, normalizeDockerModeConfig, normalizeTopLevelDockerConfig } from '../src/config/docker.ts';
import { defaultDockerContainer, defaultDockerImage } from '../src/config/naming.ts';
import { dockerShellCommand } from '../src/process/docker.ts';
import type { Assignments, DockerConfig, PortlerConfig, ServiceConfig } from '../src/types/index.ts';

const PROJECT_DIR = '/project';

describe('normalizeTopLevelDockerConfig', () => {
  it('returns undefined for plain local services', () => {
    assert.equal(normalizeTopLevelDockerConfig({ command: 'npm run dev' }, 'api', PROJECT_DIR), undefined);
  });

  it('treats an image as a Docker service with default container name', () => {
    const docker = normalizeTopLevelDockerConfig({ image: 'redis:7-alpine' }, 'redis', PROJECT_DIR);
    assert.ok(docker);
    assert.equal(docker.image, 'redis:7-alpine');
    assert.equal(docker.containerName, defaultDockerContainer(PROJECT_DIR, 'redis'));
    assert.deepEqual(docker.volumes, []);
    assert.deepEqual(docker.env, {});
    assert.equal(docker.build, undefined);
  });

  it('treats volumes or type: docker as Docker services', () => {
    assert.ok(normalizeTopLevelDockerConfig({ volumes: ['./data:/data'] }, 'api', PROJECT_DIR));
    assert.ok(normalizeTopLevelDockerConfig({ type: 'docker' }, 'api', PROJECT_DIR));
  });

  it('rejects unknown type values combined with Docker keys', () => {
    assert.throws(
      () => normalizeTopLevelDockerConfig({ image: 'redis:7', type: 'vm' }, 'api', PROJECT_DIR),
      /type only supports "docker"/,
    );
    assert.equal(normalizeTopLevelDockerConfig({ type: 'vm' }, 'api', PROJECT_DIR), undefined);
  });

  it('normalizes build objects with a default image name', () => {
    const docker = normalizeTopLevelDockerConfig(
      { build: { context: '.', dockerfile: 'apps/api/Dockerfile' } },
      'api',
      PROJECT_DIR,
    );
    assert.ok(docker);
    assert.equal(docker.image, defaultDockerImage(PROJECT_DIR, 'api'));
    assert.deepEqual(docker.build, { context: '.', dockerfile: 'apps/api/Dockerfile', target: undefined, args: {} });
  });

  it('supports a top-level dockerfile shorthand', () => {
    const docker = normalizeTopLevelDockerConfig({ dockerfile: 'Dockerfile.dev' }, 'api', PROJECT_DIR);
    assert.ok(docker?.build);
    assert.equal(docker.build.context, '.');
    assert.equal(docker.build.dockerfile, 'Dockerfile.dev');
  });

  it('supports a string build context', () => {
    const docker = normalizeTopLevelDockerConfig({ build: './backend' }, 'api', PROJECT_DIR);
    assert.equal(docker?.build?.context, './backend');
  });

  it('accepts compose-style environment and custom container_name', () => {
    const docker = normalizeTopLevelDockerConfig(
      { image: 'postgres:16', environment: { POSTGRES_USER: 'app' }, container_name: 'my-db' },
      'db',
      PROJECT_DIR,
    );
    assert.deepEqual(docker?.env, { POSTGRES_USER: 'app' });
    assert.equal(docker?.containerName, 'my-db');
  });
});

describe('normalizeDockerModeConfig', () => {
  it('returns undefined when the docker key is absent', () => {
    assert.equal(normalizeDockerModeConfig({}, 'api', PROJECT_DIR, undefined), undefined);
  });

  it('docker: true reuses the top-level config or falls back to defaults', () => {
    const topLevel = normalizeTopLevelDockerConfig({ image: 'redis:7' }, 'api', PROJECT_DIR);
    assert.equal(normalizeDockerModeConfig({ docker: true }, 'api', PROJECT_DIR, topLevel), topLevel);

    const fallback = normalizeDockerModeConfig({ docker: true }, 'api', PROJECT_DIR, undefined);
    assert.equal(fallback?.image, defaultDockerImage(PROJECT_DIR, 'api'));
    assert.equal(fallback?.containerName, defaultDockerContainer(PROJECT_DIR, 'api'));
  });

  it('docker: <string> is an image shorthand', () => {
    const docker = normalizeDockerModeConfig({ docker: 'node:22-alpine' }, 'api', PROJECT_DIR, undefined);
    assert.equal(docker?.image, 'node:22-alpine');
  });

  it('rejects invalid docker values', () => {
    assert.throws(() => normalizeDockerModeConfig({ docker: 42 }, 'api', PROJECT_DIR, undefined), /docker must be true, a string image, or an object/);
  });
});

function makeService(overrides: Partial<ServiceConfig>): ServiceConfig {
  return {
    name: 'api',
    cwd: '.',
    portEnv: [],
    env: {},
    host: '127.0.0.1',
    urlHost: 'localhost',
    protocol: 'http',
    preferDeclaredPort: false,
    dependsOn: [],
    ...overrides,
  };
}

function makeConfig(services: Record<string, ServiceConfig>): PortlerConfig {
  return {
    filePath: `${PROJECT_DIR}/portler.yml`,
    projectDir: PROJECT_DIR,
    useEnv: [],
    env: {},
    host: '127.0.0.1',
    urlHost: 'localhost',
    protocol: 'http',
    portRange: { start: 51000, end: 59999 },
    preferDeclaredPort: false,
    dockerNetwork: 'portler-net',
    volumeRoot: PROJECT_DIR,
    volumes: [],
    k8sNamespace: 'portler-project',
    services,
  };
}

describe('applyDockerMode', () => {
  it('promotes the docker-mode override and merges its env into the service env', () => {
    const override: DockerConfig = {
      image: 'api-image',
      containerName: 'api-container',
      volumes: [],
      env: { DATABASE_URL: 'postgres://app@postgres:5432/app' },
    };
    const service = makeService({ env: { DATABASE_URL: 'local', KEEP: '1' }, dockerModeOverride: override });
    const config = applyDockerMode(makeConfig({ api: service }));

    assert.equal(config.services.api?.docker, override);
    assert.deepEqual(config.services.api?.env, { DATABASE_URL: 'postgres://app@postgres:5432/app', KEEP: '1' });
  });

  it('strips docker config from services without any Docker configuration', () => {
    const service = makeService({});
    const config = applyDockerMode(makeConfig({ api: service }));
    assert.equal(config.services.api?.docker, undefined);
  });

  it('falls back to the always-Docker config when no override exists', () => {
    const docker: DockerConfig = { image: 'redis:7', containerName: 'c', volumes: [], env: {} };
    const service = makeService({ docker });
    const config = applyDockerMode(makeConfig({ api: service }));
    assert.equal(config.services.api?.docker, docker);
  });
});

describe('dockerShellCommand', () => {
  const assignments: Assignments = {
    api: {
      name: 'api',
      port: 52001,
      host: '127.0.0.1',
      urlHost: 'localhost',
      protocol: 'http',
      url: 'http://localhost:52001',
    },
  };
  const assignment = assignments.api;

  it('generates network setup, cleanup trap, and docker run with port mapping', () => {
    const service = makeService({
      port: 5432,
      docker: { image: 'postgres:16', containerName: 'db-container', volumes: [], env: {} },
    });
    const command = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), assignment, assignments);
    const parts = command.split(' && ');

    assert.ok(parts[0]?.startsWith('( if ! net_owner=$(docker network inspect'), `expected network ownership check, got: ${parts[0]}`);
    assert.ok(parts[1]?.startsWith('( if info=$(docker inspect'), `expected ownership preflight, got: ${parts[1]}`);
    assert.ok(parts[2]?.startsWith('trap '), `expected trap, got: ${parts[2]}`);
    assert.equal(
      parts[3],
      'docker run --rm --name db-container ' +
        `--label portler.project=${PROJECT_DIR} --label portler.service=api ` +
        '--network portler-net --network-alias api ' +
        // Docker Engine on Linux needs the host-gateway mapping; Docker Desktop adds it itself.
        (process.platform === 'linux' ? '--add-host host.docker.internal:host-gateway ' : '') +
        '-p 127.0.0.1:52001:5432 postgres:16',
    );
  });

  it('refuses to use a network it does not own, before AND after a create race', () => {
    // An existing portler-net may be someone else's, and a later `down` would remove it.
    const service = makeService({
      port: 5432,
      docker: { image: 'postgres:16', containerName: 'db-container', volumes: [], env: {} },
    });
    const network = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), assignment, assignments).split(' && ')[0]!;

    assert.ok(network.includes('docker network inspect --format'), network);
    assert.ok(network.includes('portler.project'), network);
    assert.ok(network.includes(`docker network create --label portler.project=${PROJECT_DIR} portler-net`), network);
    // Re-read after the create, which may have lost a race.
    assert.ok(/net_owner=\$\(docker network inspect[^)]*\) \|\| exit 1/.test(network), network);
    assert.ok(network.includes(`[ "$net_owner" != ${PROJECT_DIR} ]`), network);
    assert.ok(network.includes('refusing to use it'), network);
    assert.ok(network.includes('exit 1'), network);
  });

  it('labels the container and network so removal can verify ownership', () => {
    const service = makeService({
      port: 5432,
      docker: { image: 'postgres:16', containerName: 'db-container', volumes: [], env: {} },
    });
    const command = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), assignment, assignments);

    assert.ok(command.includes(`--label portler.project=${PROJECT_DIR}`), command);
    assert.ok(command.includes('--label portler.service=api'), command);
  });

  it('refuses to force-remove a colliding container it does not own', () => {
    const service = makeService({
      port: 5432,
      docker: { image: 'postgres:16', containerName: 'db-container', volumes: [], env: {} },
    });
    const command = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), assignment, assignments);
    const preflight = command.split(' && ')[1]!;

    // A bare `docker rm -f db-container` would destroy an unrelated container holding the name.
    assert.ok(!/^docker rm -f/.test(preflight), preflight);
    assert.ok(preflight.includes('portler.project'), preflight);
    assert.ok(preflight.includes('refusing to remove it'), preflight);
    assert.ok(preflight.includes('exit 1'), preflight);
  });

  it('removes the stale container BY ID, not by its (mutable) name', () => {
    // By name, a container created under that name after the label check would be destroyed.
    const service = makeService({
      port: 5432,
      docker: { image: 'postgres:16', containerName: 'db-container', volumes: [], env: {} },
    });
    const parts = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), assignment, assignments).split(' && ');
    const preflight = parts[1]!;
    const trap = parts[2]!;

    assert.ok(preflight.includes('{{.Id}}'), preflight);
    assert.ok(preflight.includes('docker rm -f -v "$cid"'), preflight);
    assert.ok(!preflight.includes('docker rm -f db-container'), 'must not remove by name');
    assert.ok(preflight.indexOf('docker stop -t 10 "$cid"') < preflight.indexOf('docker rm'), 'a leftover database also stops cleanly');
    assert.ok(preflight.indexOf('docker rm') < preflight.indexOf('while'), 'and the name is free before docker run');

    // The exit trap removes our own container the same way.
    assert.ok(trap.includes('{{.Id}}'), trap);
    assert.ok(trap.includes('docker rm -f -v "$cid"'), trap);
    assert.ok(!trap.includes('docker rm -f db-container'), 'the trap must not remove by name either');
    // A clean stop first: `rm -f` alone kills a database before it can flush.
    assert.ok(trap.includes('docker stop -t 10 "$cid"'), trap);
    assert.ok(trap.indexOf('docker stop') < trap.indexOf('docker rm'), trap);
  });

  it('takes the stale container\'s anonymous volumes with it', () => {
    // An image VOLUME (postgres, redis) gives every container an anonymous volume.
    // `--rm` removes it on a clean exit; a plain `docker rm -f` leaves it behind.
    const service = makeService({
      port: 5432,
      docker: { image: 'postgres:16', containerName: 'db-container', volumes: [], env: {} },
    });
    const parts = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), assignment, assignments).split(' && ');

    for (const removal of [parts[1]!, parts[2]!]) {
      assert.match(removal, /docker rm -f -v "\$cid"/);
      assert.doesNotMatch(removal, /docker rm -f "\$cid"/);
    }
  });

  it('forwards only composed env keys and never inherited host PORTLER controls or internal defaults', () => {
    const service = makeService({
      port: 5432,
      docker: { image: 'img', containerName: 'c', volumes: [], env: {} },
    });
    const env = {
      PATH: '/usr/bin',
      ZED: 'z value',
      APP_KEY: 'secret',
      PORTLER_API_URL: 'http://localhost:52001',
      PORTLER_DECLARED_FLAG: 'kept',
      PORTLER_SERVICE_NAME: 'api',
      PORTLER_GLOBAL_DIR: '/host/private/.portler',
      PORTLER_HOME: '/host/private/portler-home',
      PORTLER_ALLOW_K8S_CONTEXT: 'private-context',
      PORTLER_ALLOW_K8S_ENDPOINT: 'https://cluster.example:6443',
      PORTLER_INHERITED_SECRET: 'must-not-leak',
      pnpm_config_verify_deps_before_run: 'false',
    };
    const explicitKeys = new Set([
      'APP_KEY',
      'PORTLER_API_URL',
      'PORTLER_DECLARED_FLAG',
      'PORTLER_SERVICE_NAME',
      'ZED',
      // buildServiceEnv adds this internal default to explicitKeys; the container boundary still filters it.
      'pnpm_config_verify_deps_before_run',
    ]);
    const command = dockerShellCommand(makeConfig({ api: service }), service, env, explicitKeys, assignment, assignments);

    for (const inheritedKey of [
      'PATH',
      'PORTLER_GLOBAL_DIR',
      'PORTLER_HOME',
      'PORTLER_ALLOW_K8S_CONTEXT',
      'PORTLER_ALLOW_K8S_ENDPOINT',
      'PORTLER_INHERITED_SECRET',
      'pnpm_config_verify_deps_before_run',
    ]) {
      assert.ok(!new RegExp(`-e ${inheritedKey}( |$)`).test(command), `${inheritedKey} must not be forwarded`);
    }

    const run = command.split(' && ').at(-1)!;
    assert.ok(run.includes('-e APP_KEY -e PORTLER_API_URL -e PORTLER_DECLARED_FLAG -e PORTLER_SERVICE_NAME -e ZED '), run);
  });

  it('passes env values through the environment, never on the command line', () => {
    const service = makeService({ port: 5432, docker: { image: 'img', containerName: 'c', volumes: [], env: {} } });
    const env = { APP_KEY: 'super-secret-value', DATABASE_URL: 'postgres://u:pw-in-url@db:5432/app' };
    const command = dockerShellCommand(makeConfig({ api: service }), service, env, new Set(Object.keys(env)), assignment, assignments);

    assert.ok(command.includes('-e APP_KEY -e DATABASE_URL '), command);
    assert.ok(!command.includes('super-secret-value') && !command.includes('pw-in-url'), command);
  });

  it('verifies managed-volume ownership after create so a foreign race winner is never mounted', () => {
    const service = makeService({
      docker: { image: 'img', containerName: 'c', volumes: ['@pgdata:/data'], env: {} },
    });
    const command = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), undefined, assignments);
    const volumeCheck = command.split(' && ')[1]!;

    assert.match(volumeCheck, /docker volume inspect --format/);
    assert.match(volumeCheck, /docker volume create --label portler\.project=/);
    assert.match(volumeCheck, /volume_owner=\$\(docker volume inspect/);
    assert.match(volumeCheck, /\[ "\$volume_owner" != \/project \]/);
    assert.match(volumeCheck, /refusing to mount it/);
    assert.match(volumeCheck, /exit 1/);
  });

  describe('a managed volume another checkout is running on', () => {
    // Runs the generated volume step against a fake `docker` whose `ps` lists `users` as "<name> <project label>".
    function runVolumeStep(users: string[]): { code: number; stderr: string } {
      const service = makeService({ docker: { image: 'img', containerName: 'c', volumes: ['@pgdata:/data'], env: {} } });
      const step = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), undefined, assignments).split(' && ')[1]!;
      const bin = mkdtempSync(path.join(os.tmpdir(), 'portler-fake-docker-'));
      const usersFile = path.join(bin, 'users');
      writeFileSync(usersFile, users.map((user) => `${user}\n`).join(''));
      writeFileSync(
        path.join(bin, 'docker'),
        `#!/bin/sh\ncase "$1 $2" in\n  "volume inspect") echo ${PROJECT_DIR} ;;\n  "ps --filter") cat ${usersFile} ;;\nesac\n`,
        { mode: 0o755 },
      );
      try {
        const result = spawnSync('sh', ['-c', step], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
        return { code: result.status ?? -1, stderr: result.stderr };
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    }

    it('mounts it when only this checkout\'s containers use it', () => {
      assert.equal(runVolumeStep([]).code, 0);
      assert.equal(runVolumeStep([`portler-old-db ${PROJECT_DIR}`]).code, 0);
    });

    it('refuses while a container of another checkout or an unlabelled one runs on it', () => {
      const other = runVolumeStep([`portler-feature-db ${PROJECT_DIR}-feature`, `portler-own-db ${PROJECT_DIR}`]);
      assert.equal(other.code, 1);
      assert.match(other.stderr, /in use by a running container of another checkout.*portler-feature-db/s);
      assert.doesNotMatch(other.stderr, /portler-own-db/);

      const unlabelled = runVolumeStep(['hand-made ']);
      assert.equal(unlabelled.code, 1);
      assert.match(unlabelled.stderr, /hand-made/);
    });
  });

  it("passes a service's env values unchanged, even with names the script's checks or the shell use", () => {
    const service = makeService({ docker: { image: 'img', containerName: 'c', volumes: ['@pgdata:/data'], env: {} } });
    const env = { info: 'i', net_owner: 'n', cid: 'c', owner: 'o', volume_owner: 'v', volume_users: 'u', n: '7', PWD: '/svc', BASH_VERSION: 'app', OPTERR: '0', BASH_API_TOKEN: 'secret' };
    const command = dockerShellCommand(makeConfig({ api: service }), service, env, new Set(Object.keys(env)), undefined, assignments);
    const bin = mkdtempSync(path.join(os.tmpdir(), 'portler-fake-docker-'));
    // Owned network, volume and a leftover container (gone after its removal); `run` prints what it would get.
    writeFileSync(
      path.join(bin, 'docker'),
      [
        '#!/bin/sh',
        'case "$1 $2" in',
        `  "network inspect"|"volume inspect") echo ${PROJECT_DIR} ;;`,
        '  "ps --filter") ;;',
        `  "inspect --type") [ -e "${bin}/removed" ] && exit 1; echo "sha256:old ${PROJECT_DIR}" ;;`,
        `  "rm -f") touch "${bin}/removed" ;;`,
        '  run*) printf \'%s|\' "$info" "$net_owner" "$cid" "$owner" "$volume_owner" "$volume_users" "$n"; printf \'%s\\n\' "$*" ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    try {
      const result = spawnSync('sh', ['-c', command], { env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /^i\|n\|c\|o\|v\|u\|7\|/);
      assert.match(result.stdout, / -e PWD=\/svc /, 'a name the shell sets itself goes with its value');
      assert.match(result.stdout, / -e BASH_VERSION=app .* -e OPTERR=0 /, 'also the ones bash as sh sets');
      assert.match(result.stdout, / -e BASH_API_TOKEN /, 'a name that only starts like one stays off the command line');
      assert.match(result.stdout, / -e info /, 'any other goes by name');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('shell-quotes user-controlled names even in diagnostic branches', () => {
    const injection = 'bad$(touch /tmp/portler-should-not-run)';
    const service = makeService({
      docker: { image: 'img', containerName: injection, volumes: [], env: {} },
    });
    const config = { ...makeConfig({ api: service }), dockerNetwork: injection };
    const command = dockerShellCommand(config, service, {}, new Set(), undefined, assignments);

    assert.doesNotMatch(command, /echo "[^"\n]*\$\(/, 'command substitution must never appear inside a double-quoted diagnostic');
    assert.match(command, /printf '%s\\n' '[^']*\$\(touch/);
  });

  it('normalizes relative and @-named volumes', () => {
    const service = makeService({
      docker: {
        image: 'img',
        containerName: 'c',
        volumes: ['./data:/data', '@pgdata:/var/lib/postgresql/data', 'named:/plain'],
        env: {},
      },
    });
    const command = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), undefined, assignments);

    assert.ok(command.includes(`-v ${PROJECT_DIR}/data:/data`), command);
    assert.ok(command.includes(`-v ${defaultDockerImage(PROJECT_DIR, 'pgdata')}:/var/lib/postgresql/data`), command);
    assert.ok(command.includes('-v named:/plain'), command);
  });

  it('rejects @ volumes without a name', () => {
    const service = makeService({
      docker: { image: 'img', containerName: 'c', volumes: ['@:/data'], env: {} },
    });
    assert.throws(
      () => dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), undefined, assignments),
      /@ shorthand requires a name/,
    );
  });

  it('prepends a docker build command and resolves build args', () => {
    const service = makeService({
      docker: {
        image: 'api-img',
        containerName: 'c',
        volumes: [],
        env: {},
        build: { context: '.', dockerfile: 'apps/api/Dockerfile', args: { API_PORT: 'api.port' } },
      },
    });
    const command = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), undefined, assignments);
    const build = command.split(' && ')[0];

    assert.equal(
      build,
      `docker build -t api-img -f ${PROJECT_DIR}/apps/api/Dockerfile --build-arg API_PORT=52001 ${PROJECT_DIR}`,
    );
  });

  it('runs a custom container command via sh -lc, under Docker\'s init so a stop does not wait its timeout', () => {
    const service = makeService({
      docker: { image: 'img', containerName: 'c', volumes: [], env: {}, command: 'npm run start' },
    });
    const command = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), undefined, assignments);
    assert.ok(command.endsWith("--init img sh -lc 'npm run start'"), command);
  });

  it('omits the port mapping when the service declares no port', () => {
    const service = makeService({
      docker: { image: 'img', containerName: 'c', volumes: [], env: {} },
    });
    const command = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), assignment, assignments);
    assert.ok(!command.includes('-p '), command);
  });

  it('throws for non-Docker services', () => {
    const service = makeService({});
    assert.throws(
      () => dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), assignment, assignments),
      /is not a Docker service/,
    );
  });
});

describe('applyImageOverrides', () => {
  const built = makeService({
    docker: {
      image: 'portler-x-api',
      containerName: 'c',
      volumes: ['@data:/data'],
      env: { A: '1' },
      command: 'npm start',
      build: { context: '.', dockerfile: 'Dockerfile', args: {} },
    },
  });

  it('replaces the image, drops the build, and keeps everything else', () => {
    const config = applyImageOverrides(makeConfig({ api: built }), { api: 'ghcr.io/org/api@sha256:abc' });
    const docker = config.services.api!.docker!;
    assert.equal(docker.image, 'ghcr.io/org/api@sha256:abc');
    assert.equal(docker.build, undefined);
    assert.equal(docker.command, 'npm start');
    assert.deepEqual(docker.volumes, ['@data:/data']);
    assert.deepEqual(docker.env, { A: '1' });
    assert.equal(docker.containerName, 'c');
    assert.equal(built.docker!.image, 'portler-x-api');
    assert.ok(built.docker!.build);
  });

  it('also pins plain image services and is a no-op without overrides', () => {
    const redis = makeService({ name: 'redis', docker: { image: 'redis:7', containerName: 'r', volumes: [], env: {} } });
    const config = makeConfig({ redis });
    assert.equal(applyImageOverrides(config, {}), config);
    assert.equal(applyImageOverrides(config, { redis: 'redis@sha256:def' }).services.redis!.docker!.image, 'redis@sha256:def');
  });

  it('rejects unknown services and services that do not run in Docker in this mode', () => {
    const local = makeService({
      command: 'npm run dev',
      dockerModeOverride: { image: 'x', containerName: 'c', volumes: [], env: {} },
    });
    const config = makeConfig({ api: local });
    assert.throws(
      () => applyImageOverrides(config, { apo: 'img' }),
      (error: Error) => error.message.includes('--image: unknown service "apo"') && error.message.includes('"api"'),
    );
    // Plain `up` leaves the docker: block inactive; `up docker` activates it.
    assert.throws(() => applyImageOverrides(config, { api: 'img' }), /does not run in Docker in this mode/);
    assert.equal(applyImageOverrides(applyDockerMode(config), { api: 'img' }).services.api!.docker!.image, 'img');
  });

  it('leaves no docker build in the generated shell command', () => {
    const service = applyImageOverrides(makeConfig({ api: built }), { api: 'ghcr.io/org/api@sha256:abc' }).services.api!;
    const command = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), undefined, {});
    assert.ok(!command.includes('docker build'), command);
    assert.ok(command.endsWith("--init ghcr.io/org/api@sha256:abc sh -lc 'npm start'"), command);
  });
});
