import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { projectVolumeName } from '../src/config/naming.ts';
import { forkVolume, listProjectVolumes, missingManagedVolumes, podmanVolumeSizes, removeVolume, resolveVolumeName, warnMissingVolumeSetVariants } from '../src/volumes/manager.ts';
import type { PortlerConfig } from '../src/types/index.ts';

let tempDir: string;
let projectDir: string;
let volumeRoot: string;
let callsFile: string;
let oldPath: string;
let oldMode: string | undefined;

function makeConfig(): PortlerConfig {
  return {
    filePath: path.join(projectDir, 'portler.yml'),
    projectDir,
    useEnv: [],
    env: {},
    host: '127.0.0.1',
    urlHost: 'localhost',
    protocol: 'http',
    portRange: { start: 27200, end: 27699 },
    preferDeclaredPort: false,
    dockerNetwork: 'portler-test',
    volumeRoot,
    volumes: [{ name: 'data', services: ['api'] }],
    k8sNamespace: 'portler-test',
    services: {},
  };
}

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-volumes-'));
  projectDir = path.join(tempDir, 'project');
  volumeRoot = projectDir;
  callsFile = path.join(tempDir, 'calls.log');
  const binDir = path.join(tempDir, 'bin');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(binDir, { recursive: true });

  const docker = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.MOCK_DOCKER_CALLS, JSON.stringify(args) + '\\n');
if (args[0] === 'version') { console.log('25.0.0'); process.exit(0); }
if (args[0] === 'ps') {
  if (process.env.MOCK_DOCKER_MODE === 'ps-error') { console.error('Docker query failed'); process.exit(1); }
  if (process.env.MOCK_DOCKER_MODE === 'owned-in-use') console.log('api-container');
  process.exit(0);
}
if (args[0] === 'volume' && args[1] === 'inspect') {
  const target = args.at(-1).includes('--branch');
  if (!args.includes('--format')) process.exit(target ? 1 : 0);
  if (process.env.MOCK_DOCKER_MODE === 'inspect-error') {
    console.error('permission denied while connecting to Docker');
    process.exit(1);
  }
  if (process.env.MOCK_DOCKER_MODE === 'target-race') {
    // The source is ours, but a foreign creator wins the target name between
    // the absent check and Docker's idempotent create.
    console.log(target ? 'null' : JSON.stringify({'portler.project': process.env.MOCK_VOLUME_ROOT}));
    process.exit(0);
  }
  if (['owned', 'owned-in-use', 'ps-error'].includes(process.env.MOCK_DOCKER_MODE)) {
    console.log(JSON.stringify({'portler.project': process.env.MOCK_VOLUME_ROOT}));
    process.exit(0);
  }
  if (process.env.MOCK_DOCKER_MODE === 'remove-race') {
    const recorded = fs.readFileSync(process.env.MOCK_DOCKER_CALLS, 'utf8').trim().split('\\n').filter(Boolean);
    const ownershipInspects = recorded
      .map((line) => JSON.parse(line))
      .filter((call) => call[0] === 'volume' && call[1] === 'inspect' && call.includes('--format')).length;
    console.log(ownershipInspects === 1 ? JSON.stringify({'portler.project': process.env.MOCK_VOLUME_ROOT}) : 'null');
    process.exit(0);
  }
  if (process.env.MOCK_DOCKER_MODE === 'foreign') {
    console.log(JSON.stringify({'portler.project': '/another/project'}));
    process.exit(0);
  }
  // Existing but unlabelled: it is foreign, however convincing its name is.
  console.log('null');
  process.exit(0);
}
if (args[0] === 'volume' && args[1] === 'ls') {
  if (process.env.MOCK_DOCKER_MODE === 'ls-error') process.exit(1);
  for (const name of (process.env.MOCK_VOLUMES ?? '').split(',').filter(Boolean)) console.log(name);
  process.exit(0);
}
if (args[0] === 'volume' && args[1] === 'rm') process.exit(0);
if (args[0] === 'volume' && args[1] === 'create') { console.log(args.at(-1)); process.exit(0); }
process.exit(0);
`;
  const dockerPath = path.join(binDir, 'docker');
  await fs.writeFile(dockerPath, docker, { mode: 0o755 });
  await fs.symlink(dockerPath, path.join(binDir, 'podman'));

  oldPath = process.env.PATH ?? '';
  oldMode = process.env.MOCK_DOCKER_MODE;
  process.env.PATH = `${binDir}${path.delimiter}${oldPath}`;
  process.env.MOCK_DOCKER_CALLS = callsFile;
  process.env.MOCK_VOLUME_ROOT = volumeRoot;
});

afterEach(async () => {
  process.env.PATH = oldPath;
  delete process.env.MOCK_DOCKER_CALLS;
  delete process.env.MOCK_VOLUME_ROOT;
  delete process.env.MOCK_VOLUMES;
  if (oldMode === undefined) delete process.env.MOCK_DOCKER_MODE;
  else process.env.MOCK_DOCKER_MODE = oldMode;
  await fs.rm(tempDir, { recursive: true, force: true });
});

async function calls(): Promise<string[][]> {
  const text = await fs.readFile(callsFile, 'utf8');
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

const isCreate = (args: string[]) => args[0] === 'volume' && args[1] === 'create';
const isRemove = (args: string[]) => args[0] === 'volume' && args[1] === 'rm';
const isCopy = (args: string[]) => args[0] === 'run';
const isOwnershipInspect = (args: string[]) => args[0] === 'volume' && args[1] === 'inspect' && args.includes('--format');

describe('volume lookups', () => {
  function withService(volumeSet?: string): PortlerConfig {
    const config = makeConfig();
    config.volumeSet = volumeSet;
    config.services = { api: { name: 'api', docker: { volumes: ['@data:/data', './src:/src'] } } } as unknown as PortlerConfig['services'];
    return config;
  }

  it('names the managed volumes missing from the active set, and says nothing when Docker cannot be asked', async () => {
    process.env.MOCK_VOLUMES = projectVolumeName(volumeRoot, 'data');
    assert.deepEqual(await missingManagedVolumes(withService(), ['api']), [], 'default set exists');
    assert.deepEqual(await missingManagedVolumes(withService('fresh'), ['api']), ['data'], 'fresh set is missing');
    process.env.MOCK_VOLUMES = '';
    assert.deepEqual(await missingManagedVolumes(withService(), ['api']), ['data'], 'no volumes at all');
    assert.deepEqual(await missingManagedVolumes(withService(), []), [], 'no services, no Docker call needed');
    process.env.MOCK_DOCKER_MODE = 'ls-error';
    assert.equal(await missingManagedVolumes(withService(), ['api']), undefined, 'docker volume ls failed');
  });

  it('refuses a name that ends in the volume-set separator instead of taking the base volume', async () => {
    const base = projectVolumeName(volumeRoot, 'data');
    process.env.MOCK_VOLUMES = [base, `${base}--active`].join(',');
    for (const name of ['data--', '@data-- ']) {
      await assert.rejects(removeVolume(withService('active'), name, false), /volume set must not be empty/);
    }
    assert.equal(resolveVolumeName(withService('active'), 'data--other'), `${base}--other`);
  });

  it('says "base" is a set of its own when --volume-set base would make one next to the base set', async (t) => {
    const base = projectVolumeName(volumeRoot, 'data');
    const written: string[] = [];
    t.mock.method(process.stderr, 'write', (chunk: string) => written.push(chunk));
    process.env.MOCK_VOLUMES = [base, `${base}--fresh`].join(',');
    await warnMissingVolumeSetVariants(withService('base'), ['api']);
    await warnMissingVolumeSetVariants(withService('frsh'), ['api']);
    process.env.MOCK_VOLUMES = `${base}--fresh`;
    await warnMissingVolumeSetVariants(withService('base'), ['api']);
    t.mock.restoreAll();
    assert.equal(written.length, 3);
    assert.match(written[0]!, /volume set "base" does not exist for "data" — creating a new EMPTY volume\. Existing sets: fresh, the base set \(no --volume-set\)\. "base" names a set of its own: for the base set, leave out --volume-set/);
    assert.doesNotMatch(written[1]!, /names a set of its own/);
    assert.doesNotMatch(written[2]!, /names a set of its own/, 'no base set, nothing to mix up');
  });

  it('lists volumes even when Docker cannot say who uses them', async () => {
    process.env.MOCK_DOCKER_MODE = 'ps-error';
    process.env.MOCK_VOLUMES = projectVolumeName(volumeRoot, 'data');
    const [volume] = await listProjectVolumes(withService());
    assert.equal(volume?.name, 'data');
    assert.deepEqual(volume?.usedBy, []);
  });
});

describe('managed volume destructive-operation ownership', () => {
  it('refuses to fork when Docker cannot establish whether the source is in use', async () => {
    process.env.MOCK_DOCKER_MODE = 'ps-error';
    await assert.rejects(forkVolume(makeConfig(), 'data', 'branch'), /docker ps.*failed: Docker query failed/);
    assert.ok(!(await calls()).some((args) => isCopy(args) || isCreate(args)));
  });

  it('refuses to fork data from an unlabelled/foreign source volume', async () => {
    const source = projectVolumeName(volumeRoot, 'data');
    await assert.rejects(forkVolume(makeConfig(), 'data', 'branch'), /source volume .* is not labelled as this project's/);

    const invoked = await calls();
    assert.ok(invoked.some((args) => isOwnershipInspect(args) && args.at(-1) === source));
    assert.equal(invoked.some(isCopy), false, 'foreign data must never be copied');
    assert.equal(invoked.some(isCreate), false);
  });

  it('refuses to fork a volume a running container mounts, unless --force', async () => {
    process.env.MOCK_DOCKER_MODE = 'owned-in-use';
    const config = makeConfig();

    await assert.rejects(forkVolume(config, 'data', 'branch'), /in use by api-container.*--force/);
    const refused = await calls();
    assert.equal(refused.some(isCreate), false, 'nothing is created');
    assert.equal(refused.some(isCopy), false, 'nothing is copied');

    // With --force the in-use check lets it through; this fake then fails it for another reason.
    await assert.rejects(forkVolume(config, 'data', 'branch', true), (error: Error) => !/is in use by/.test(error.message));
    assert.ok((await calls()).some(isCreate));
  });

  it('refuses a foreign target that wins the exists/create race', async () => {
    process.env.MOCK_DOCKER_MODE = 'target-race';
    await assert.rejects(forkVolume(makeConfig(), 'data', 'branch'), /appeared during creation but is not owned/);

    const invoked = await calls();
    assert.ok(invoked.some(isCreate));
    assert.equal(invoked.some(isCopy), false, 'foreign target data must never be overwritten');
    assert.equal(invoked.some(isRemove), false, 'foreign target must not be rollback-removed');
  });

  it('never removes an unlabelled, foreign or uninspectable volume, even with --force', async () => {
    const fullName = projectVolumeName(volumeRoot, 'data');
    for (const [mode, error] of [
      ['unlabelled', /will not delete it, even with --force.*docker volume inspect .*remove it manually with "docker volume rm/s],
      ['foreign', /not labelled as this project's.*even with --force/s],
      ['inspect-error', /could not determine ownership/],
    ] as const) {
      process.env.MOCK_DOCKER_MODE = mode;
      await fs.rm(callsFile, { force: true });
      await assert.rejects(removeVolume(makeConfig(), 'data', true), error, mode);
      const invoked = await calls();
      assert.ok(invoked.some((args) => isOwnershipInspect(args) && args.at(-1) === fullName), `${mode}: ownership inspected`);
      assert.equal(invoked.some(isRemove), false, `${mode}: no volume rm`);
    }
  });

  it('rechecks ownership at removal and refuses a foreign replacement, even with --force', async () => {
    process.env.MOCK_DOCKER_MODE = 'remove-race';
    await assert.rejects(removeVolume(makeConfig(), 'data', true), /ownership .* changed while preparing to remove it/);

    const invoked = await calls();
    assert.equal(invoked.filter(isOwnershipInspect).length, 2);
    assert.equal(invoked.some(isRemove), false, 'replacement volume must never be removed');
  });

  it('--force bypasses only the in-use guard for an owned volume', async () => {
    process.env.MOCK_DOCKER_MODE = 'owned-in-use';
    const config = makeConfig();
    const fullName = projectVolumeName(volumeRoot, 'data');

    await assert.rejects(removeVolume(config, 'data', false), /is in use by api-container\. Stop the services that use it \(portler down\), then try again\.$/);
    assert.equal((await calls()).some(isRemove), false);

    assert.equal(await removeVolume(config, 'data', true), fullName);
    assert.deepEqual((await calls()).findLast(isRemove), ['volume', 'rm', '-f', fullName]);

    process.env.PORTLER_CONTAINER_ENGINE = 'podman';
    try {
      assert.equal(await removeVolume(config, 'data', true), fullName);
    } finally {
      delete process.env.PORTLER_CONTAINER_ENGINE;
    }
    assert.deepEqual((await calls()).findLast(isRemove), ['volume', 'rm', fullName], "Podman's -f would remove the containers too");
  });
});

describe('concurrent forks into the same target', () => {
  let stateDir: string;

  // A stateful fake, one labels file per volume. `volume create` keeps an existing volume
  // and succeeds, like Docker 29, or fails with MOCK_CREATE_CONFLICT; the absent-target
  // check waits until two forks have both seen the target absent.
  beforeEach(async () => {
    stateDir = path.join(tempDir, 'state');
    await fs.mkdir(path.join(stateDir, 'volumes'), { recursive: true });
    await fs.mkdir(path.join(stateDir, 'barrier'), { recursive: true });
    process.env.MOCK_DOCKER_STATE = stateDir;

    const docker = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.MOCK_DOCKER_CALLS, JSON.stringify(args) + '\\n');
const state = process.env.MOCK_DOCKER_STATE;
const file = (name) => path.join(state, 'volumes', name + '.json');
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const absent = (name) => { console.error('Error response from daemon: get ' + name + ': no such volume'); process.exit(1); };
if (args[0] === 'version') { console.log('29.0.0'); process.exit(0); }
if (args[0] === 'ps') process.exit(0);
if (args[0] === 'volume' && args[1] === 'inspect') {
  const name = args.at(-1);
  if (!fs.existsSync(file(name))) {
    if (!args.includes('--format') && name.endsWith('--merged') && process.env.MOCK_BARRIER) {
      const barrier = path.join(state, 'barrier');
      fs.writeFileSync(path.join(barrier, String(process.pid)), '');
      const deadline = Date.now() + 10000;
      while (fs.readdirSync(barrier).length < 2 && Date.now() < deadline) sleep(20);
    }
    absent(name);
  }
  if (args.includes('--format')) console.log(fs.readFileSync(file(name), 'utf8'));
  process.exit(0);
}
if (args[0] === 'volume' && args[1] === 'create') {
  const name = args.at(-1);
  const labels = {};
  args.forEach((arg, index) => {
    if (args[index - 1] === '--label') labels[arg.slice(0, arg.indexOf('='))] = arg.slice(arg.indexOf('=') + 1);
  });
  try {
    fs.writeFileSync(file(name), JSON.stringify(labels), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (process.env.MOCK_CREATE_CONFLICT) { console.error('Error response from daemon: volume ' + name + ' already exists'); process.exit(1); }
  }
  console.log(name);
  process.exit(0);
}
if (args[0] === 'volume' && args[1] === 'rm') { fs.rmSync(file(args.at(-1))); process.exit(0); }
if (args[0] === 'run') {
  if (process.env.MOCK_COPY_FAIL === 'replaced') {
    // Our target is removed and a concurrent fork of the same project recreates the name.
    const target = args.find((arg) => arg.endsWith(':/to')).slice(0, -':/to'.length);
    const labels = JSON.parse(fs.readFileSync(file(target), 'utf8'));
    fs.writeFileSync(file(target), JSON.stringify({ ...labels, 'portler.fork-attempt': 'another-attempt' }));
  }
  if (process.env.MOCK_COPY_FAIL) { console.error('cp: write error'); process.exit(1); }
  process.exit(0);
}
process.exit(0);
`;
    await fs.writeFile(path.join(tempDir, 'bin', 'docker'), docker, { mode: 0o755 });
  });

  afterEach(() => {
    delete process.env.MOCK_DOCKER_STATE;
    delete process.env.MOCK_BARRIER;
    delete process.env.MOCK_CREATE_CONFLICT;
    delete process.env.MOCK_COPY_FAIL;
  });

  async function seedSource(volumeSet: string): Promise<string> {
    const name = projectVolumeName(volumeRoot, 'data', volumeSet);
    const labels = { 'portler.project': volumeRoot, 'portler.volume': 'data', 'portler.volume-set': volumeSet };
    await fs.writeFile(path.join(stateDir, 'volumes', `${name}.json`), JSON.stringify(labels));
    return name;
  }

  function copiesInto(invoked: string[][], target: string): string[][] {
    return invoked.filter((args) => args[0] === 'run' && args.includes(`${target}:/to`));
  }

  for (const conflict of [false, true]) {
    it(`lets only one of two racing forks copy into the target${conflict ? ' when create refuses an existing name' : ''}`, async () => {
      process.env.MOCK_BARRIER = '1';
      if (conflict) process.env.MOCK_CREATE_CONFLICT = '1';
      const config = makeConfig();
      await seedSource('one');
      await seedSource('two');
      const target = projectVolumeName(volumeRoot, 'data', 'merged');

      const results = await Promise.allSettled([forkVolume(config, 'data--one', 'merged'), forkVolume(config, 'data--two', 'merged')]);

      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      assert.equal(fulfilled.length, 1, 'exactly one fork may succeed');
      assert.equal(rejected.length, 1);
      assert.match(String(rejected[0]!.reason), /another fork created target volume .* at the same time/);
      assert.equal(copiesInto(await calls(), target).length, 1, 'two datasets must never be copied into one target');
      assert.equal((await calls()).some(isRemove), false);
    });
  }

  it('rolls back a target after a failed copy only while this attempt still owns it', async () => {
    const config = makeConfig();
    await seedSource('one');
    const target = projectVolumeName(volumeRoot, 'data', 'merged');
    const targetFile = path.join(stateDir, 'volumes', `${target}.json`);
    // 'replaced': a concurrent fork of the same project recreates the target during the copy.
    for (const [mode, removed] of [['1', [target]], ['replaced', []]] as const) {
      process.env.MOCK_COPY_FAIL = mode;
      await fs.rm(callsFile, { force: true });
      await assert.rejects(forkVolume(config, 'data--one', 'merged'), /copying volume data failed/, mode);
      assert.deepEqual((await calls()).filter(isRemove).map((args) => args.at(-1)), removed, `${mode}: removed volumes`);
      const survives = await fs.access(targetFile).then(() => true, () => false);
      assert.equal(survives, removed.length === 0, `${mode}: target survives`);
    }
  });
});

describe('podmanVolumeSizes', () => {
  it('reads the volume part of podman system df -v, which takes no --format', () => {
    // As Podman 6.2 prints it.
    const text = [
      'Images space usage:',
      '',
      'REPOSITORY                 TAG         IMAGE ID      CREATED     SIZE        SHARED SIZE  UNIQUE SIZE  CONTAINERS',
      'docker.io/library/busybox  1           aaef90e06523  7 months    4.691MB     0B           4.691MB      0',
      '',
      'Containers space usage:',
      '',
      'CONTAINER ID  IMAGE       COMMAND     LOCAL VOLUMES  SIZE        CREATED     STATUS      NAMES',
      '',
      'Local Volumes space usage:',
      '',
      'VOLUME NAME  LINKS       SIZE',
      'portler-app-1a2b3c-data  0           300kB',
      'v2           1           12B',
      '',
    ].join('\n');
    assert.deepEqual([...podmanVolumeSizes(text)], [['portler-app-1a2b3c-data', '300kB'], ['v2', '12B']]);
    assert.equal(podmanVolumeSizes('something else').size, 0);
    const command = ['Containers space usage:', '', 'CONTAINER ID  IMAGE  COMMAND', 'abc  busybox  sh -c echo', 'Local Volumes space usage:', '', 'not a header', 'x 1 9GB', ''].join('\n');
    assert.deepEqual([...podmanVolumeSizes(`${command}\n${text}`)], [['portler-app-1a2b3c-data', '300kB'], ['v2', '12B']], 'the last part counts, and only under its own header');
    assert.equal(podmanVolumeSizes(command).size, 0);
  });
});
