import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { configForRunMode, loadConfig } from '../src/config/index.ts';
import { buildServiceEnv, hostOwnEnv, isHostEnvKey } from '../src/env/index.ts';
import { assertContainerEnv, dockerHostEnv, dockerShellCommand } from '../src/process/docker.ts';
import { spawnService } from '../src/process/spawn.ts';
import type { EnvMap, PortlerConfig, ServiceConfig } from '../src/types/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const PROJECT_DIR = '/project';

// What a container must get for names the shell or the docker command read themselves: every form an env file could
// read differently from `-e NAME`.
const CONTAINER_VALUES: EnvMap = {
  HOME: '  /data dir  ',
  PATH: '/app/bin:/usr/bin',
  DOCKER_HOST: 'tcp://dind:2375',
  DOCKER_CONFIG: '#not-a-comment # inside',
  XDG_CONFIG_HOME: 'a=b=c',
  TMPDIR: '',
  HTTP_PROXY: '"quoted"',
  NO_PROXY: "'single'",
  LD_LIBRARY_PATH: '/ünï¢ødé/日本',
  CONTAINER_HOST: '$HOME `id` $(id) \\ \\n %s * ~',
  BUILDKIT_PROGRESS: 'x'.repeat(60_000),
  PWD: '/svc',
  IFS: ':',
};
const BY_NAME: EnvMap = { APP_KEY: 'super-secret-value', MULTI: 'line one\nline two' };
const IN_FILE: EnvMap = Object.fromEntries(Object.entries(CONTAINER_VALUES).filter(([, value]) => value !== ''));

function makeService(env: EnvMap = {}): ServiceConfig {
  return {
    name: 'api', cwd: '.', portEnv: [], env, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', preferDeclaredPort: false, dependsOn: [],
    docker: { image: 'img', containerName: 'c', volumes: [], env: {} },
  };
}

function makeConfig(service: ServiceConfig, projectDir = PROJECT_DIR): PortlerConfig {
  return {
    filePath: `${projectDir}/portler.yml`, projectDir, useEnv: [], env: {}, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http',
    portRange: { start: 27700, end: 27799 }, preferDeclaredPort: false, dockerNetwork: 'portler-net', volumeRoot: projectDir, volumes: [],
    k8sNamespace: 'portler-project', services: { api: service },
  };
}

// The value of each `KEY=value` line, as Docker and Podman read an env file: the rest of the line, unchanged.
function parseEnvFile(text: string): EnvMap {
  const output: EnvMap = {};
  for (const line of text.split('\n')) {
    const trimmed = line.replace(/^[ \t]+/, '');
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const equals = trimmed.indexOf('=');
    assert.notEqual(equals, -1, `a line without "=" would read the value from docker's own env: ${trimmed.slice(0, 40)}`);
    output[trimmed.slice(0, equals)] = trimmed.slice(equals + 1);
  }
  return output;
}

let dir: string;
let bin: string;
let out: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'portler-docker-host-env-')));
  bin = path.join(dir, 'bin');
  out = path.join(dir, 'out');
  fs.mkdirSync(bin);
  fs.mkdirSync(out);
  // An owned network and no leftover container; `run` records what the docker command itself would see.
  fs.writeFileSync(
    path.join(bin, 'docker'),
    [
      '#!/bin/sh',
      `out='${out}'`,
      '[ -e /dev/fd/3 ] && printf \'%s\\n\' "$1" >> "$out/fd3"',
      'case "$1 $2" in',
      `  "network inspect") echo "\${PORTLER_TEST_OWNER:-${PROJECT_DIR}}" ;;`,
      '  "inspect --type") exit 1 ;;',
      '  run*)',
      '    printf \'%s\\n\' "$*" > "$out/args"',
      '    for name in HOME PATH DOCKER_HOST DOCKER_CONFIG TMPDIR HTTP_PROXY XDG_CONFIG_HOME; do',
      '      eval "[ \\"\\${$name+set}\\" = set ] && printf \'%s=%s\\\\n\' $name \\"\\$$name\\" >> \\"\\$out/cli-env\\""',
      '    done',
      '    printf \'%s\\0%s\\0\' "$APP_KEY" "$MULTI" > "$out/by-name"',
      '    while [ $# -gt 0 ]; do if [ "$1" = --env-file ]; then cat "$2" > "$out/env-file"; fi; shift; done',
      '    ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = (name: string) => fs.readFileSync(path.join(out, name), 'utf8');

describe('env keys of a Docker service that the shell and the docker command read themselves', () => {
  it('names them, and not keys that only look alike', () => {
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_AUTH_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CLI_HINTS', 'DOCKER_CONTENT_TRUST_SERVER',
      'BUILDKIT_PROGRESS', 'BUILDX_BUILDER', 'CONTAINER_HOST', 'CONTAINER_TLS_CA', 'CONTAINERS_CONF', 'PODMAN_USERNS', 'XDG_RUNTIME_DIR', 'LD_PRELOAD', 'DYLD_LIBRARY_PATH',
      'HTTPS_PROXY', 'no_proxy', 'REGISTRY_AUTH_FILE', 'SSH_AUTH_SOCK']) {
      assert.equal(isHostEnvKey(key), true, key);
    }
    // An app's own names, which its setup steps and healthcheck on this machine need too.
    for (const key of ['DATABASE_URL', 'MY_PATH', 'HOMEPAGE', 'DOCKER', 'APP_DOCKER_HOST', 'DOCKER_USERNAME', 'DOCKER_IMAGE', 'CONTAINER_NAME', 'CONTAINER_PORT', 'LD_SDK_KEY',
      'AWS_ACCESS_KEY_ID', 'NODE_OPTIONS', 'PORTLER_SERVICE_NAME', 'path']) {
      assert.equal(isHostEnvKey(key), false, key);
    }
  });

  it('leaves a service without such a key exactly as it was: names only, no env file', () => {
    const service = makeService();
    const env = { ...BY_NAME, PATH: '/host/bin', HOME: '/host/home' };
    const explicit = new Set(Object.keys(BY_NAME));
    const command = dockerShellCommand(makeConfig(service), service, env, explicit, undefined, {});
    assert.match(command, / -e APP_KEY -e MULTI img$/);
    assert.doesNotMatch(command, /--env-file|<<|\n/);
    assert.deepEqual(dockerHostEnv(service, env, explicit, { PATH: '/other' }), env, 'an inherited PATH is not the container\'s and stays');
  });

  it('writes only names on the command line and takes the values from carriers in a here-document', () => {
    const service = makeService();
    const env = { ...CONTAINER_VALUES, ...BY_NAME };
    const command = dockerShellCommand(makeConfig(service), service, env, new Set(Object.keys(env)), undefined, {});
    const [line, ...document] = command.split('\n');
    // The empty value is written out: Podman 4.7.0 would fill an empty env-file line from its own env.
    assert.match(line!, / -e APP_KEY -e MULTI -e TMPDIR= --env-file \/dev\/fd\/3 img 3<<PORTLER_CONTAINER_ENV$/);
    assert.deepEqual(document, [
      ...Object.keys(IN_FILE).sort().map((key) => `${key}=\${PORTLER_CONTAINER_ENV_${key}}`),
      'PORTLER_CONTAINER_ENV',
    ]);
    for (const value of Object.values(env)) {
      if (value.length > 3) assert.ok(!command.includes(value), `value on the command line: ${value.slice(0, 30)}`);
    }
    assert.doesNotMatch(command, / -e (PWD|IFS|HOME|PATH)[ =]/);
  });

  it('gives the wrapper this machine\'s value, or none, and keeps the container\'s under a carrier', () => {
    const service = makeService();
    const own = { PATH: '/host/bin', HOME: '/host/home', TMPDIR: '/host/tmp', UNRELATED: 'x' };
    const env = { ...own, ...CONTAINER_VALUES, ...BY_NAME };
    const wrapper = dockerHostEnv(service, env, new Set([...Object.keys(CONTAINER_VALUES), ...Object.keys(BY_NAME)]), own);
    assert.equal(wrapper.PATH, '/host/bin');
    assert.equal(wrapper.HOME, '/host/home');
    assert.equal(wrapper.TMPDIR, '/host/tmp');
    for (const key of ['DOCKER_HOST', 'DOCKER_CONFIG', 'HTTP_PROXY', 'XDG_CONFIG_HOME', 'LD_LIBRARY_PATH', 'IFS']) {
      assert.equal(Object.hasOwn(wrapper, key), false, `${key}: this machine has none`);
    }
    for (const [key, value] of Object.entries(CONTAINER_VALUES)) assert.equal(wrapper[`PORTLER_CONTAINER_ENV_${key}`], value, key);
    assert.equal(wrapper.APP_KEY, BY_NAME.APP_KEY);
    assert.equal(wrapper.MULTI, BY_NAME.MULTI);
    assert.equal(wrapper.UNRELATED, 'x');
    assert.equal(env.PATH, CONTAINER_VALUES.PATH, 'the service env itself is not changed');
  });

  it('counts a use_env file as this machine\'s own, over the shell in development and under it with --prod', () => {
    const service = makeService();
    const config = makeConfig(service);
    const fromFile = { DOCKER_HOST: 'ssh://buildbox', HTTPS_PROXY: 'http://file-proxy:3128' };
    const shell = { HTTPS_PROXY: 'http://shell-proxy:3128', PATH: '/host/bin' };
    const env = { ...shell, ...fromFile, PATH: '/app/bin' };
    const explicit = new Set(['DOCKER_HOST', 'HTTPS_PROXY', 'PATH']);

    const dev = dockerHostEnv(service, env, explicit, hostOwnEnv(fromFile, shell, false));
    assert.deepEqual([dev.DOCKER_HOST, dev.HTTPS_PROXY, dev.PATH], ['ssh://buildbox', 'http://file-proxy:3128', '/host/bin']);
    // The file's DOCKER_HOST is the container's too, so it goes by name; only PATH differs.
    assert.deepEqual([dev.PORTLER_CONTAINER_ENV_DOCKER_HOST, dev.PORTLER_CONTAINER_ENV_PATH], [undefined, '/app/bin']);

    const prod = dockerHostEnv(service, env, explicit, hostOwnEnv(fromFile, shell, true));
    assert.deepEqual([prod.DOCKER_HOST, prod.HTTPS_PROXY, prod.PATH], ['ssh://buildbox', 'http://shell-proxy:3128', '/host/bin']);
    assert.equal(prod.PORTLER_CONTAINER_ENV_HTTPS_PROXY, 'http://file-proxy:3128');
  });

  it('leaves a name by name when the container gets this machine\'s own value, on one line or many', () => {
    const service = makeService();
    const own = { DOCKER_AUTH_CONFIG: '{\n  "auths": {}\n}', HTTPS_PROXY: 'http://proxy:3128', PATH: '/host/bin' };
    const env = { ...own, PATH: '/app/bin' };
    const explicit = new Set(Object.keys(env));
    const [line, ...document] = dockerShellCommand(makeConfig(service), service, env, explicit, undefined, own).split('\n');
    assert.match(line!, / -e DOCKER_AUTH_CONFIG -e HTTPS_PROXY --env-file \/dev\/fd\/3 img 3<<PORTLER_CONTAINER_ENV$/);
    assert.deepEqual(document, ['PATH=${PORTLER_CONTAINER_ENV_PATH}', 'PORTLER_CONTAINER_ENV']);
    assert.deepEqual(dockerHostEnv(service, env, explicit, own), { ...own, PORTLER_CONTAINER_ENV_PATH: '/app/bin' });
    assert.doesNotThrow(() => assertContainerEnv(service, env, explicit, own));
    // Set in portler.yml alone, the docker command must not get it, so it needs the env file and its one line.
    assert.throws(() => assertContainerEnv(service, env, explicit, { PATH: '/host/bin' }), /env key DOCKER_AUTH_CONFIG has a line break/);
  });

  it('refuses a value an env file cannot hold, and an env key named like a carrier', () => {
    const service = makeService();
    const config = makeConfig(service);
    const refuses = (env: EnvMap, error: RegExp) => {
      assert.throws(() => dockerShellCommand(config, service, env, new Set(Object.keys(env)), undefined, {}), error);
      assert.throws(() => dockerHostEnv(service, env, new Set(Object.keys(env)), {}), error);
    };
    refuses({ HOME: '/a\n/b' }, /service "api": env key HOME has a line break in its value, and an env file holds one line per value/);
    refuses({ DOCKER_AUTH_CONFIG: '{\r\n}' }, /env key DOCKER_AUTH_CONFIG has a line break/);
    refuses({ PATH: 'x'.repeat(65_531) }, /env key PATH is longer than the 65535 bytes a line of an env file can hold/);
    refuses({ PATH: '/x', PORTLER_CONTAINER_ENV_PATH: 'mine' }, /env key PORTLER_CONTAINER_ENV_PATH is the name Portler hands PATH to docker under; rename it/);
    refuses({ IFS: ' \n' }, /env key IFS has a line break .* because the shell that starts docker sets a variable of that name itself/);
    assert.match((() => { try { dockerShellCommand(config, service, { HOME: 'a\nb' }, new Set(['HOME']), undefined, {}); } catch (error) { return (error as Error).message; } return ''; })(),
      /because the docker command on this machine reads a variable of that name itself/);
    // A key that is only declared (a description, no value) is not in the env, so it takes no carrier's name.
    assert.doesNotThrow(() => dockerShellCommand(config, service, { PATH: '/x' }, new Set(['PATH', 'PORTLER_CONTAINER_ENV_PATH']), undefined, {}));
    assert.doesNotThrow(() => dockerShellCommand(config, service, { PATH: 'x'.repeat(65_530), MULTI: 'a\nb' }, new Set(['PATH', 'MULTI']), undefined, {}));
    // A key the container does not get is not checked: the inherited env of this machine may hold anything.
    assert.doesNotThrow(() => dockerShellCommand(config, service, { HOME: '/a\n/b' }, new Set(), undefined, {}));
  });

  for (const shell of ['sh', 'bash', 'dash']) {
    it(`runs docker with this machine's values and hands the container's over unchanged, under ${shell}`, (t) => {
      if (spawnSync(shell, ['-c', 'true']).error) return t.skip(`no ${shell} here`);
      const service = makeService();
      const own = { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, HOME: '/host/home', DOCKER_CONFIG: '/host/docker-config', TMPDIR: os.tmpdir() };
      const env = { ...own, ...CONTAINER_VALUES, ...BY_NAME };
      const explicit = new Set([...Object.keys(CONTAINER_VALUES), ...Object.keys(BY_NAME)]);
      const command = dockerShellCommand(makeConfig(service), service, env, explicit, undefined, own);
      const wrapperEnv = dockerHostEnv(service, env, explicit, own);

      // Stdin as a pipe, as /dev/null and closed: the env file is on its own descriptor.
      for (const [label, stdin, prefix] of [['pipe', 'pipe', ''], ['null', 'ignore', ''], ['closed', 'pipe', 'exec 0<&-; ']] as const) {
        fs.rmSync(out, { recursive: true });
        fs.mkdirSync(out);
        const result = spawnSync(shell, ['-c', `${prefix}${command}`], { env: wrapperEnv, stdio: [stdin, 'pipe', 'pipe'], encoding: 'utf8' });
        assert.equal(result.status, 0, `${label}: ${result.stderr}`);

        assert.deepEqual(parseEnvFile(read('env-file')), IN_FILE, label);
        assert.equal(read('by-name'), `${BY_NAME.APP_KEY}\0${BY_NAME.MULTI}\0`, `${label}: other keys still go by name, line breaks too`);
        assert.equal(read('cli-env'), `HOME=/host/home\nPATH=${own.PATH}\nDOCKER_CONFIG=/host/docker-config\nTMPDIR=${own.TMPDIR}\n`, `${label}: no DOCKER_HOST, HTTP_PROXY or XDG_CONFIG_HOME`);
        assert.equal(read('fd3'), 'run\n', `${label}: only docker run has the env file open`);
        assert.match(read('args'), / -e APP_KEY -e MULTI -e TMPDIR= --env-file \/dev\/fd\/3 img\n$/);
      }
    });
  }

  it('starts a service through spawnService with a PATH and HOME meant for the container', async () => {
    const service = makeService();
    const config = makeConfig(service, dir);
    const containerEnv = { PATH: '/app/bin', HOME: '/data', DOCKER_HOST: 'tcp://dind:2375', APP_KEY: 'k' };
    const env = { ...(process.env as EnvMap), ...containerEnv };
    const saved = { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST, PORTLER_TEST_OWNER: process.env.PORTLER_TEST_OWNER };
    process.env.PATH = `${bin}${path.delimiter}${saved.PATH ?? ''}`;
    process.env.PORTLER_TEST_OWNER = dir;
    delete process.env.DOCKER_HOST;
    try {
      const child = spawnService(config, service, { ...env, PORTLER_TEST_OWNER: dir }, new Set(Object.keys(containerEnv)), undefined, {}, false, path.join(dir, 'service.log'));
      const [code] = await once(child, 'exit');
      assert.equal(code, 0, fs.readFileSync(path.join(dir, 'service.log'), 'utf8'));
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    assert.deepEqual(parseEnvFile(read('env-file')), { DOCKER_HOST: 'tcp://dind:2375', HOME: '/data', PATH: '/app/bin' });
    assert.ok(read('cli-env').startsWith(`HOME=${process.env.HOME ?? ''}\nPATH=${bin}${path.delimiter}`), read('cli-env'));
    assert.doesNotMatch(read('cli-env'), /DOCKER_HOST/);
  });
});

describe('commands on this machine for a Docker service', () => {
  let previousGlobalDir: string | undefined;
  beforeEach(() => {
    previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
    process.env.PORTLER_GLOBAL_DIR = path.join(dir, 'global');
  });
  afterEach(() => {
    if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
    else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
  });

  const yaml = [
    'services:',
    '  db:',
    '    image: example/db:1',
    '    env: {PATH: /app/bin, HOME: /data, DOCKER_HOST: "tcp://dind:2375", XDG_CONFIG_HOME: /cfg, DB_NAME: app}',
    '  local:',
    '    command: x',
    '    env: {PATH: /local/bin, DB_NAME: app}',
    '',
  ].join('\n');

  it('keep this machine\'s PATH, HOME and DOCKER_HOST, while the container gets its own', async () => {
    fs.writeFileSync(path.join(dir, 'portler.yml'), yaml);
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const platformEnv = { PATH: '/host/bin', HOME: '/host/home', XDG_CONFIG_HOME: '/host/cfg', SHELL_ONLY: 's' };
    const build = (name: string, viewer?: 'host') => buildServiceEnv(config, config.services[name]!, {}, {}, {}, { platformEnv, ...(viewer ? { viewer } : {}) }).env;

    const container = build('db');
    assert.deepEqual([container.PATH, container.HOME, container.DOCKER_HOST, container.XDG_CONFIG_HOME, container.DB_NAME], ['/app/bin', '/data', 'tcp://dind:2375', '/cfg', 'app']);

    const host = build('db', 'host');
    assert.deepEqual([host.PATH, host.HOME, host.XDG_CONFIG_HOME, host.DB_NAME, host.SHELL_ONLY], ['/host/bin', '/host/home', '/host/cfg', 'app', 's']);
    assert.equal(Object.hasOwn(host, 'DOCKER_HOST'), false, 'this machine has none');

    assert.equal(build('local', 'host').PATH, '/local/bin', 'a service that runs on this machine keeps the PATH its env gives it');

    const fromFile = buildServiceEnv(config, config.services.db!, { DOCKER_HOST: 'ssh://buildbox', HOME: '/file/home' }, {}, {}, { platformEnv, viewer: 'host' }).env;
    assert.deepEqual([fromFile.DOCKER_HOST, fromFile.HOME, fromFile.PATH], ['ssh://buildbox', '/file/home', '/host/bin'], 'a use_env file is this machine\'s own too');
  });

  it('runs "portler run <docker service>" with this machine\'s HOME', () => {
    fs.writeFileSync(path.join(dir, 'portler.yml'), yaml);
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, 'run', 'db', '--', 'sh', '-c', 'echo "$HOME|${DOCKER_HOST-none}|$DB_NAME"'], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, HOME: home, PORTLER_GLOBAL_DIR: path.join(dir, 'global'), PORTLER_NO_UPDATE_CHECK: '1', DOCKER_HOST: undefined } as NodeJS.ProcessEnv,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split('\n').at(-1), `${home}|none|app`);
  });
});
