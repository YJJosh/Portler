import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { applyDockerMode, applyImageOverrides, normalizeDockerModeConfig, normalizeTopLevelDockerConfig } from '../src/config/docker.ts';
import { defaultDockerContainer, defaultDockerImage } from '../src/config/naming.ts';
import { dockerHostEnv, dockerShellCommand } from '../src/process/docker.ts';
import { resetNetworkSettings } from '../src/net/settings.ts';
import { containerEngineCommand, engineImage } from '../src/process/engine.ts';
import { inspectArgs } from '../src/process/ownership.ts';
import type { Assignments, DockerConfig, PortlerConfig, ServiceConfig } from '../src/types/index.ts';

// This machine's own image rules stay out of the commands these tests expect (each test file runs in its own process).
delete process.env.PORTLER_IMAGE_REPLACEMENTS;
const emptyUserConfig = path.join(mkdtempSync(path.join(os.tmpdir(), 'portler-docker-test-')), 'config.yml');
writeFileSync(emptyUserConfig, '');
process.env.PORTLER_CONFIG = emptyUserConfig;
process.on('exit', () => rmSync(path.dirname(emptyUserConfig), { recursive: true, force: true }));

const PROJECT_DIR = '/project';

describe('normalizeTopLevelDockerConfig', () => {
  it('reads image, volumes, type, build, dockerfile and compose-style keys, and leaves plain local services alone', () => {
    assert.equal(normalizeTopLevelDockerConfig({ command: 'npm run dev' }, 'api', PROJECT_DIR), undefined, 'plain local service');
    const image = defaultDockerImage(PROJECT_DIR, 'api');
    for (const [label, input, expected] of [
      ['image', { image: 'redis:7-alpine' }, { image: 'redis:7-alpine', containerName: defaultDockerContainer(PROJECT_DIR, 'api'), volumes: [], env: {}, build: undefined }],
      ['volumes', { volumes: ['./data:/data'] }, { image, volumes: ['./data:/data'] }],
      ['type: docker', { type: 'docker' }, { image }],
      ['build object', { build: { context: '.', dockerfile: 'apps/api/Dockerfile' } }, { image, build: { context: '.', dockerfile: 'apps/api/Dockerfile', target: undefined, args: {} } }],
      ['dockerfile shorthand', { dockerfile: 'Dockerfile.dev' }, { build: { context: '.', dockerfile: 'Dockerfile.dev', args: {} } }],
      ['string build context', { build: './backend' }, { build: { context: './backend', dockerfile: undefined, args: {} } }],
      ['compose-style keys', { image: 'postgres:16', environment: { POSTGRES_USER: 'app' }, container_name: 'my-db' }, { env: { POSTGRES_USER: 'app' }, containerName: 'my-db' }],
    ] as const) {
      const docker = normalizeTopLevelDockerConfig(input, 'api', PROJECT_DIR);
      assert.ok(docker, label);
      const picked = Object.fromEntries(Object.keys(expected).map((key) => [key, docker[key as keyof DockerConfig]]));
      assert.deepEqual(picked, expected, label);
    }
  });

  it('rejects unknown type values, with or without Docker keys', () => {
    for (const input of [{ image: 'redis:7', type: 'vm' }, { type: 'vm' }, { command: 'npm run dev', type: 'dockre' }]) {
      assert.throws(() => normalizeTopLevelDockerConfig(input, 'api', PROJECT_DIR), /services\.api\.type only supports "docker"/, JSON.stringify(input));
    }
  });

  it('takes only variable names as build args, which docker reads from its environment', () => {
    assert.deepEqual(normalizeTopLevelDockerConfig({ build: { args: { _A1: 'x', DOCKER_GID: '999' } } }, 'api', PROJECT_DIR)!.build!.args, { _A1: 'x', DOCKER_GID: '999' });
    for (const args of [{ 'A-B': 'x' }, ['1A=x'], { 'A B': 'x' }]) {
      assert.throws(() => normalizeTopLevelDockerConfig({ build: { args } }, 'api', PROJECT_DIR), /services\.api\.build\.args: ".+" must be a variable name/);
    }
    for (const args of [{ PATH: '/x' }, ['HOME=/x'], { DOCKER_HOST: 'tcp://x' }, ['BUILDX_BUILDER=x'], { CONTAINER_HOST: 'ssh://x' }, ['CONTAINERS_CONF=/x'], ['REGISTRY_AUTH_FILE=/x']]) {
      assert.throws(() => normalizeTopLevelDockerConfig({ build: { args } }, 'api', PROJECT_DIR), /cannot be a build arg: the docker or podman command reads it itself/);
    }
  });
});

describe('normalizeDockerModeConfig', () => {
  it('reads docker: true as the top-level config or defaults, and docker: <string> as an image', () => {
    assert.equal(normalizeDockerModeConfig({}, 'api', PROJECT_DIR, undefined), undefined, 'no docker key');
    const topLevel = normalizeTopLevelDockerConfig({ image: 'redis:7' }, 'api', PROJECT_DIR);
    assert.equal(normalizeDockerModeConfig({ docker: true }, 'api', PROJECT_DIR, topLevel), topLevel);

    const fallback = normalizeDockerModeConfig({ docker: true }, 'api', PROJECT_DIR, undefined);
    assert.equal(fallback?.image, defaultDockerImage(PROJECT_DIR, 'api'));
    assert.equal(fallback?.containerName, defaultDockerContainer(PROJECT_DIR, 'api'));
    assert.equal(normalizeDockerModeConfig({ docker: 'node:22-alpine' }, 'api', PROJECT_DIR, undefined)?.image, 'node:22-alpine');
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
    portRange: { start: 21500, end: 21999 },
    preferDeclaredPort: false,
    dockerNetwork: 'portler-net',
    volumeRoot: PROJECT_DIR,
    volumes: [],
    k8sNamespace: 'portler-project',
    services,
  };
}

function dockerConfig(overrides: Partial<DockerConfig> = {}): DockerConfig {
  return { image: 'img', containerName: 'c', volumes: [], env: {}, ...overrides };
}

describe('applyDockerMode', () => {
  it('promotes the docker-mode override with its env, keeps an always-Docker config, and strips none from local services', () => {
    const override = dockerConfig({ image: 'api-image', containerName: 'api-container', env: { DATABASE_URL: 'postgres://app@postgres:5432/app' } });
    const always = dockerConfig({ image: 'redis:7' });
    const config = applyDockerMode(makeConfig({
      api: makeService({ env: { DATABASE_URL: 'local', KEEP: '1' }, dockerModeOverride: override }),
      redis: makeService({ name: 'redis', docker: always }),
      web: makeService({ name: 'web' }),
    }));

    assert.equal(config.services.api?.docker, override);
    assert.deepEqual(config.services.api?.env, { DATABASE_URL: 'postgres://app@postgres:5432/app', KEEP: '1' });
    assert.equal(config.services.redis?.docker, always);
    assert.equal(config.services.web?.docker, undefined);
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
  const postgres = () => makeService({ port: 5432, docker: dockerConfig({ image: 'postgres:16', containerName: 'db-container' }) });
  const shell = (service: ServiceConfig, env: Record<string, string> = {}, explicitKeys = new Set(Object.keys(env)), withAssignment = true) =>
    dockerShellCommand(makeConfig({ api: service }), service, env, explicitKeys, withAssignment ? assignment : undefined, {});

  it('builds first, then sets up the network, removal preflight and cleanup trap, and runs with labels and port mapping', () => {
    const service = makeService({
      port: 5432,
      docker: dockerConfig({ image: 'api-img', containerName: 'db-container', build: { context: '.', dockerfile: 'apps/api/Dockerfile', args: { API_PORT: 'api.port' } } }),
    });
    const parts = shell(service).split(' && ');

    assert.equal(
      parts[0],
      `( export API_PORT="$PORTLER_BUILD_ARG_API_PORT"; exec docker build -t api-img -f ${PROJECT_DIR}/apps/api/Dockerfile --build-arg API_PORT ${PROJECT_DIR} )`,
    );
    assert.ok(parts[1]?.startsWith('( if ! net_owner=$(docker network inspect'), `expected network ownership check, got: ${parts[1]}`);
    assert.ok(parts[2]?.startsWith('( if info=$(docker inspect'), `expected ownership preflight, got: ${parts[2]}`);
    assert.ok(parts[3]?.startsWith('trap '), `expected trap, got: ${parts[3]}`);
    assert.equal(
      parts[4],
      'docker run --rm --name db-container ' +
        '$(docker info --format \'{{if or (eq .LoggingDriver "json-file") (eq .LoggingDriver "local")}}--log-opt max-size=10m --log-opt max-file=3{{end}}\' 2>/dev/null) ' +
        `--label portler.project=${PROJECT_DIR} --label portler.service=api ` +
        '--network portler-net --network-alias api ' +
        // Docker Engine on Linux needs the host-gateway mapping; Docker Desktop adds it itself.
        (process.platform === 'linux' ? '--add-host host.docker.internal:host-gateway ' : '') +
        '-p 127.0.0.1:52001:5432 api-img',
    );
  });

  it('refuses to use a network it does not own, before AND after a create race', () => {
    // An existing portler-net may be someone else's, and a later `down` would remove it.
    const network = shell(postgres()).split(' && ')[0]!;

    assert.ok(network.includes('docker network inspect --format'), network);
    assert.ok(network.includes('portler.project'), network);
    assert.ok(network.includes(`docker network create --label portler.project=${PROJECT_DIR} portler-net`), network);
    // Re-read after the create, which may have lost a race.
    assert.ok(/net_owner=\$\(docker network inspect[^)]*\) \|\| exit 1/.test(network), network);
    assert.ok(network.includes(`[ "$net_owner" != ${PROJECT_DIR} ]`), network);
    assert.ok(network.includes('refusing to use it'), network);
    assert.ok(network.includes('exit 1'), network);
  });

  it('refuses a foreign colliding container, and stops then removes its own stale container by ID with -v', () => {
    const [, preflight, trap] = shell(postgres()).split(' && ') as [string, string, string];

    // A bare `docker rm -f db-container` would destroy an unrelated container holding the name.
    assert.ok(!/^docker rm -f/.test(preflight), preflight);
    assert.ok(preflight.includes('portler.project'), preflight);
    assert.ok(preflight.includes('refusing to remove it'), preflight);
    assert.ok(preflight.includes('exit 1'), preflight);

    // By name, a container created under that name after the label check would be destroyed.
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

    // Both remove the container's anonymous volumes (an image VOLUME, as in postgres or redis)
    // too: `--rm` does that on a clean exit, a plain `docker rm -f` leaves them behind.
    for (const removal of [preflight, trap]) assert.doesNotMatch(removal, /docker rm -f "\$cid"/);
  });

  it("leaves another service's container of the same name alone, also with its volumes", () => {
    const projectDir = '/repo/my app';
    const service = postgres();
    const config = { ...makeConfig({ api: service }), projectDir };
    const [, preflight, trap] = dockerShellCommand(config, service, {}, new Set(), assignment, {}).split(' && ') as [string, string, string];
    // The trap as the shell sets it: it runs on the exit.
    const trapOnExit = `${trap}; exit 0`;
    // `inspect` answers as Docker does for a container labelled with this project and `serviceLabel`: the owner only when
    // the template compares against that label. `rm` marks the removal.
    function run(script: string, serviceLabel: string): { code: number; removed: boolean } {
      const bin = mkdtempSync(path.join(os.tmpdir(), 'portler-fake-docker-'));
      writeFileSync(
        path.join(bin, 'docker'),
        `#!/bin/sh\ncase "$1 $2" in\n  "inspect --type") [ -e "${bin}/removed" ] && exit 1\n    case "$5" in *'"") ${JSON.stringify(serviceLabel)}}}'*) echo "sha256:cid ${projectDir}" ;; *) echo "sha256:cid " ;; esac ;;\n  "rm -f") touch "${bin}/removed" ;;\nesac\n`,
        { mode: 0o755 },
      );
      try {
        const result = spawnSync('sh', ['-c', script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
        return { code: result.status ?? -1, removed: existsSync(path.join(bin, 'removed')) };
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    }
    assert.deepEqual(run(preflight, 'cache'), { code: 1, removed: false }, "another service's container: refused, kept");
    assert.deepEqual(run(trapOnExit, 'cache'), { code: 0, removed: false });
    assert.deepEqual(run(preflight, service.name), { code: 0, removed: true }, 'its own: removed');
    assert.deepEqual(run(trapOnExit, service.name), { code: 0, removed: true });
    assert.deepEqual(run(preflight, `${service.name} /repo/my`), { code: 1, removed: false }, 'a label made to look like a split: kept');
  });

  it('forwards only composed env keys and never inherited host PORTLER controls or internal defaults', () => {
    const service = makeService({ port: 5432, docker: dockerConfig() });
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
    const command = shell(service, env, explicitKeys);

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
    const env = { APP_KEY: 'super-secret-value', DATABASE_URL: 'postgres://u:pw-in-url@db:5432/app' };
    const command = shell(makeService({ port: 5432, docker: dockerConfig() }), env);

    assert.ok(command.includes('-e APP_KEY -e DATABASE_URL '), command);
    assert.ok(!command.includes('super-secret-value') && !command.includes('pw-in-url'), command);
  });

  it('verifies managed-volume ownership after create so a foreign race winner is never mounted', () => {
    const volumeCheck = shell(makeService({ docker: dockerConfig({ volumes: ['@pgdata:/data'] }) }), {}, new Set(), false).split(' && ')[1]!;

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
      const step = shell(makeService({ docker: dockerConfig({ volumes: ['@pgdata:/data'] }) }), {}, new Set(), false).split(' && ')[1]!;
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
    const env = { info: 'i', net_owner: 'n', cid: 'c', owner: 'o', volume_owner: 'v', volume_users: 'u', n: '7', PWD: '/svc', BASH_VERSION: 'app', OPTERR: '0', BASH_API_TOKEN: 'secret' };
    const service = makeService({ docker: dockerConfig({ volumes: ['@pgdata:/data'] }) });
    const command = shell(service, env, new Set(Object.keys(env)), false);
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
        '  run*) printf \'%s|\' "$info" "$net_owner" "$cid" "$owner" "$volume_owner" "$volume_users" "$n"; printf \'%s\\n\' "$*"; cat /dev/fd/3 ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    try {
      const own = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
      const result = spawnSync('sh', ['-c', command], { env: dockerHostEnv(service, { ...own, ...env }, new Set(Object.keys(env)), own), encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const [run, ...envFile] = result.stdout.trimEnd().split('\n');
      assert.match(run!, /^i\|n\|c\|o\|v\|u\|7\|/);
      assert.deepEqual(envFile, ['BASH_VERSION=app', 'OPTERR=0', 'PWD=/svc'], 'a name the shell sets itself, also as bash, goes through the env file');
      assert.doesNotMatch(run!, /PWD|BASH_VERSION|OPTERR/);
      assert.match(run!, / -e BASH_API_TOKEN /, 'a name that only starts like one goes by name');
      assert.match(run!, / -e info /, 'any other goes by name');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('shell-quotes user-controlled names even in diagnostic branches', () => {
    const injection = 'bad$(touch /tmp/portler-should-not-run)';
    const service = makeService({ docker: dockerConfig({ containerName: injection }) });
    const config = { ...makeConfig({ api: service }), dockerNetwork: injection };
    const command = dockerShellCommand(config, service, {}, new Set(), undefined, {});

    assert.doesNotMatch(command, /echo "[^"\n]*\$\(/, 'command substitution must never appear inside a double-quoted diagnostic');
    assert.match(command, /printf '%s\\n' '[^']*\$\(touch/);
  });

  it('mounts relative, @-named and plain volumes, rejects an unnamed @ volume, and maps no port without one', () => {
    const service = makeService({ docker: dockerConfig({ volumes: ['./data:/data', '@pgdata:/var/lib/postgresql/data', 'named:/plain'] }) });
    const command = shell(service);

    assert.ok(command.includes(`-v ${PROJECT_DIR}/data:/data`), command);
    assert.ok(command.includes(`-v ${defaultDockerImage(PROJECT_DIR, 'pgdata')}:/var/lib/postgresql/data`), command);
    assert.ok(command.includes('-v named:/plain'), command);
    assert.ok(!command.includes('-p '), command);

    service.docker!.volumes = ['@:/data'];
    assert.throws(() => shell(service), /@ shorthand requires a name/);
  });

  it('runs a custom container command via sh -lc, under Docker\'s init so a stop does not wait its timeout', () => {
    const command = shell(makeService({ docker: dockerConfig({ command: 'npm run start' }) }), {}, new Set(), false);
    assert.ok(command.endsWith("--init img sh -lc 'exec npm run start'"), command);
  });

  it('runs every docker command on the engine PORTLER_CONTAINER_ENGINE names, and refuses an unknown one', () => {
    const service = makeService({ port: 5432, docker: dockerConfig({ image: 'api-img', containerName: 'c', volumes: ['@data:/data'], build: { context: '.', args: {} } }) });
    const podman = withEnv({ PORTLER_CONTAINER_ENGINE: 'podman' }, () => shell(service));
    assert.doesNotMatch(podman, /(^|[ ($;])docker /, podman);
    for (const part of ['podman build ', 'podman network inspect', 'podman network create', 'podman volume inspect', 'podman volume create',
      'podman inspect --type container', 'podman stop -t', 'podman rm -f -v', 'podman run --rm']) {
      assert.ok(podman.includes(part), part);
    }
    assert.ok(!podman.includes('--add-host'), 'Podman adds host.docker.internal itself');
    assert.ok(podman.includes('podman run --rm --name c --log-opt max-size=10m --label '), 'Podman takes the size with every log driver');
    const mounts = makeService({ docker: dockerConfig({ image: 'api-img', volumes: ['./data:/data', '@cache:/cache', 'named:/n'] }) });
    assert.ok(withEnv({ PORTLER_CONTAINER_ENGINE: 'podman' }, () => shell(mounts)).includes(`( [ -e ${PROJECT_DIR}/data ] || mkdir -p ${PROJECT_DIR}/data )`), 'Podman does not create a missing bind source');
    assert.ok(!shell(mounts).includes('mkdir'), 'Docker creates it itself');
    assert.ok(podman.endsWith(' api-img'), 'a built image stays local');
    assert.ok(withEnv({ PORTLER_CONTAINER_ENGINE: '/opt/my podman/bin/podman' }, () => shell(service)).startsWith("'/opt/my podman/bin/podman' build "));
    assert.equal(withEnv({ PORTLER_CONTAINER_ENGINE: './bin/podman' }, () => containerEngineCommand()), path.resolve('bin/podman'), 'a relative path is read from where Portler starts');
    assert.throws(() => withEnv({ PORTLER_CONTAINER_ENGINE: 'nerdctl' }, () => shell(service)), /PORTLER_CONTAINER_ENGINE must be "docker" or "podman" \(or a path to one\), got "nerdctl"/);
  });

  it('adds :z to bind mounts inside the project with PORTLER_SELINUX_RELABEL=1, and leaves everything else alone', () => {
    const service = makeService({ docker: dockerConfig({ volumes: ['./data:/data', './ro:/ro:ro', './own:/own:Z', '/etc/ssl:/ssl:ro', '@cache:/cache', 'named:/plain'] }) });
    const relabeled = withEnv({ PORTLER_SELINUX_RELABEL: '1' }, () => shell(service, {}, new Set(), false));
    for (const volume of [`${PROJECT_DIR}/data:/data:z`, `${PROJECT_DIR}/ro:/ro:ro,z`, `${PROJECT_DIR}/own:/own:Z `, '/etc/ssl:/ssl:ro ', `${defaultDockerImage(PROJECT_DIR, 'cache')}:/cache `, 'named:/plain ']) {
      assert.ok(relabeled.includes(`-v ${volume}`), `${volume} in ${relabeled}`);
    }
    assert.ok(shell(service, {}, new Set(), false).includes(`-v ${PROJECT_DIR}/data:/data `), 'off by default');
    assert.throws(() => withEnv({ PORTLER_SELINUX_RELABEL: 'yes' }, () => shell(service)), /PORTLER_SELINUX_RELABEL must be 1 or 0/);
  });

  it('leaves a bind mount without :z when a symlink in the project leads outside it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portler-selinux-'));
    try {
      fs.mkdirSync(path.join(root, 'project'));
      fs.mkdirSync(path.join(root, 'outside'));
      fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'project', 'link'));
      fs.symlinkSync(path.join(root, 'nowhere'), path.join(root, 'project', 'dangling'));
      fs.mkdirSync(path.join(root, 'locked'), { mode: 0o000 });
      const service = makeService({ docker: dockerConfig({ volumes: ['./link/data:/data', './own:/own', './dangling:/d', './..data:/dd', `${path.join(root, 'locked', 'x')}:/l`] }) });
      const config = { ...makeConfig({ api: service }), projectDir: path.join(root, 'project') };
      const command = withEnv({ PORTLER_SELINUX_RELABEL: '1' }, () => dockerShellCommand(config, service, {}, new Set(), undefined, {}));
      assert.ok(command.includes(`-v ${path.join(root, 'project', 'link', 'data')}:/data `), command);
      assert.ok(command.includes(`-v ${path.join(root, 'project', 'own')}:/own:z `), command);
      assert.ok(command.includes(`-v ${path.join(root, 'project', 'dangling')}:/d `), 'a symlink that leads nowhere may lead outside');
      assert.ok(command.includes(`-v ${path.join(root, 'project', '..data')}:/dd:z `), command);
      assert.ok(command.includes(`-v ${path.join(root, 'locked', 'x')}:/l `), 'an unreadable folder is not inside the project, and no error');
    } finally {
      fs.chmodSync(path.join(root, 'locked'), 0o700);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('registry mirrors', () => {
  it('pulls a missing image from the mirror a rule names and tags it as written; runs a local or built image as it is', () => {
    process.env.PORTLER_IMAGE_REPLACEMENTS = '{"docker.io/": "mirror.example.com/hub/"}';
    try {
      const pulled = makeService({ docker: dockerConfig({ image: 'postgres:16' }) });
      const command = dockerShellCommand(makeConfig({ api: pulled }), pulled, {}, new Set(), undefined, {});
      assert.ok(
        command.startsWith('{ docker image inspect postgres:16 >/dev/null 2>&1 || { docker pull mirror.example.com/hub/library/postgres:16 && docker tag mirror.example.com/hub/library/postgres:16 postgres:16; }; } && '),
        command,
      );
      assert.match(command, / postgres:16$/, 'run by the name as written');
      const other = makeService({ docker: dockerConfig({ image: 'ghcr.io/acme/api:1' }) });
      const plain = dockerShellCommand(makeConfig({ api: other }), other, {}, new Set(), undefined, {});
      assert.ok(!plain.includes('docker pull'), 'no rule for ghcr.io');
      const built = makeService({ docker: dockerConfig({ image: 'portler-x-api', build: { context: '.', dockerfile: 'Dockerfile', args: {} } }) });
      assert.ok(!dockerShellCommand(makeConfig({ api: built }), built, {}, new Set(), undefined, {}).includes('docker pull'));
      // Docker cannot tag a digest as written: the pinned image runs under the mirror's name.
      const pinned = makeService({ docker: dockerConfig({ image: 'postgres@sha256:abc' }) });
      const run = dockerShellCommand(makeConfig({ api: pinned }), pinned, {}, new Set(), undefined, {});
      assert.ok(!run.includes('docker tag'), run);
      assert.match(run, / mirror\.example\.com\/hub\/library\/postgres@sha256:abc$/);
      // Podman tags a bare name as localhost/…, so it pulls, tags and runs the Docker Hub name.
      withEnv({ PORTLER_CONTAINER_ENGINE: 'podman' }, () => {
        const podman = dockerShellCommand(makeConfig({ api: pulled }), pulled, {}, new Set(), undefined, {});
        assert.ok(podman.startsWith('{ podman image inspect docker.io/library/postgres:16 >/dev/null 2>&1 || { podman pull mirror.example.com/hub/library/postgres:16 && podman tag mirror.example.com/hub/library/postgres:16 docker.io/library/postgres:16; }; } && '), podman);
        assert.match(podman, / docker\.io\/library\/postgres:16$/);
      });
    } finally {
      delete process.env.PORTLER_IMAGE_REPLACEMENTS;
      resetNetworkSettings();
    }
  });
});

describe('engineImage', () => {
  it('writes bare names out as Docker Hub for Podman, and leaves registries, local and built images alone', () => {
    assert.equal(engineImage('redis:8-alpine'), 'redis:8-alpine', 'Docker reads a bare name itself');
    withEnv({ PORTLER_CONTAINER_ENGINE: 'podman' }, () => {
      assert.equal(engineImage('redis:8-alpine'), 'docker.io/library/redis:8-alpine');
      assert.equal(engineImage('traefik/whoami@sha256:abc'), 'docker.io/traefik/whoami@sha256:abc');
      for (const image of ['ghcr.io/acme/api:1', 'localhost/api', 'registry:5000/api', 'docker.io/library/redis']) assert.equal(engineImage(image), image);
      assert.equal(engineImage('portler-x-api', true), 'portler-x-api');
      const id = `sha256:${'a'.repeat(64)}`;
      assert.equal(engineImage(id), id, 'a local image ID');
    });
  });
});

describe('inspectArgs', () => {
  it('reads the ID field Podman names ID and Docker names Id', () => {
    assert.match(inspectArgs('network', 'n').join(' '), /\{\{json \.Id\}\}/);
    withEnv({ PORTLER_CONTAINER_ENGINE: 'podman' }, () => {
      assert.match(inspectArgs('network', 'n').join(' '), /\{\{json \.ID\}\}/);
      assert.match(inspectArgs('container', 'c').join(' '), /\{\{json \.ID\}\}/);
    });
  });
});

function withEnv<T>(values: Record<string, string>, body: () => T): T {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return body();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('applyImageOverrides', () => {
  const built = makeService({
    docker: dockerConfig({
      image: 'portler-x-api',
      volumes: ['@data:/data'],
      env: { A: '1' },
      command: 'npm start',
      build: { context: '.', dockerfile: 'Dockerfile', args: {} },
    }),
  });

  it('pins built and plain image services, drops the build from the shell command, and keeps everything else', () => {
    const config = applyImageOverrides(makeConfig({ api: built }), { api: 'ghcr.io/org/api@sha256:abc' });
    const service = config.services.api!;
    const docker = service.docker!;
    assert.equal(docker.image, 'ghcr.io/org/api@sha256:abc');
    assert.equal(docker.build, undefined);
    assert.equal(docker.command, 'npm start');
    assert.deepEqual(docker.volumes, ['@data:/data']);
    assert.deepEqual(docker.env, { A: '1' });
    assert.equal(docker.containerName, 'c');
    assert.equal(built.docker!.image, 'portler-x-api', 'the input config is not changed');
    assert.ok(built.docker!.build);
    const command = dockerShellCommand(makeConfig({ api: service }), service, {}, new Set(), undefined, {});
    assert.ok(!command.includes('docker build'), command);
    assert.ok(command.endsWith("--init ghcr.io/org/api@sha256:abc sh -lc 'exec npm start'"), command);

    const redis = makeService({ name: 'redis', docker: dockerConfig({ image: 'redis:7', containerName: 'r' }) });
    const plain = makeConfig({ redis });
    assert.equal(applyImageOverrides(plain, {}), plain, 'no overrides is a no-op');
    assert.equal(applyImageOverrides(plain, { redis: 'redis@sha256:def' }).services.redis!.docker!.image, 'redis@sha256:def');
  });

  it('rejects unknown services and services that do not run in Docker in this mode', () => {
    const local = makeService({ command: 'npm run dev', dockerModeOverride: dockerConfig({ image: 'x' }) });
    const config = makeConfig({ api: local });
    assert.throws(
      () => applyImageOverrides(config, { apo: 'img' }),
      (error: Error) => error.message.includes('--image: unknown service "apo"') && error.message.includes('"api"'),
    );
    // Plain `up` leaves the docker: block inactive; `up docker` activates it.
    assert.throws(() => applyImageOverrides(config, { api: 'img' }), /does not run in Docker in this mode/);
    assert.equal(applyImageOverrides(applyDockerMode(config), { api: 'img' }).services.api!.docker!.image, 'img');
  });
});
