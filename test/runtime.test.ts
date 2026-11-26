/** `runtime:`, the image built from it, `end_of_life` and `portler check`. mise is a fake shell script on PATH. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { endOfLifeWarnings, validateDockerMode } from '../src/cli/services.ts';
import { applyImageOverrides, configForRunMode, loadConfig } from '../src/config/index.ts';
import { applyProduction } from '../src/config/production.ts';
import { dockerShellCommand } from '../src/process/docker.ts';
import { applyRuntime, dockerfileIgnorePath, generatedDockerfilePath, renderDockerfile, renderDockerignore, writeGeneratedDockerfiles } from '../src/runtime/index.ts';

const cli = path.resolve(import.meta.dirname, '../bin/portler.ts');
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const task of cleanup.splice(0)) await task();
});

async function project(yaml: string[], files: Record<string, string> = {}): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-runtime-')));
  cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'portler.yml'), [...yaml, ''].join('\n'));
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  }
  return dir;
}

// A `mise` that "installs" a tool by creating <store>/<tool@version>/bin/tool-version, a script printing the entry.
// Unknown tools (`nosuchtool@…`) fail the install, and like mise, the other entries of that call are still installed.
async function fakeMise(dir: string, audit = '{"vulnerabilities":[],"unchecked":[]}', auditExit = 0): Promise<{ bin: string; calls: () => Promise<string[]> }> {
  const bin = path.join(dir, 'fake-bin');
  const store = path.join(dir, 'mise-store');
  const log = path.join(dir, 'mise-calls.log');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(
    path.join(bin, 'mise'),
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${log}'`,
      '[ "$1" = "--no-config" ] || { echo "mise ERROR expected --no-config first" >&2; exit 2; }',
      'shift',
      'command=$1',
      'shift',
      'case "$command" in',
      '  where)',
      `    [ -d '${store}'/"$1" ] && { echo '${store}'/"$1"; exit 0; }`,
      '    echo "mise ERROR $1 not installed" >&2; exit 1 ;;',
      '  install)',
      '    status=0',
      '    for tool in "$@"; do',
      '      case "$tool" in nosuchtool@*) echo "mise ERROR nosuchtool not found" >&2; status=1; continue ;; esac',
      `      mkdir -p '${store}'/"$tool"/bin`,
      `      printf '#!/bin/sh\\necho %s\\n' "$tool" > '${store}'/"$tool"/bin/tool-version`,
      `      chmod +x '${store}'/"$tool"/bin/tool-version`,
      '      echo "mise installed $tool" >&2',
      '    done',
      '    exit $status ;;',
      '  env)',
      '    format=$1',
      '    shift',
      '    if [ "$format" = "--paths" ]; then',
      `      for tool in "$@"; do echo '${store}'/"$tool"/bin; done`,
      '    else',
      `      printf '{"PATH":"/ignored:%s","TOOL_HOME":"/tools/%s"}\\n' "$PATH" "$1"`,
      '    fi ;;',
      '  audit)',
      `    printf '%s\\n' '${audit}'`,
      `    exit ${auditExit} ;;`,
      '  *) echo "mise ERROR unexpected command $command" >&2; exit 2 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return { bin, calls: async () => (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean) };
}

function portler(projectDir: string, args: string[], pathDirs: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd: projectDir,
    env: { PATH: [...pathDirs, '/usr/bin', '/bin'].join(path.delimiter), PORTLER_GLOBAL_DIR: path.join(projectDir, '.global'), HOME: projectDir },
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('runtime: in portler.yml', () => {
  it('reads one entry or a list, and adds a service\'s entries to the top-level ones', async () => {
    const dir = await project([
      'runtime: [node@24, pnpm@10]',
      'services:',
      '  api:',
      '    command: node server.js',
      '  worker:',
      '    runtime: [python@3.10, node@22]',
      '    command: python worker.py',
    ]);
    const config = await loadConfig(dir);
    assert.deepEqual(config.runtime, ['node@24', 'pnpm@10']);
    assert.deepEqual(config.services.api!.runtime, ['node@24', 'pnpm@10']);
    assert.deepEqual(config.services.worker!.runtime, ['pnpm@10', 'python@3.10', 'node@22'], 'a service entry replaces the top-level one for that tool');

    const single = await loadConfig(await project(['services:', '  api:', '    runtime: "npm:@antfu/ni@0.23"', '    command: ni']));
    assert.deepEqual(single.services.api!.runtime, ['npm:@antfu/ni@0.23']);
    assert.equal(single.runtime, undefined);
    const selector = await loadConfig(await project(['services:', '  api:', '    runtime: node@lts/jod', '    command: node x']));
    assert.deepEqual(selector.services.api!.runtime, ['node@lts/jod'], 'mise version selectors pass through');
  });

  it('refuses an entry without a version, with unsafe characters, or listed twice', async () => {
    const load = async (runtime: string) => loadConfig(await project(['services:', '  api:', `    runtime: ${runtime}`, '    command: x']));
    await assert.rejects(load('node'), /services\.api\.runtime: "node" needs a version, such as "node@24"\. Portler does not pick one\./);
    await assert.rejects(load('"node@24; rm -rf /"'), /is not a tool@version entry/);
    await assert.rejects(load('"--yes@1"'), /is not a tool@version entry/);
    await assert.rejects(load('[node@24, node@22]'), /lists "node" twice/);
    await assert.rejects(load('24'), /must be a tool with its version, such as node@24/);
    await assert.rejects(loadConfig(await project(['runtime: { node: 24 }', 'services:', '  api:', '    command: x'])), /^Error: runtime must be a tool with its version/);
  });

  it('puts the tools first on PATH and lets their other variables replace the env\'s', () => {
    assert.deepEqual(applyRuntime({ PATH: '/usr/bin', GOROOT: '/old', KEEP: '1' }, { paths: ['/m/node/bin', '/m/go/bin'], env: { GOROOT: '/m/go' } }), {
      PATH: `/m/node/bin${path.delimiter}/m/go/bin${path.delimiter}/usr/bin`,
      GOROOT: '/m/go',
      KEEP: '1',
    });
    assert.deepEqual(applyRuntime({}, { paths: ['/m/bin'], env: {} }), { PATH: '/m/bin' });
    const env = { PATH: '/usr/bin' };
    assert.equal(applyRuntime(env, undefined), env);
  });
});

describe('runtime: commands on this machine', () => {
  const YAML = [
    'runtime: node@24',
    'services:',
    '  api:',
    '    command: tool-version',
    '  legacy:',
    '    runtime: node@22',
    '    command: tool-version',
    'tasks:',
    '  root: tool-version && echo home=$TOOL_HOME',
    '  legacy-version:',
    '    run: tool-version',
    '    service: legacy',
  ];

  it('installs a missing tool once and runs tasks with each owner\'s tools', async () => {
    const dir = await project(YAML);
    const mise = await fakeMise(dir);

    const first = portler(dir, ['run', 'root'], [mise.bin]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stderr, /\[portler\] runtime: installing node@24 with mise/);
    assert.equal(first.stdout, 'node@24\nhome=/tools/node@24\n', 'stdout carries only the task\'s output');
    assert.match(first.stdout, /^node@24$/m, 'the task found the tool mise installed');
    assert.match(first.stdout, /^home=\/tools\/node@24$/m, 'variables other than PATH are passed on');
    assert.match(first.stderr, /\[runtime\] mise installed node@24/, 'the download output is shown');

    const second = portler(dir, ['run', 'root'], [mise.bin]);
    assert.equal(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /installing/, 'an installed tool is not installed again');

    const legacy = portler(dir, ['run', 'legacy-version'], [mise.bin]);
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.match(legacy.stdout, /^node@22$/m, 'the service entry replaced the top-level one');

    assert.ok((await mise.calls()).every((call) => call.startsWith('--no-config ')), 'no mise config file is ever read');
  });

  it('runs a service started with "portler start" with its tools', async () => {
    const dir = await project(YAML);
    const mise = await fakeMise(dir);
    const result = portler(dir, ['start', 'legacy', '--drain-ms', '100'], [mise.bin]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^node@22$/m);
  });

  it('runs setup steps with the top-level tools and each service\'s own', async () => {
    const dir = await project([
      'runtime: node@24',
      'setup: tool-version',
      'services:',
      '  api:',
      '    runtime: node@22',
      '    command: "true"',
      '    setup: tool-version',
    ]);
    const mise = await fakeMise(dir);
    const result = portler(dir, ['setup'], [mise.bin]);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split('\n');
    assert.ok(lines.indexOf('node@24') > lines.indexOf('[portler] setup project: tool-version'), result.stdout);
    assert.ok(lines.indexOf('node@22') > lines.indexOf('[portler] setup service:api: tool-version'), result.stdout);
  });

  it('starts a local service, its setup steps and its healthcheck command with the tools', { timeout: 30_000 }, async () => {
    const dir = await project([
      'services:',
      '  api:',
      '    runtime: node@22',
      '    command: tool-version > started.txt && exec sleep 30',
      '    setup: tool-version > setup.txt',
      '    healthcheck:',
      '      command: tool-version > check.txt',
    ]);
    const mise = await fakeMise(dir);
    cleanup.unshift(async () => void portler(dir, ['down'], [mise.bin]));
    const up = portler(dir, ['up', '-d'], [mise.bin]);
    assert.equal(up.status, 0, up.stdout + up.stderr);
    for (const file of ['setup.txt', 'started.txt', 'check.txt']) {
      assert.equal(await fs.readFile(path.join(dir, file), 'utf8'), 'node@22\n', file);
    }
  });

  it('names the service and mise\'s reason when a tool cannot be installed', async () => {
    const dir = await project(['services:', '  api:', '    runtime: [node@24, nosuchtool@1]', '    command: x', 'tasks:', '  t:', '    run: "true"', '    service: api']);
    const mise = await fakeMise(dir);
    const result = portler(dir, ['run', 't'], [mise.bin]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /error: service "api": mise could not install nosuchtool@1 \(nosuchtool@1 not installed\)/);
    assert.doesNotMatch(result.stderr, /node@24 \(/, 'the entry that did install is not blamed');
  });

  it('says how to get mise when it is not installed', async () => {
    const dir = await project(YAML);
    const result = portler(dir, ['run', 'root'], []);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /error: the project: runtime node@24 is installed by mise, but "mise" was not found on PATH\. Install mise \(https:\/\/mise\.jdx\.dev\/installing-mise\.html\)/);
  });

  it('never calls mise for a project without runtime', async () => {
    const dir = await project(['services:', '  api:', '    command: x', 'tasks:', '  t: echo plain']);
    const mise = await fakeMise(dir);
    const result = portler(dir, ['run', 't'], [mise.bin]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(await mise.calls(), []);
  });
});

describe('runtime: the image Docker and Kubernetes mode build', () => {
  const YAML = [
    'runtime: node@24',
    'use_env: [.env, config/local.env, "env/[dev].env", ..secrets/.env, "#notes.env", ../outside.env]',
    'setup:',
    '  - run: pnpm install',
    '    if_missing: node_modules',
    'prod:',
    '  setup: pnpm install --frozen-lockfile',
    'services:',
    '  api:',
    '    cwd: apps/api',
    '    runtime: pnpm@10',
    '    command: pnpm dev',
    '    port: 4000',
    '    setup:',
    '      - pnpm generate',
    '      - run: echo "it\'s $HOME"',
    '        if_missing: dist/out put',
    '      - run: touch /tmp/marker',
    '        if_missing: /tmp/marker',
    '    prod:',
    '      command: pnpm start',
    '  web:',
    '    command: pnpm dev',
    '    docker:',
    '      image: example/web',
    '  db:',
    '    image: postgres:18-alpine',
    '  tool:',
    '    runtime: node@24',
  ];

  it('gives a service with runtime and no Docker config a generated build, in Docker and Kubernetes mode only', async () => {
    const dir = await project(YAML, { 'apps/api/x': '' });
    const raw = await loadConfig(dir);
    assert.equal(raw.services.api!.docker, undefined, 'plain up runs it as a process');

    for (const mode of ['docker', 'k8s'] as const) {
      const config = configForRunMode(raw, mode);
      const docker = config.services.api!.docker!;
      assert.deepEqual(docker.build, { context: '.', dockerfile: generatedDockerfilePath(dir, 'api'), args: {}, generated: true });
      assert.equal(docker.command, 'pnpm dev');
      assert.equal(docker.fromRuntime, true);
      assert.equal(config.services.web!.docker!.image, 'example/web', 'a docker: block wins');
      assert.equal(config.services.web!.docker!.build, undefined);
      assert.equal(config.services.db!.docker!.build, undefined);
      assert.equal(config.services.tool!.docker, undefined, 'nothing to run without a command');
    }

    const prod = applyProduction(configForRunMode(raw, 'docker'), true);
    assert.equal(prod.services.api!.docker!.command, 'pnpm start', 'prod.command reaches the generated container');
  });

  it('builds an image for a service whose only command is prod.command, and refuses it outside --prod', async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@24', '    prod:', '      command: node server.js']);
    const docker = configForRunMode(await loadConfig(dir), 'docker');
    assert.throws(() => validateDockerMode(docker, ['api']), /service "api" has a runtime but no command/);
    const prod = applyProduction(docker, true);
    validateDockerMode(prod, ['api']);
    assert.equal(prod.services.api!.docker!.command, 'node server.js');
  });

  it('writes a Dockerfile with the tools, the project and the setup steps', async () => {
    const dir = await project(YAML, { 'apps/api/x': '' });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const lines = renderDockerfile(config, config.services.api!).split('\n');
    const activate = (tools: string) => `mise --no-config env --shell bash ${tools} > /etc/profile.d/portler-runtime.sh`;
    const body = lines.slice(lines.indexOf('ENV MISE_DATA_DIR=/mise MISE_CACHE_DIR=/mise/cache') + 1);
    assert.deepEqual(body, [
      `RUN mise --no-config install node@24 pnpm@10 && ${activate('node@24')}`,
      'WORKDIR /app',
      'COPY . .',
      'RUN ["sh","-lc","if [ ! -e \'node_modules\' ]; then\\npnpm install\\nfi"]',
      `RUN ${activate('node@24 pnpm@10')}`,
      'WORKDIR /app/apps/api',
      'RUN ["sh","-lc","pnpm generate"]',
      `RUN ["sh","-lc","if [ ! -e 'dist/out put' ]; then\\necho \\"it's $HOME\\"\\nfi"]`,
      'RUN ["sh","-lc","if [ ! -e \'/tmp/marker\' ]; then\\ntouch /tmp/marker\\nfi"]',
      '',
    ]);

    const prod = applyProduction(config, true);
    assert.ok(renderDockerfile(prod, prod.services.api!).includes('RUN ["sh","-lc","pnpm install --frozen-lockfile"]'), 'prod.setup replaces setup in the image too');
  });

  it('installs the tools once when top-level setup and the service use the same, or there is no top-level setup', async () => {
    const same = configForRunMode(await loadConfig(await project(['runtime: node@24', 'setup: npm ci', 'services:', '  api:', '    command: node x'])), 'docker');
    const none = configForRunMode(await loadConfig(await project(['runtime: node@24', 'services:', '  api:', '    runtime: node@22', '    command: node x'])), 'docker');
    const untooled = configForRunMode(await loadConfig(await project(['setup: make prepare', 'services:', '  api:', '    runtime: node@22', '    command: node x'])), 'docker');
    const installs = (text: string) => text.split('\n').filter((line) => line.startsWith('RUN mise ')).map((line) => line.split(' && ')[0]);
    assert.deepEqual(installs(renderDockerfile(same, same.services.api!)), ['RUN mise --no-config install node@24']);
    assert.deepEqual(installs(renderDockerfile(none, none.services.api!)), ['RUN mise --no-config install node@22']);
    const lines = renderDockerfile(untooled, untooled.services.api!).split('\n');
    const prepare = lines.indexOf('RUN ["sh","-lc","make prepare"]');
    assert.ok(lines.indexOf('RUN mise --no-config install node@22') < lines.indexOf('COPY . .'), 'every install comes before the project is copied');
    assert.ok(prepare < lines.findIndex((line) => line.includes('env --shell bash node@22')), 'a top-level step without top-level tools runs before the service\'s are put on PATH');
  });

  it('keeps what setup creates, the env files and Portler\'s state out of the image', async () => {
    const dir = await project(YAML, { 'apps/api/x': '' });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const own = ['.git', '.portler', '**/node_modules', 'node_modules', 'apps/api/dist/out put', '.env', 'config/local.env', 'env/\\[dev\\].env', '..secrets/.env', '\\#notes.env'];
    const env = ['**/.env', '**/.env.*', '!**/.env.example'];
    const plain = renderDockerignore(config, config.services.api!, undefined).split('\n');
    assert.deepEqual(plain.filter((line) => !line.startsWith('#')), [...env, ...own, '']);
    const merged = renderDockerignore(config, config.services.api!, 'vendor\n!.env.production\n\n').split('\n');
    assert.deepEqual(merged.filter((line) => !line.startsWith('#')), [...env, '', 'vendor', '!.env.production', '', ...own, '']);
    assert.ok(merged.indexOf('!**/.env.example') < merged.indexOf('vendor'), 'the project\'s own lines win over the env defaults');
    assert.ok(merged.indexOf('!.env.production') < merged.indexOf('.env'), 'a use_env file stays out whatever the project re-includes');
  });

  it('writes both files only for services with a generated build', async () => {
    const dir = await project(YAML, { 'apps/api/x': '', '.dockerignore': 'tmp\n' });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    await writeGeneratedDockerfiles(config, ['api', 'web', 'db']);
    assert.deepEqual((await fs.readdir(path.join(dir, '.portler', 'build'))).sort(), ['api.Dockerfile', 'api.Dockerfile.dockerignore']);
    assert.match(await fs.readFile(dockerfileIgnorePath(dir, 'api'), 'utf8'), /\n\ntmp\n\n# Added by Portler/);
    assert.equal(await fs.readFile(generatedDockerfilePath(dir, 'api'), 'utf8'), renderDockerfile(config, config.services.api!));
  });

  it('starts the container without building in the service\'s own shell', async () => {
    const dir = await project(YAML, { 'apps/api/x': '' });
    const config = configForRunMode(await loadConfig(dir), 'docker');
    const command = dockerShellCommand(config, config.services.api!, {}, new Set(), undefined, {});
    assert.doesNotMatch(command, /docker build/, 'up builds a generated image before the service starts');
    assert.match(command, /sh -lc 'pnpm dev'$/);
  });

  it('builds the image before "up docker" starts the service, and runs only top-level setup here', { timeout: 30_000 }, async () => {
    const dir = await project([
      'runtime: node@24',
      'setup: tool-version > root-setup.txt',
      'services:',
      '  api:',
      '    command: node server.js',
      '    setup: echo on-host > service-setup.txt',
    ]);
    const mise = await fakeMise(dir);
    // A `docker` that owns the project network, has no containers, and runs one as a sleep.
    const log = path.join(dir, 'docker-calls.log');
    await fs.writeFile(
      path.join(mise.bin, 'docker'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> '${log}'`,
        'case "$1" in',
        '  build) exit 0 ;;',
        `  network) echo '${dir}' ;;`,
        '  run) exec sleep 30 ;;',
        '  *) echo "Error: No such object" >&2; exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    cleanup.unshift(async () => void portler(dir, ['down'], [mise.bin]));

    const up = portler(dir, ['up', 'docker', '-d'], [mise.bin]);
    assert.equal(up.status, 0, up.stdout + up.stderr);
    // The detached service shell reaches `docker run` after `up -d` has returned.
    let calls: string[] = [];
    for (let attempt = 0; attempt < 100 && !calls.some((call) => call.startsWith('run ')); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      calls = (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean);
    }
    const image = configForRunMode(await loadConfig(dir), 'docker').services.api!.docker!.image;
    assert.equal(calls[0], `build -t ${image} -f ${generatedDockerfilePath(dir, 'api')} ${dir}`, 'the build is the first docker call');
    assert.equal(calls.filter((call) => call.startsWith('build ')).length, 1, 'the service shell does not build again');
    assert.ok(calls.some((call) => call.startsWith('run ') && call.endsWith(`${image} sh -lc node server.js`)), calls.join('\n'));
    assert.match(await fs.readFile(generatedDockerfilePath(dir, 'api'), 'utf8'), /RUN \["sh","-lc","echo on-host > service-setup\.txt"\]/);
    assert.equal(await fs.readFile(path.join(dir, 'root-setup.txt'), 'utf8'), 'node@24\n', 'top-level setup runs on this machine with the top-level tools');
    await assert.rejects(fs.access(path.join(dir, 'service-setup.txt')), 'the service\'s setup runs in the image, not here');
    const order = up.stdout.split('\n');
    assert.ok(order.findIndex((line) => line.includes('building image')) < order.findIndex((line) => line.includes('setup project')), up.stdout);
  });

  it('still marks a pinned image as built from runtime, and writes no Dockerfile for it', async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@24', '    command: node x', '    setup: echo on-host']);
    const pinned = applyImageOverrides(configForRunMode(await loadConfig(dir), 'docker'), { api: 'ghcr.io/org/api@sha256:abc' });
    assert.equal(pinned.services.api!.docker!.build, undefined, 'nothing is built');
    assert.equal(pinned.services.api!.docker!.fromRuntime, true);
    await writeGeneratedDockerfiles(pinned, ['api']);
    await assert.rejects(fs.access(path.join(dir, '.portler', 'build')), 'no Dockerfile is written for a pinned image');
  });

  it('refuses a cwd outside the project, which the image cannot hold', async () => {
    const dir = await project(['services:', '  api:', '    cwd: ../elsewhere', '    runtime: node@24', '    command: node x']);
    const config = configForRunMode(await loadConfig(dir), 'docker');
    assert.throws(() => validateDockerMode(config, ['api']), /service "api": cwd "\.\.\/elsewhere" is outside the project, so Portler cannot build its image from runtime:/);
  });

  it('points a service with neither Docker config nor runtime at both options', async () => {
    const dir = await project(['services:', '  api:', '    command: node x', '  tool:', '    runtime: node@24']);
    const config = configForRunMode(await loadConfig(dir), 'docker');
    assert.throws(() => validateDockerMode(config, ['api']), /has no Docker config\. Add image, build, dockerfile, or docker: \{\.\.\.\}, or a runtime: so Portler builds the image/);
    assert.throws(() => validateDockerMode(config, ['tool']), /service "tool" has a runtime but no command, so there is nothing to run in an image built from it/);
  });

  it('leaves a generated service\'s setup steps to the image build in "setup docker"', async () => {
    const dir = await project(['runtime: node@24', 'setup: tool-version', 'services:', '  api:', '    command: node x', '    setup: echo on-host']);
    const mise = await fakeMise(dir);
    const result = portler(dir, ['setup', 'docker'], [mise.bin]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[portler\] setup service:api: runs in the image build of "portler up docker"/);
    assert.doesNotMatch(result.stdout, /^on-host$/m);
    assert.match(result.stdout, /^node@24$/m, 'top-level setup still runs here, with the top-level tools');
  });
});

describe('end_of_life', () => {
  it('comes with a preset version and warns after the date, the last day with fixes', async () => {
    const dir = await project(['services:', '  old:', '    use: postgres@14', '  new:', '    use: postgres@18', '  cache:', '    use: redis@8']);
    const config = await loadConfig(dir);
    assert.deepEqual(config.services.old!.endOfLife, { use: 'postgres@14', date: '2026-11-12' });
    assert.equal(config.services.cache!.endOfLife, undefined);
    assert.deepEqual(endOfLifeWarnings(config, ['old', 'new', 'cache'], '2026-11-12'), []);
    assert.deepEqual(endOfLifeWarnings(config, ['old', 'new', 'cache'], '2026-11-13'), [
      'service "old": postgres@14 gets no more fixes since 2026-11-12 (end of life). Move to a newer version when you can.',
    ]);
    assert.deepEqual(endOfLifeWarnings(config, ['new'], '2026-11-13'), [], 'only the selected services are named');
  });

  it('can be set, moved or turned off by the service', async () => {
    const dir = await project([
      'services:',
      '  own:',
      '    image: example/db:1',
      '    end_of_life: 2020-01-31',
      '  moved:',
      '    use: postgres@14',
      '    end_of_life: 2031-01-01',
      '  off:',
      '    use: postgres@14',
      '    end_of_life: ~',
      '  other-image:',
      '    use: postgres@14',
      '    image: pgvector/pgvector:pg18',
      '  built:',
      '    use: postgres@14',
      '    dockerfile: db/Dockerfile',
      '  other-image-dated:',
      '    use: postgres@18',
      '    image: postgres:13-alpine',
      '    end_of_life: 2025-11-13',
    ]);
    const config = await loadConfig(dir);
    assert.deepEqual(endOfLifeWarnings(config, ['own', 'moved', 'off'], '2026-12-01'), ['service "own": its end_of_life date 2020-01-31 has passed.']);
    assert.equal(config.services.off!.endOfLife, undefined);
    assert.equal(config.services['other-image']!.endOfLife, undefined, 'the preset\'s date is about the preset\'s image');
    assert.equal(config.services.built!.endOfLife, undefined);
    assert.deepEqual(config.services['other-image-dated']!.endOfLife, { date: '2025-11-13' }, 'and is not named after the preset version');
    await assert.rejects(loadConfig(await project(['services:', '  db:', '    image: x', '    end_of_life: next year'])), /services\.db\.end_of_life must be a date such as 2026-11-12/);
    await assert.rejects(loadConfig(await project(['services:', '  db:', '    image: x', '    end_of_life: 2026-13-45'])), /must be a date/);
    await assert.rejects(loadConfig(await project(['services:', '  db:', '    image: x', '    end_of_life: 2025-02-31'])), /must be a date/);
  });
});

describe('portler check', () => {
  const YAML = ['runtime: node@24', 'services:', '  api:', '    runtime: jq@1.7', '    command: x', '  db:', '    use: postgres@18'];

  it('exits 0 when no entry has an advisory and no date has passed', async () => {
    const dir = await project(YAML);
    const mise = await fakeMise(dir);
    const result = portler(dir, ['check'], [mise.bin]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /node@24 {2}no known advisories/);
    assert.match(result.stdout, /jq@1\.7 {2}no known advisories/);
    assert.match(result.stdout, /db {2}postgres@18 {2}gets fixes until 2030-11-14/);
    assert.match(result.stdout, /Not checked: Docker images/);
    assert.deepEqual(await mise.calls(), ['--no-config audit --json node@24', '--no-config audit --json jq@1.7'], 'one lookup per entry');
  });

  it('exits 1 and lists the advisories mise reports', async () => {
    const dir = await project(['services:', '  api:', '    runtime: node@20.0.0', '    command: x']);
    const advisories = Array.from({ length: 12 }, (_, index) => ({
      tool: 'node', version: '20.0.0', id: `CVE-2023-${index}`, severity: index === 0 ? 'high' : null, summary: 's', fixed: index === 0 ? ['20.3.1'] : [], url: `https://osv.dev/vulnerability/CVE-2023-${index}`,
    }));
    const mise = await fakeMise(dir, JSON.stringify({ vulnerabilities: advisories, unchecked: [] }), 1);
    const result = portler(dir, ['check'], [mise.bin]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /node@20\.0\.0 {2}12 advisories for 20\.0\.0/);
    assert.match(result.stdout, /CVE-2023-0 {2}high {2}fixed in 20\.3\.1 {2}https:\/\/osv\.dev\/vulnerability\/CVE-2023-0/);
    assert.match(result.stdout, /CVE-2023-1 {2}severity unknown {2}no fixed version listed/);
    assert.match(result.stdout, /and 2 more: mise audit node@20\.0\.0/);
  });

  it('exits 1 for a passed end-of-life date and for anything it could not check', async () => {
    const passed = await project(['services:', '  db:', '    use: mysql@8.0']);
    const eol = portler(passed, ['check'], []);
    assert.equal(eol.status, 1);
    assert.match(eol.stdout, /none: portler\.yml has no runtime entries/);
    assert.match(eol.stdout, /db {2}mysql@8\.0 {2}no more fixes since 2026-04-20/);

    const today = new Date().toISOString().slice(0, 10);
    const lastDay = portler(await project(['services:', '  db:', '    image: x', `    end_of_life: ${today}`]), ['check'], []);
    assert.equal(lastDay.status, 0, 'fixes still come on the date itself');
    assert.match(lastDay.stdout, new RegExp(`gets fixes until ${today}`));

    const dir = await project(YAML);
    const noMise = portler(dir, ['check'], []);
    assert.equal(noMise.status, 1, 'a check that did not happen is not a pass');
    assert.match(noMise.stdout, /node@24 {2}not checked: runtime node@24 is installed by mise, but "mise" was not found/);

    const unchecked = await fakeMise(dir, '{"vulnerabilities":[],"unchecked":[{"tool":"jq","version":"1.7"}]}');
    const result = portler(dir, ['check'], [unchecked.bin]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /not checked: mise has no advisory source for this tool/);

    const unresolved = await fakeMise(await project(YAML), '{"vulnerabilities":[],"unchecked":[]}', 1);
    const unknown = portler(dir, ['check'], [unresolved.bin]);
    assert.equal(unknown.status, 1, 'mise exits 1 with empty lists for an entry it cannot resolve');
    assert.match(unknown.stdout, /node@24 {2}not checked: mise audit failed \(exit 1\)/);
    assert.doesNotMatch(unknown.stdout, /no known advisories/);

    const broken = await fakeMise(await project(YAML), 'mise ERROR network down', 1);
    const failed = portler(dir, ['check'], [broken.bin]);
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /not checked: mise audit failed \(exit 1\)/);
  });

  it('takes no service names', async () => {
    const dir = await project(YAML);
    const result = portler(dir, ['check', 'api'], []);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /check does not accept positional arguments/);
  });
});
