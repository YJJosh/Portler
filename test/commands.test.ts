/** Real CLI command functions against a temp project; none start services or touch Docker or a cluster. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { parseArgs } from '../src/cli/args.ts';
import { main } from '../src/cli/index.ts';
import { commandClean } from '../src/cli/commands/clean.ts';
import { combineMountedSets, commandRestart, legacyMountCandidates, planRestart } from '../src/cli/commands/restart.ts';
import { configForRunMode, loadConfig } from '../src/config/index.ts';
import { commandDown } from '../src/cli/commands/down.ts';
import { commandUp } from '../src/cli/commands/up.ts';
import { readRegistry, writeRegistry } from '../src/ports/registry.ts';
import { pidInfoFor, readPids, runCopyPath, updatePids, writePids } from '../src/process/pids.ts';
import { pathExists } from '../src/util/fs.ts';
import { CorruptStateFileError } from '../src/util/json-file.ts';
import type { PidServiceInfo, ServiceConfig } from '../src/types/index.ts';

const CONFIG = ['services:', '  api:', '    command: node -e ""', '    port: 3000'].join('\n');

let projectDir: string;
let previousCwd: string;
let previousGlobalDir: string | undefined;
let globalDir: string;

beforeEach(async () => {
  previousCwd = process.cwd();
  previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;

  projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-cmd-')));
  globalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-global-'));
  process.env.PORTLER_GLOBAL_DIR = globalDir;

  await fs.writeFile(path.join(projectDir, 'portler.yml'), CONFIG, 'utf8');
  process.chdir(projectDir);
});

afterEach(async () => {
  process.chdir(previousCwd);
  if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;

  await fs.rm(projectDir, { recursive: true, force: true });
  await fs.rm(globalDir, { recursive: true, force: true });
});

async function seedPids(services: Record<string, Partial<PidServiceInfo>>): Promise<void> {
  const startedAt = new Date().toISOString();
  const entries = Object.fromEntries(Object.entries(services).map(([name, info]) => [name, { pid: process.pid, command: name, cwd: projectDir, startedAt, ...info }]));
  await writePids(projectDir, { version: 1, project: projectDir, startedAt, services: entries });
}

const writeConfig = (lines: string[]) => fs.writeFile(path.join(projectDir, 'portler.yml'), lines.join('\n'), 'utf8');

describe('CLI command contracts', () => {
  it('rejects flags and positional arguments a command would otherwise silently ignore', async () => {
    await assert.rejects(main(['ports', '--force']), /--force does not apply to "portler ports"/);
    await assert.rejects(main(['down', '--image', 'api=img']), /--image does not apply to "portler down"/);
    await assert.rejects(main(['run', 'api', '--volume-set', 'branch', '--', 'env']), /--volume-set does not apply to "portler run"/);
    await assert.rejects(main(['ps', '--tail', '5']), /--tail does not apply to "portler ps"/);
    await assert.rejects(main(['ports', 'api']), /ports does not accept positional arguments/);
    await assert.rejects(main(['init', 'extra']), /init does not accept positional arguments/);
    await assert.rejects(main(['volumes', 'list', '--force']), /--force only applies to "portler volumes remove"/);
    await assert.rejects(main(['up', '--json']), /--json does not apply to "portler up"/);
    await assert.rejects(main(['up', '--release', 'deploy.json']), /--release does not apply to "portler up"/);
    await assert.rejects(main(['compose', 'render', '--detach']), /--detach does not apply to "portler compose"/);
    await assert.rejects(main(['compose', 'render', '--namespace', 'prod']), /--namespace does not apply to "portler compose"/);
    await assert.rejects(main(['k8s', 'render', '--namespace', 'prod']), /--namespace only applies to "portler k8s render" with --prod or --release/);
    await assert.rejects(main(['compose', 'unknown']), /unknown compose subcommand/);
    await assert.rejects(main(['volumes', 'fork', 'a', 'b', '--json']), /--json only applies to "portler volumes list"/);
    await assert.rejects(commandClean(parseArgs(['--global', '--file', 'other.yml'], 'clean')), /--file does not apply/);
    await assert.rejects(commandClean(parseArgs(['api'], 'clean')), /clean does not accept service names/);
    await assert.rejects(commandUp(parseArgs(['k8s', '--volume-set', 'branch'], 'up')), /applies to Docker volumes/);
  });

  it('rejects --image for a service the command does not start', async () => {
    await fs.writeFile(
      path.join(projectDir, 'portler.yml'),
      ['services:', '  web:', '    image: example/web', '  api:', '    command: node -e ""', '    port: 3000', ''].join('\n'),
      'utf8',
    );

    // web is a Docker service, so only the scope is wrong.
    await assert.rejects(
      commandUp(parseArgs(['api', '--image', 'web=example/web@sha256:abc'], 'up')),
      /--image: service "web" is not started by this command/,
    );
    assert.equal(await pathExists(path.join(projectDir, '.portler', 'state.json')), false);
  });

  it('rejects duplicate Docker container names before allocating or starting anything', async () => {
    await fs.writeFile(
      path.join(projectDir, 'portler.yml'),
      [
        'services:',
        '  one:',
        '    image: example/one',
        '    container_name: shared',
        '  two:',
        '    image: example/two',
        '    container_name: shared',
        '',
      ].join('\n'),
      'utf8',
    );

    await assert.rejects(commandUp(parseArgs([], 'up')), /both use Docker container name "shared"/);
    assert.equal(await pathExists(path.join(projectDir, '.portler', 'state.json')), false);
  });
});

describe('up startup liveness', () => {
  it('fails when a member of an earlier level dies while a later level is still starting', async () => {
    // db passes its check, then dies while api is still coming up.
    await fs.writeFile(
      path.join(projectDir, 'db.js'),
      "require('net').createServer((s) => s.on('error', () => {})).listen(process.env.PORT, '127.0.0.1'); setTimeout(() => process.exit(1), 1500);\n",
      'utf8',
    );
    await fs.writeFile(
      path.join(projectDir, 'api.js'),
      "setTimeout(() => require('net').createServer((s) => s.on('error', () => {})).listen(process.env.PORT, '127.0.0.1'), 2500); setInterval(() => {}, 1000);\n",
      'utf8',
    );
    await fs.writeFile(
      path.join(projectDir, 'portler.yml'),
      [
        'services:',
        '  db:',
        '    command: node db.js',
        '    port: 3001',
        '    port_env: PORT',
        '  api:',
        '    command: node api.js',
        '    port: 3000',
        '    port_env: PORT',
        '    depends_on: [db]',
      ].join('\n'),
      'utf8',
    );
    await assert.rejects(
      commandUp(parseArgs(['-d'], 'up')),
      /service "db" exited \(exit code 1\) while the stack was still starting\. Check .*db\.log \(or "portler logs db"\) for the cause, then run the same command again/,
    );
    const pids = await readPids(projectDir);
    assert.ok(pids === null || !Object.hasOwn(pids.services, 'api'), 'the rollback stopped api');
  });

  it('sees a dependency the restart leaves running die while the restarted service starts', async () => {
    // `restart api` leaves a running db alone (skipRunning), so db is not a child of
    // this run; the scan sees it only through its recorded pid.
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      await fs.writeFile(
        path.join(projectDir, 'api.js'),
        "setTimeout(() => require('net').createServer((s) => s.on('error', () => {})).listen(process.env.PORT, '127.0.0.1'), 2000); setInterval(() => {}, 1000);\n",
        'utf8',
      );
      await fs.writeFile(
        path.join(projectDir, 'portler.yml'),
        [
          'services:',
          '  db:',
          '    command: node -e ""',
          '    port: 3001',
          '  api:',
          '    command: node api.js',
          '    port: 3000',
          '    port_env: PORT',
          '    depends_on: [db]',
        ].join('\n'),
        'utf8',
      );
      await seedPids({ db: { pid: sleeper.pid!, port: 3001 } });
      setTimeout(() => sleeper.kill(), 700);
      await assert.rejects(commandRestart(parseArgs(['api'], 'restart')), /service "db" exited while the stack was still starting/);
      const pids = await readPids(projectDir);
      assert.ok(!pids?.services.api, 'the rollback stopped api');
    } finally {
      sleeper.kill();
    }
  });
});

describe('restart', () => {
  it('rejects Kubernetes mode instead of silently running services locally', async () => {
    await assert.rejects(
      commandRestart(parseArgs(['k8s'], 'restart')),
      /restart does not support Kubernetes mode.*portler down k8s.*portler up k8s/s,
    );
  });

  it('replays --prod for a service started with it, and accepts --setup and --no-setup, so a plain restart reaches the stop step', async () => {
    // Live pid, no token: the stop step must refuse this entry, which proves the launch was accepted.
    await seedPids({ api: { command: 'test runner', port: 52345, prod: true, runMode: 'local' } });
    await assert.rejects(commandRestart(parseArgs(['api'], 'restart')), /restart could not stop/);
    await assert.rejects(commandRestart(parseArgs([], 'restart')), /restart could not stop/);
    for (const flags of [['--prod'], ['--no-setup'], ['--setup']]) {
      await assert.rejects(main(['restart', 'api', ...flags]), /restart could not stop/, flags.join(' '));
    }
  });

  it('refuses a mode change, an --image or a replayed mode that would leave a dependency or service wrong, before stopping anything', async () => {
    const staleApiKept = async (what: string) =>
      assert.ok((await readPids(projectDir))?.services.api, `${what}: the rejection came before the stop, so the stale api entry is still there`);
    // api is always a stale entry, which a restart that got as far as stopping would have pruned.
    // db is alive (this process stands in for it) and left running by `restart api`.
    await writeConfig(['services:', '  db:', '    command: node -e ""', '    port: 3001', '    docker:', '      image: node:22-alpine', '  api:', '    command: node -e ""', '    port: 3000', '    depends_on: [db]', '    docker:', '      image: node:22-alpine', '']);
    await seedPids({ db: { port: 52346, prod: false, runMode: 'local' }, api: { pid: 4_194_303, port: 52345, prod: false, runMode: 'local' } });
    await assert.rejects(commandRestart(parseArgs(['docker', 'api'], 'restart')), /db is running as a local process[^]*portler restart docker/);
    await assert.rejects(commandRestart(parseArgs(['api', '--prod'], 'restart')), /db is running in development mode[^]*portler restart --prod/);
    await staleApiKept('mode change');

    // A top-level `image:` service always runs in Docker, so its entry carries the container name.
    await writeConfig(['services:', '  db:', '    image: example/db', '  api:', '    command: node -e ""', '    port: 3000', '    depends_on: db', '']);
    await seedPids({ db: { dockerContainer: 'portler-test-db', runMode: 'local' }, api: { pid: 4_194_303, runMode: 'local' } });
    await assert.rejects(
      commandRestart(parseArgs(['api', '--image', 'db=example/db@sha256:abc'], 'restart')),
      /--image: service "db" is already running and this command leaves it running/,
    );
    await staleApiKept('--image');

    // api was started with `up docker` and its docker: block has since been removed.
    await writeConfig(['services:', '  api:', '    command: node -e ""', '    port: 3000', '']);
    await seedPids({ api: { pid: 4_194_303, port: 52345, dockerContainer: 'portler-test-api', runMode: 'docker' } });
    await assert.rejects(commandRestart(parseArgs(['api'], 'restart')), /service "api" has no Docker config/);
    await staleApiKept('replayed Docker mode');
    await assert.rejects(commandRestart(parseArgs([], 'restart')), /service "api" has no Docker config/);
    await staleApiKept('nameless replayed Docker mode');
  });

  it('does not mistake an Object.prototype member for a recorded service', async () => {
    // With no pids.json, `running` is an empty object, and `running.constructor` is still Object.
    await fs.writeFile(
      path.join(projectDir, 'portler.yml'),
      ['services:', '  constructor:', '    command: node -e ""', '    port: 3000'].join('\n'),
      'utf8',
    );
    // The guard passes and restart goes on to start the service, whose command exits at once.
    await assert.rejects(commandRestart(parseArgs(['constructor', '--prod'], 'restart')), (error: Error) => !/development mode/.test(error.message));
  });

  it('plans the launch from pids.json and lets flags override it', async () => {
    await fs.writeFile(
      path.join(projectDir, 'portler.yml'),
      ['services:', '  db:', '    command: node -e ""', '    port: 3001', '    docker:', '      image: example/db', '  api:', '    command: node -e ""', '    port: 3000', '    depends_on: [db]', '    docker:', '      image: example/api', ''].join('\n'),
      'utf8',
    );
    const rawConfig = await loadConfig(projectDir);
    const startedAt = new Date().toISOString();
    const base = { pid: process.pid, command: 'x', cwd: projectDir, startedAt };
    const running: Record<string, PidServiceInfo> = {
      db: { ...base, prod: true, runMode: 'docker', dockerContainer: 'c-db', image: 'example/db@sha256:aaa' },
      api: { ...base, prod: true, runMode: 'docker', dockerContainer: 'c-api', setup: false },
    };
    const live = new Set(['db', 'api']);
    const plan = (over: Partial<Parameters<typeof planRestart>[0]>) =>
      planRestart({
        rawConfig,
        running,
        runningNow: live,
        stopping: ['api'],
        involved: ['db', 'api'],
        starting: ['api'],
        requestedMode: 'local',
        modeExplicit: false,
        prod: undefined,
        setup: undefined,
        images: undefined,
        volumeSetGiven: false,
        ...over,
      });

    const replay = plan({});
    assert.deepEqual({ prod: replay.prod, mode: replay.mode, setup: replay.setup, images: replay.images }, { prod: true, mode: 'docker', setup: false, images: {} });
    assert.deepEqual(replay.replayed, ['--prod', 'docker', '--no-setup']);

    // restart everything: db ran its setup steps and api did not.
    assert.throws(() => plan({ stopping: ['db', 'api'], starting: ['db', 'api'] }), /db with its setup steps.*no one setup choice/s);
    // db is dead and comes back.
    assert.throws(() => plan({ runningNow: new Set(['api']), starting: ['db', 'api'] }), /no one setup choice/);
    const bothSkipped = { ...running, db: { ...running.db!, setup: false } };
    const all = plan({ running: bothSkipped, stopping: ['db', 'api'], starting: ['db', 'api'] });
    assert.deepEqual(all.images, { db: 'example/db@sha256:aaa' });
    assert.deepEqual(all.replayed, ['--prod', 'docker', '--image db=example/db@sha256:aaa', '--no-setup']);
    assert.equal(plan({ stopping: ['db', 'api'], starting: ['db', 'api'], setup: false }).setup, false);

    const over = plan({ stopping: ['db', 'api'], starting: ['db', 'api'], setup: true, images: { db: 'example/db@sha256:bbb' } });
    assert.deepEqual(over.images, { db: 'example/db@sha256:bbb' });
    assert.equal(over.setup, true);
    assert.deepEqual(over.replayed, ['--prod', 'docker']);

    assert.throws(() => plan({ modeExplicit: true }), /db is running in Docker mode/);
    const flip = plan({ stopping: ['db', 'api'], starting: ['db', 'api'], modeExplicit: true, setup: true });
    assert.equal(flip.mode, 'local');
    assert.deepEqual(flip.images, {});
    assert.deepEqual(flip.droppedPins, ['db']);

    const { runMode: _dropped, ...legacyDb } = running.db!;
    assert.equal(plan({ running: { ...running, db: legacyDb } }).mode, 'docker');
    // A legacy container of a service no longer in the config proves neither mode: plain `up`
    // runs a top-level image: in one too.
    const gone = { ...base, prod: false, dockerContainer: 'c-gone' };
    const nameless = { stopping: ['gone', 'api'], involved: ['gone', 'api'], starting: ['db', 'api'], runningNow: new Set(['gone', 'api']) };
    const alone = plan({ running: { gone }, stopping: ['gone'], involved: ['gone'], starting: ['db', 'api'], runningNow: new Set(['gone']) });
    assert.equal(alone.mode, 'local');
    assert.deepEqual(alone.replayed, []);
    assert.equal(plan({ running: { gone, api: { ...base, prod: false } }, ...nameless }).mode, 'local');
    assert.equal(plan({ running: { gone, api: { ...base, prod: false, dockerContainer: 'c-api' } }, ...nameless }).mode, 'docker');
    assert.throws(
      () => plan({ running: { gone: { ...base, prod: false }, api: { ...base, prod: false, dockerContainer: 'c-api' } }, ...nameless }),
      /api was started in Docker mode and gone as a local process/,
    );

    // Entries `up k8s` wrote record runMode or, in older ones, only the forward process.
    const forward = { ...base, command: 'portler __k8s-forward (kubectl port-forward service/x 1:2)' };
    const k8sStack = { db: { ...forward }, api: { ...forward, runMode: 'k8s' as const } };
    assert.throws(() => plan({ running: k8sStack }), /db, api were started with "portler up k8s".*portler down k8s/s);
    assert.throws(() => plan({ running: k8sStack, modeExplicit: true, requestedMode: 'docker', prod: true, setup: true }), /started with "portler up k8s"/);
    assert.throws(() => plan({ running: { ...running, db: forward } }), /^Error: db was started with "portler up k8s"/);

    const mixed = { ...running, api: { ...running.api!, prod: false } };
    assert.throws(() => plan({ running: mixed }), /no one mode to replay/);
    assert.equal(plan({ running: mixed, prod: true, stopping: ['db', 'api'], starting: ['db', 'api'], setup: true }).prod, true);

    const dev: Record<string, PidServiceInfo> = {
      db: { ...base, prod: false, runMode: 'local' },
      api: { ...base, prod: false, runMode: 'local' },
    };
    assert.throws(() => plan({ running: dev, prod: true }), /db is running in development mode/);
    assert.equal(plan({ running: dev, prod: true, stopping: ['db', 'api'], starting: ['db', 'api'] }).prod, true);
    // db's entry is dead: it is started again, not left running.
    assert.equal(plan({ running: dev, prod: true, runningNow: new Set(['api']), starting: ['db', 'api'] }).prod, true);
    // A local entry leaves nothing behind, so an explicit "docker" may switch it.
    assert.equal(plan({ running: { api: dev.api! }, runningNow: new Set(['api']), involved: ['api'], modeExplicit: true, requestedMode: 'docker' }).mode, 'docker');
  });

  it('replays the volume set the restarted containers were mounted from', async () => {
    await fs.writeFile(
      path.join(projectDir, 'portler.yml'),
      [
        'services:',
        '  db:',
        '    docker:',
        '      image: example/db',
        '      volumes:',
        '        - "@data:/var/lib/data"',
        '  cache:',
        '    docker:',
        '      image: example/cache',
        '      volumes:',
        '        - "@cache:/data"',
        '  api:',
        '    depends_on: [db]',
        '    docker:',
        '      image: example/api',
        '',
      ].join('\n'),
      'utf8',
    );
    const rawConfig = await loadConfig(projectDir);
    assert.equal(rawConfig.volumeSet, undefined, 'no set is given here');
    const startedAt = new Date().toISOString();
    const base = { pid: process.pid, command: 'x', cwd: projectDir, startedAt, runMode: 'docker' as const };
    const running: Record<string, PidServiceInfo> = {
      db: { ...base, dockerContainer: 'c-db', volumeSet: 'branch' },
      cache: { ...base, dockerContainer: 'c-cache', volumeSet: '' },
      api: { ...base, dockerContainer: 'c-api' },
    };
    const plan = (names: string[], over: Partial<Parameters<typeof planRestart>[0]> = {}) =>
      planRestart({
        rawConfig,
        running,
        runningNow: new Set(Object.keys(running)),
        stopping: names,
        involved: names,
        starting: names,
        requestedMode: 'local',
        modeExplicit: false,
        prod: undefined,
        setup: undefined,
        images: undefined,
        volumeSetGiven: false,
        ...over,
      });

    const db = plan(['db']);
    assert.equal(db.volumeSet, 'branch');
    assert.ok(db.replayed.includes('--volume-set branch'), db.replayed.join(', '));
    assert.equal(plan(['cache']).volumeSet, undefined);
    assert.equal(plan(['api']).volumeSet, undefined);
    assert.ok(!plan(['api']).replayed.some((item) => item.startsWith('--volume-set')));
    assert.equal(plan(['db', 'api']).volumeSet, 'branch');
    assert.throws(() => plan(['db', 'cache']), /db on volume set "branch" and cache on the base volumes/);
    const given = await loadConfig(projectDir, undefined, { volumeSet: 'other' });
    const chosen = plan(['db', 'cache'], { rawConfig: given, volumeSetGiven: true });
    assert.equal(chosen.volumeSet, 'other');
    assert.ok(!chosen.replayed.some((item) => item.startsWith('--volume-set')));
    // An entry from before volumeSet was recorded: what its container mounts decides.
    const { volumeSet: _set, ...legacyDb } = running.db!;
    void _set;
    const legacyRunning = { ...running, db: legacyDb };
    const fromMounts = plan(['db'], { running: legacyRunning, mountedVolumeSets: { db: 'branch' } });
    assert.equal(fromMounts.volumeSet, 'branch');
    assert.ok(fromMounts.replayed.includes('--volume-set branch'), fromMounts.replayed.join(', '));
    assert.equal(plan(['db'], { running: legacyRunning, mountedVolumeSets: { db: '' } }).volumeSet, undefined);
    assert.throws(
      () => plan(['db'], { running: legacyRunning, mountedVolumeSets: { db: null } }),
      /db was started by an older Portler.*--volume-set <name>.*portler down db/s,
    );
    // No mountedVolumeSets entry: its container mounts no managed volume.
    assert.equal(plan(['db'], { running: legacyRunning }).volumeSet, undefined);
    assert.equal(plan(['db'], { running: legacyRunning, mountedVolumeSets: { db: null }, rawConfig: given, volumeSetGiven: true }).volumeSet, 'other');
  });

  it("asks an older container's mounts only for the run mode it may have been started in, and combines the answers or refuses", () => {
    // A top-level image: (plain `up`) and a docker: override (`up docker`) that mount
    // different @ volumes at the same path.
    const service = {
      dependsOn: [],
      env: {},
      docker: { image: 'postgres:16', volumes: ['@seed:/data'], env: {} },
      dockerModeOverride: { image: 'postgres:16', volumes: ['@Data Store:/data/', './init:/init'], env: {} },
    } as unknown as ServiceConfig;
    const info = (runMode?: 'local' | 'docker' | 'k8s'): PidServiceInfo =>
      ({ pid: 1, command: 'docker run', cwd: '/', startedAt: '', dockerContainer: 'c', ...(runMode ? { runMode } : {}) }) as PidServiceInfo;
    const seed = [{ name: 'seed', destination: '/data' }];
    const store = [{ name: 'data-store', destination: '/data' }];
    assert.deepEqual(legacyMountCandidates(service, info('local')), [seed]);
    assert.deepEqual(legacyMountCandidates(service, info('docker')), [store]);
    assert.deepEqual(legacyMountCandidates(service, info('k8s')), []);
    // No runMode: either mode could have run the container.
    assert.deepEqual(legacyMountCandidates(service, info()), [seed, store]);
    assert.deepEqual(legacyMountCandidates({ ...service, docker: undefined } as ServiceConfig, info()), [store]);
    assert.deepEqual(legacyMountCandidates({ ...service, dockerModeOverride: undefined } as ServiceConfig, info()), [seed]);
    assert.deepEqual(legacyMountCandidates(undefined, info()), []);

    assert.equal(combineMountedSets([]), undefined);
    assert.equal(combineMountedSets([{ status: 'none' }, { status: 'none' }]), undefined);
    assert.equal(combineMountedSets([{ status: 'none' }, { status: 'set', set: 'branch' }]), 'branch');
    assert.equal(combineMountedSets([{ status: 'set', set: '' }, { status: 'none' }]), '');
    assert.equal(combineMountedSets([{ status: 'set', set: 'a' }, { status: 'set', set: 'a' }]), 'a');
    assert.equal(combineMountedSets([{ status: 'set', set: 'a' }, { status: 'set', set: 'b' }]), null, 'two sets cannot be told apart');
    assert.equal(combineMountedSets([{ status: 'unknown', reason: 'x' }, { status: 'set', set: 'a' }]), null, 'an unknown answer cannot be ruled out');
  });

  it('records the volume set for a container that mounts a managed volume', async () => {
    await fs.writeFile(
      path.join(projectDir, 'portler.yml'),
      ['services:', '  db:', '    docker:', '      image: example/db', '      volumes:', '        - "@data:/var/lib/data"', '  api:', '    docker:', '      image: example/api', ''].join('\n'),
      'utf8',
    );
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      const withSet = configForRunMode(await loadConfig(projectDir, undefined, { volumeSet: 'branch' }), 'docker');
      const db = await pidInfoFor(withSet, withSet.services.db!, child, undefined, { runMode: 'docker' });
      assert.equal(db.volumeSet, 'branch');
      assert.equal((await pidInfoFor(withSet, withSet.services.api!, child, undefined, { runMode: 'docker' })).volumeSet, undefined);
      // The base volumes are recorded as '': a missing field means an older Portler wrote the entry.
      const baseConfig = configForRunMode(await loadConfig(projectDir), 'docker');
      assert.equal((await pidInfoFor(baseConfig, baseConfig.services.db!, child, undefined, { runMode: 'docker' })).volumeSet, '');
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('clean', () => {
  it('reports a corrupt PID file with an actionable message, and recovers from it with --force', async () => {
    await fs.mkdir(path.join(projectDir, '.portler'), { recursive: true });
    await fs.writeFile(path.join(projectDir, '.portler', 'pids.json'), '{ truncated mid-writ', 'utf8');
    await assert.rejects(commandClean(parseArgs([], 'clean')), (error: unknown) => {
      assert.ok(error instanceof CorruptStateFileError);
      assert.match((error as Error).message, /portler clean --force/);
      return true;
    });

    assert.equal(await commandClean(parseArgs(['--force'], 'clean')), 0);
    assert.equal(await pathExists(path.join(projectDir, '.portler')), false, '.portler/ should be gone');
  });

  it('leaves .portler in place for --ports', async () => {
    await fs.mkdir(path.join(projectDir, '.portler'), { recursive: true });
    await fs.writeFile(path.join(projectDir, '.portler', 'state.json'), '{}', 'utf8');

    const exitCode = await commandClean(parseArgs(['--ports'], 'clean'));

    assert.equal(exitCode, 0);
    assert.equal(await pathExists(path.join(projectDir, '.portler')), true);
  });

  it('cleans stale PID entries before deleting the only resource bookkeeping', async () => {
    await seedPids({ old: { pid: 4_194_303 } });

    assert.equal(await commandClean(parseArgs([], 'clean')), 0);
    assert.equal(await pathExists(path.join(projectDir, '.portler')), false);
  });

  it('resets a corrupt global registry only with the explicit --global --force recovery', async () => {
    await fs.writeFile(path.join(globalDir, 'ports.json'), '{truncated', 'utf8');
    await assert.rejects(commandClean(parseArgs(['--global'], 'clean')), /--global --force/);

    assert.equal(await commandClean(parseArgs(['--global', '--force'], 'clean')), 0);
    assert.deepEqual(await readRegistry(), { version: 1, ports: {} });
  });
});

describe('down port release safety', () => {
  it('keeps the reservation of a live process whose identity was not verified', async () => {
    // No token: ordinary down must refuse to signal it.
    await seedPids({ api: { command: 'test runner', port: 52345 } });
    await writeRegistry({
      version: 1,
      ports: {
        '52345': {
          project: projectDir,
          service: 'api',
          port: 52345,
          host: '127.0.0.1',
          assignedAt: new Date().toISOString(),
        },
      },
    });

    assert.equal(await commandDown(parseArgs([], 'down')), 1);
    assert.equal((await readRegistry()).ports['52345']?.service, 'api');
  });
});

describe('a moved or copied project folder', () => {
  it('drops a copy\'s entries while the original tracks them or none runs, and refuses a moved folder whose old path was made again', async () => {
    const original = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-original-')));
    const startedAt = new Date().toISOString();
    const listing = (pid: number) => ({ version: 1 as const, project: original, startedAt, services: { api: { pid, command: 'x', cwd: original, startedAt } } });
    try {
      // The folder was moved while it ran and its old path made again: the run copy in the global folder still
      // records that run, the old path's pids.json does not.
      await writePids(original, listing(process.pid));
      await fs.rm(path.join(original, '.portler', 'pids.json'));
      await writePids(projectDir, listing(process.pid));
      await assert.rejects(readPids(projectDir), /written for .*, which no longer records them, so this folder was moved and that path made again: .*api \(pid \d+\)\) may still run, and that folder no longer tracks them\. Check that they still run/);
      // An up at the old path since keeps that run in an earlier copy, and its new pids.json lists other entries.
      await updatePids(original, (fresh) => {
        fresh.services.web = { pid: 424243, command: 'x', cwd: original, startedAt: new Date(Date.now() + 1000).toISOString() };
      });
      await assert.rejects(readPids(projectDir), /so this folder was moved and that path made again/);
      await fs.rm(path.join(original, '.portler', 'pids.json'));
      // Nothing it lists runs any more.
      await writePids(projectDir, listing(424242));
      assert.equal(await readPids(projectDir), null);
      // The original records its own run: a copy made while it ran.
      await fs.writeFile(path.join(original, '.portler', 'pids.json'), JSON.stringify(listing(process.pid)));
      await writePids(projectDir, listing(process.pid));
      assert.equal(await readPids(projectDir), null);
      // The original stopped since and nothing of the moved run is kept (down removes the pids.json and run copy): a
      // container entry is no moved run either.
      await fs.rm(path.join(original, '.portler', 'pids.json'));
      const runs = path.dirname(runCopyPath(original));
      const stem = path.basename(runCopyPath(original), '.json');
      for (const name of await fs.readdir(runs)) if (name.startsWith(stem)) await fs.rm(path.join(runs, name));
      await writePids(projectDir, { ...listing(process.pid), services: { api: { ...listing(process.pid).services.api, dockerContainer: 'portler-x-api' } } });
      assert.equal(await readPids(projectDir), null);

      // The old path made again with its .portler linked to this folder's: that pids.json is this folder's own, not the
      // original's, so the moved run is still refused.
      await writePids(original, listing(process.pid));
      await fs.rm(path.join(original, '.portler'), { recursive: true });
      await fs.symlink(path.join(projectDir, '.portler'), path.join(original, '.portler'));
      await writePids(projectDir, listing(process.pid));
      await assert.rejects(readPids(projectDir), /so this folder was moved and that path made again/);
      await fs.rm(path.join(original, '.portler'));

      // A link left at the old path leads back to this folder: moved, not copied, even with a pids.json there.
      const link = `${original}-link`;
      await fs.symlink(projectDir, link);
      try {
        await writePids(projectDir, { ...listing(process.pid), project: link });
        await assert.rejects(readPids(projectDir), /written for .*-link, which is now a link to this folder, so this folder was moved: .* may still run/);
      } finally {
        await fs.rm(link, { force: true });
      }
    } finally {
      await fs.rm(original, { recursive: true, force: true });
    }
  });

  it('names the folder pids.json was written for and the services it lists, also when clean --force goes ahead', async () => {
    const startedAt = new Date().toISOString();
    await writePids(projectDir, {
      version: 1,
      project: '/somewhere/else',
      startedAt,
      services: { api: { pid: 424242, command: 'x', cwd: '/somewhere/else', startedAt } },
    });
    await assert.rejects(readPids(projectDir), /written for \/somewhere\/else, which no longer exists[\s\S]*none of the services it lists \(api \(pid 424242\)\) runs any more[\s\S]*clean --force/);
    await writePids(projectDir, {
      version: 1, project: '/somewhere/else', startedAt,
      services: { api: { pid: process.pid, command: 'x', cwd: '/somewhere/else', startedAt } },
    });
    await assert.rejects(readPids(projectDir), (error: Error) => /Move the folder back/.test(error.message) && !error.message.includes('clean --force'));

    // The leader exited, but a child it left in its process group still runs.
    const leader = spawn('sh', ['-c', 'sleep 30 & exit 0'], { detached: true, stdio: 'ignore' });
    await new Promise((resolve) => leader.once('exit', resolve));
    try {
      await writePids(projectDir, {
        version: 1, project: '/somewhere/else', startedAt,
        services: { api: { pid: leader.pid!, command: 'x', cwd: '/somewhere/else', startedAt } },
      });
      await assert.rejects(readPids(projectDir), /Move the folder back/);
    } finally {
      try {
        process.kill(-leader.pid!, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    await writePids(projectDir, {
      version: 1, project: '/somewhere/else', startedAt,
      services: { api: { pid: 424242, command: 'x', cwd: '/somewhere/else', startedAt } },
    });

    let stderr = '';
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => ((stderr += chunk), true)) as typeof process.stderr.write;
    const out = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await commandClean(parseArgs(['--force'], 'clean'));
    } finally {
      process.stderr.write = write;
      process.stdout.write = out;
    }
    assert.match(stderr, /written for \/somewhere\/else[\s\S]*api \(pid 424242\)/);
  });
});
