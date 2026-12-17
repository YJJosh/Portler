import './own-global-dir.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../src/config/loader.ts';
import { projectVolumePrefix } from '../src/config/naming.ts';
import { assertVolumesOwned, copyBatchPath, copyRecordPath, scopedVolumesCommand } from '../src/volumes/manager.ts';
import { projectStatePath } from '../src/state/index.ts';
import { forkVolumeSet, removeVolumeSet } from '../src/volumes/sets.ts';
import type { PortlerConfig } from '../src/types/index.ts';

let dir: string;
let projectDir: string;
let stateFile: string;
let savedPath: string | undefined;
let output: string[];
let restoreOutput: () => void;

interface DockerState {
  volumes: Record<string, Record<string, string>>;
  users?: Record<string, string[]>;
  /** `docker run` fails when it copies into this volume. */
  failCopyInto?: string;
}

// A `docker` that keeps its volumes, their labels and the containers using them in a JSON file.
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.env.FAKE_DOCKER_STATE;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const args = process.argv.slice(2);
const [a, b] = args;
if (a === 'version') { console.log('29.0.0'); process.exit(0); }
if (a === 'image') process.exit(0);
if (a === 'volume' && b === 'ls') {
  const filter = args.includes('--filter') ? args[args.indexOf('--filter') + 1].slice('label='.length) : undefined;
  const [key, ...value] = (filter ?? '').split('=');
  for (const [name, labels] of Object.entries(state.volumes)) if (!filter || labels[key] === value.join('=')) console.log(name);
  process.exit(0);
}
if (a === 'volume' && b === 'inspect') {
  const name = args.at(-1);
  if (!(name in state.volumes)) { console.error('Error: No such volume: ' + name); process.exit(1); }
  console.log(JSON.stringify(state.volumes[name])); process.exit(0);
}
if (a === 'volume' && b === 'create') {
  const name = args.at(-1);
  const labels = {};
  for (let i = 0; i < args.length; i += 1) if (args[i] === '--label') { const [k, ...v] = args[i + 1].split('='); labels[k] = v.join('='); }
  if (!(name in state.volumes)) state.volumes[name] = labels;
  save(); console.log(name); process.exit(0);
}
if (a === 'volume' && b === 'rm') { delete state.volumes[args.at(-1)]; save(); process.exit(0); }
if (a === 'ps') {
  const name = args[args.indexOf('--filter') + 1].slice('volume='.length);
  for (const user of (state.users || {})[name] || []) console.log(user);
  process.exit(0);
}
if (a === 'run') {
  const target = args.find((arg) => arg.endsWith(':/to')).slice(0, -':/to'.length);
  if (state.failCopyInto === target) { console.error('cp: no space left on device'); process.exit(1); }
  process.exit(0);
}
process.exit(0);
`;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-volume-sets-')));
  projectDir = path.join(dir, 'shop');
  stateFile = path.join(dir, 'docker.json');
  await fs.mkdir(path.join(dir, 'bin'), { recursive: true });
  await fs.mkdir(projectDir);
  await fs.writeFile(path.join(dir, 'bin', 'docker'), FAKE_DOCKER, { mode: 0o755 });
  await fs.writeFile(
    path.join(projectDir, 'portler.yml'),
    "services:\n  db:\n    image: postgres\n    volumes: ['@pgdata:/var/lib/postgresql/data', '@uploads:/uploads', '@cache:/cache']\n",
  );
  savedPath = process.env.PATH;
  process.env.PATH = `${path.join(dir, 'bin')}${path.delimiter}${savedPath}`;
  process.env.FAKE_DOCKER_STATE = stateFile;
  output = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string) => {
    output.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  restoreOutput = () => {
    process.stdout.write = write;
  };
});

afterEach(async () => {
  restoreOutput();
  process.env.PATH = savedPath;
  delete process.env.FAKE_DOCKER_STATE;
  await fs.rm(dir, { recursive: true, force: true });
});

const prefix = () => projectVolumePrefix(projectDir);
const owned = (name: string, set?: string) => ({ 'portler.project': projectDir, 'portler.volume': name, ...(set ? { 'portler.volume-set': set } : {}) });
const command = (rest: string) => `portler volumes ${rest}`;

async function docker(state: DockerState): Promise<void> {
  await fs.writeFile(stateFile, JSON.stringify(state));
}

async function volumes(): Promise<DockerState['volumes']> {
  return (JSON.parse(await fs.readFile(stateFile, 'utf8')) as DockerState).volumes;
}

async function config(volumeSet?: string): Promise<PortlerConfig> {
  return loadConfig(projectDir, undefined, { volumeSet: volumeSet ?? '' });
}

describe('volumes fork-set', () => {
  it('copies every volume of the active set this project owns into the new set, labelled as its own', async () => {
    await docker({
      volumes: {
        [`${prefix()}pgdata--baseline`]: owned('pgdata', 'baseline'),
        [`${prefix()}uploads--baseline`]: owned('uploads', 'baseline'),
        [`${prefix()}notes--baseline`]: { 'portler.project': '/elsewhere' },
        [`${prefix()}pgdata`]: owned('pgdata'),
      },
    });
    const made = await forkVolumeSet(await config('baseline'), 'issue-12', command);

    assert.deepEqual(made, [`${prefix()}pgdata--issue-12`, `${prefix()}uploads--issue-12`]);
    const now = await volumes();
    assert.equal(now[`${prefix()}pgdata--issue-12`]?.['portler.project'], projectDir);
    assert.equal(now[`${prefix()}pgdata--issue-12`]?.['portler.volume-set'], 'issue-12');
    assert.equal(now[`${prefix()}notes--issue-12`], undefined, 'a volume another owner labelled is not copied');
    const text = output.join('');
    assert.match(text, /forking set "baseline" into set "issue-12"/);
    assert.match(text, /notes--baseline is not this project's, so it is not copied/);
    assert.match(text, /@cache: not in set "baseline", so it starts empty in set "issue-12"/);
    const records = await fs.readdir(path.dirname(copyRecordPath('x'))).catch(() => []);
    assert.deepEqual(records, [], 'a finished fork leaves no copy record');
  });

  it('forks the base set when no set is active', async () => {
    await docker({ volumes: { [`${prefix()}pgdata`]: owned('pgdata') } });
    assert.deepEqual(await forkVolumeSet(await config(), 'trial', command), [`${prefix()}pgdata--trial`]);
    assert.match(output.join(''), /forking the base set into set "trial"/);
  });

  it('refuses a target set that has volumes, a source in use, an empty source and a declared volume it does not own', async () => {
    await docker({ volumes: { [`${prefix()}pgdata`]: owned('pgdata'), [`${prefix()}uploads--trial`]: owned('uploads', 'trial') } });
    await assert.rejects(forkVolumeSet(await config(), 'trial', command), /set "trial" already has \S+uploads--trial\. Pick another name, or remove it first with "portler volumes remove-set trial --yes"/);

    await docker({ volumes: { [`${prefix()}pgdata`]: owned('pgdata') }, users: { [`${prefix()}pgdata`]: ['shop-db'] } });
    await assert.rejects(forkVolumeSet(await config(), 'trial', command), /pgdata is in use by shop-db, and a copy of a running database can be broken/);

    await assert.rejects(forkVolumeSet(await config('nothing'), 'trial', command), /set "nothing" has no volumes of this project to copy\. This project's volume sets: the base set\.$/);

    await docker({ volumes: { [`${prefix()}pgdata`]: owned('pgdata'), [`${prefix()}uploads`]: {} } });
    await assert.rejects(forkVolumeSet(await config(), 'trial', command), /uploads of the base set is not labelled portler\.project=.*, so Portler does not copy it/);
    assert.deepEqual(Object.keys(await volumes()).filter((name) => name.endsWith('--trial')), [], 'nothing was copied');
    await assert.rejects(forkVolumeSet(await config('trial'), 'trial', command), /set "trial" is the set to copy from/);
  });

  it('removes every copy it made when one fails, so the new set holds all the data or none', async () => {
    await docker({
      volumes: { [`${prefix()}pgdata`]: owned('pgdata'), [`${prefix()}uploads`]: owned('uploads') },
      failCopyInto: `${prefix()}uploads--trial`,
    });
    await assert.rejects(forkVolumeSet(await config(), 'trial', command), /no space left on device\. Set "trial" was not made\./);
    assert.deepEqual(Object.keys(await volumes()).sort(), [`${prefix()}pgdata`, `${prefix()}uploads`]);
    assert.deepEqual(await fs.readdir(path.dirname(copyRecordPath('x'))), [], 'no copy record or batch marker is left');
  });
});

describe('a set a killed fork-set left', () => {
  it('is refused by up until remove-set deletes it', async () => {
    const target = `${prefix()}pgdata--trial`;
    await docker({ volumes: { [target]: { ...owned('pgdata', 'trial'), 'portler.fork-attempt': 'a1' } } });
    await fs.mkdir(path.dirname(copyRecordPath(target)), { recursive: true });
    await fs.writeFile(copyBatchPath('b1'), '');
    await fs.writeFile(copyRecordPath(target), JSON.stringify({ attempt: 'a1', batch: 'b1', name: 'pgdata', forkSet: 'trial' }));

    await assert.rejects(
      assertVolumesOwned(await config('trial'), ['db']),
      /volume @pgdata \(\S+pgdata--trial\) holds only part of a copy by "portler volumes fork-set".*"portler volumes remove-set trial --yes"/,
    );
    assert.equal(await removeVolumeSet(await config(), 'trial', true, command), 0);
    await assert.rejects(fs.access(copyRecordPath(target)), 'its record is gone');
    await assert.rejects(fs.access(copyBatchPath('b1')), 'and the batch marker with it');
    await assertVolumesOwned(await config('trial'), ['db']);
  });

  it('leaves no record of a target the killed fork never made once remove-set ran, and names a copy still running', async () => {
    const made = `${prefix()}pgdata--trial`;
    const never = `${prefix()}uploads--trial`;
    await docker({ volumes: { [made]: { ...owned('pgdata', 'trial'), 'portler.fork-attempt': 'a1' } }, users: { [made]: ['portler-copy-a1'] } });
    await fs.mkdir(path.dirname(copyRecordPath(made)), { recursive: true });
    await fs.writeFile(copyBatchPath('b1'), '');
    await fs.writeFile(copyRecordPath(made), JSON.stringify({ attempt: 'a1', batch: 'b1', name: 'pgdata', forkSet: 'trial' }));
    await fs.writeFile(copyRecordPath(never), JSON.stringify({ attempt: 'a2', batch: 'b1', name: 'uploads', forkSet: 'trial' }));

    await assert.rejects(removeVolumeSet(await config(), 'trial', true, command), /A portler-copy-… container is a copy a killed Portler left; wait until it has ended/);
    await docker({ volumes: { [made]: { ...owned('pgdata', 'trial'), 'portler.fork-attempt': 'a1' } } });
    assert.equal(await removeVolumeSet(await config(), 'trial', true, command), 0);
    assert.deepEqual(await fs.readdir(path.dirname(copyRecordPath(made))), [], 'no record or batch marker is left');
  });

  it('is not copied again by another fork-set, and a record without its volume does not block a volume up makes later', async () => {
    const partial = `${prefix()}pgdata--trial`;
    await docker({ volumes: { [partial]: { ...owned('pgdata', 'trial'), 'portler.fork-attempt': 'a1' } } });
    await fs.mkdir(path.dirname(copyRecordPath(partial)), { recursive: true });
    await fs.writeFile(copyBatchPath('b1'), '');
    await fs.writeFile(copyRecordPath(partial), JSON.stringify({ attempt: 'a1', batch: 'b1', name: 'pgdata', forkSet: 'trial' }));
    const never = `${prefix()}uploads--trial`;
    await fs.writeFile(copyRecordPath(never), JSON.stringify({ attempt: 'a2', batch: 'b1', name: 'uploads', forkSet: 'trial' }));

    await assert.rejects(forkVolumeSet(await config('trial'), 'second', command), /pgdata--trial holds only part of an earlier fork-set copy.*remove-set trial --yes/);
    assert.equal((await volumes())[`${prefix()}pgdata--second`], undefined);

    // `up` made uploads--trial after the fork was killed before it got there: not that copy.
    await docker({ volumes: { [never]: owned('uploads', 'trial') } });
    await assertVolumesOwned(await config('trial'), ['db']);
  });

  it('does not copy a volume a linked checkout\'s copy from its source left cut short', async () => {
    const seeded = `${prefix()}pgdata`;
    await docker({ volumes: { [seeded]: { ...owned('pgdata'), 'portler.fork-attempt': 's1' } } });
    await fs.mkdir(path.dirname(copyRecordPath(seeded)), { recursive: true });
    await fs.writeFile(copyRecordPath(seeded), JSON.stringify({ attempt: 's1', name: 'pgdata' }));
    await assert.rejects(forkVolumeSet(await config(), 'trial', command), /pgdata holds only part of this checkout's copy .*Run "portler up" here once/);
    assert.equal((await volumes())[`${prefix()}pgdata--trial`], undefined);
  });
});

describe('volumes remove-set', () => {
  it('lists the set and removes nothing without --yes, then removes only the volumes this project owns', async () => {
    await docker({
      volumes: {
        [`${prefix()}pgdata--trial`]: owned('pgdata', 'trial'),
        [`${prefix()}uploads--trial`]: owned('uploads', 'trial'),
        [`${prefix()}notes--trial`]: {},
        [`${prefix()}pgdata`]: owned('pgdata'),
      },
    });
    assert.equal(await removeVolumeSet(await config(), 'trial', false, command), 1);
    assert.equal(Object.keys(await volumes()).length, 4, 'nothing was removed');
    assert.match(output.join(''), /notes--trial: not labelled portler\.project=.*, so Portler leaves it/);
    assert.match(output.join(''), /nothing removed; run "portler volumes remove-set trial --yes" to delete these 2 and their data/);

    assert.equal(await removeVolumeSet(await config(), 'trial', true, command), 0);
    assert.deepEqual(Object.keys(await volumes()).sort(), [`${prefix()}notes--trial`, `${prefix()}pgdata`]);
  });

  it('forgets the setup receipts of the removed set only, also when no @ volume is declared any more', async () => {
    await docker({ volumes: { [`${prefix()}pgdata--trial`]: owned('pgdata', 'trial') } });
    const setupFile = projectStatePath(projectDir, 'setup.json');
    await fs.mkdir(path.dirname(setupFile), { recursive: true });
    const steps = { 'docker:dev@trial:a': ['x'], 'local:dev@trial:b': ['x'], 'docker:dev:a': ['x'], 'docker:dev@other:a': ['x'] };
    await fs.writeFile(setupFile, JSON.stringify({ version: 2, project: projectDir, steps }));
    assert.equal(await removeVolumeSet({ ...(await config()), volumes: [] }, 'trial', true, command), 0);
    const left = JSON.parse(await fs.readFile(setupFile, 'utf8')) as { steps: Record<string, unknown> };
    assert.deepEqual(Object.keys(left.steps).sort(), ['docker:dev:a', 'docker:dev@other:a']);
  });

  it('names the config file again in its hints unless Portler would find that one by itself', async () => {
    const yaml = path.join(projectDir, 'portler.yaml');
    await fs.copyFile(path.join(projectDir, 'portler.yml'), yaml);
    assert.equal(scopedVolumesCommand(await config(), 'remove-set trial --yes'), 'portler volumes remove-set trial --yes');
    const fromYaml = await loadConfig(projectDir, 'portler.yaml', { volumeSet: '' });
    assert.equal(scopedVolumesCommand(fromYaml, 'remove-set trial --yes'), 'portler volumes remove-set trial --yes --file portler.yaml');
    await fs.rm(path.join(projectDir, 'portler.yml'));
    assert.equal(scopedVolumesCommand(fromYaml, 'remove-set trial --yes'), 'portler volumes remove-set trial --yes');
  });

  it('refuses the whole set while a container uses one volume, a set with no volumes, and the base set', async () => {
    await docker({
      volumes: { [`${prefix()}pgdata--trial`]: owned('pgdata', 'trial'), [`${prefix()}uploads--trial`]: owned('uploads', 'trial') },
      users: { [`${prefix()}uploads--trial`]: ['shop-files'] },
    });
    await assert.rejects(removeVolumeSet(await config(), 'trial', true, command), /uploads--trial is in use by shop-files\. Nothing was removed\. Stop and remove the containers that use it, also stopped ones/);
    assert.equal(Object.keys(await volumes()).length, 2);
    await assert.rejects(removeVolumeSet(await config(), 'other', true, command), /set "other" has no volumes\. This project's volume sets: trial\.$/);
    await assert.rejects(removeVolumeSet(await config(), '', true, command), /it never removes the base set/);
  });

  it('lists only sets remove-set can remove when the named one has no volumes', async () => {
    await docker({ volumes: { [`${prefix()}pgdata`]: owned('pgdata'), [`${prefix()}pgdata--exp`]: owned('pgdata', 'exp') } });
    await assert.rejects(removeVolumeSet(await config(), 'base', true, command), /set "base" has no volumes\. This project's volume sets: exp\.$/);
    await docker({ volumes: { [`${prefix()}pgdata`]: owned('pgdata'), [`${prefix()}pgdata--foreign`]: { 'portler.project': '/elsewhere', 'portler.volume': 'pgdata' } } });
    await assert.rejects(
      removeVolumeSet(await config(), 'nonexistent', true, command),
      /set "nonexistent" has no volumes\. This project has no volume sets besides the base set\.$/,
    );
  });

  it('refuses in a worktree that shares the main checkout\'s volumes, naming the command to run there', async () => {
    await docker({ volumes: {} });
    const shared = { ...(await config()), volumeRoot: path.join(dir, 'main') };
    await fs.mkdir(shared.volumeRoot);
    await fs.writeFile(path.join(shared.volumeRoot, 'portler.yml'), '');
    await assert.rejects(
      removeVolumeSet(shared, 'trial', true, command),
      new RegExp(`volume set "trial" is shared with ${shared.volumeRoot} .* cd ${shared.volumeRoot} && portler volumes remove-set trial --yes`),
    );
  });
});
