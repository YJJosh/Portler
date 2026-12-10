import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../src/config/loader.ts';
import { projectVolumePrefix } from '../src/config/naming.ts';
import { generatedSecret, generatedSecretFile } from '../src/env/generated-secrets.ts';
import { linkedCheckoutVolumes, pruneCheckoutVolumes } from '../src/volumes/checkouts.ts';
import { unpauseLeftovers } from '../src/volumes/pause.ts';
import { seedCheckoutVolumes } from '../src/volumes/seed.ts';
import type { PortlerConfig } from '../src/types/index.ts';

// A fake `docker` keeping volumes and containers in state.json. `run` (the copy) records which containers using
// the source were paused at that moment.
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.env.FAKE_DOCKER_STATE;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args.join(' '));
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const out = (text) => { if (text) process.stdout.write(text + '\\n'); };
const users = (volume) => state.containers.filter((c) => c.volumes.includes(volume));
const finish = (code = 0, err = '') => { save(); if (err) process.stderr.write(err + '\\n'); process.exit(code); };
const [a, b] = args;
if (a === 'volume' && b === 'inspect') {
  const name = args.at(-1);
  if (!state.volumes[name]) finish(1, 'Error: No such volume: ' + name);
  if (args.includes('--format')) out(JSON.stringify(state.volumes[name]));
  finish();
}
if (a === 'volume' && b === 'ls') {
  const filter = args[args.indexOf('--filter') + 1];
  for (const [name, labels] of Object.entries(state.volumes)) {
    if (!args.includes('--filter')) { out(name); continue; }
    const [key, ...value] = filter.slice('label='.length).split('=');
    if (labels[key] === value.join('=')) out(name);
  }
  finish();
}
if (a === 'volume' && b === 'create') {
  const name = args.at(-1);
  const labels = {};
  args.forEach((arg, i) => { if (arg === '--label') { const [k, ...v] = args[i + 1].split('='); labels[k] = v.join('='); } });
  if (!state.volumes[name]) state.volumes[name] = labels;
  finish();
}
if (a === 'volume' && b === 'rm') { delete state.volumes[args.at(-1)]; finish(); }
if (a === 'ps') {
  const volume = args[args.indexOf('--filter') + 1].slice('volume='.length);
  for (const c of users(volume)) out(c.name + '\\t' + (c.project ?? '') + '\\t' + (c.service ?? ''));
  finish();
}
if (a === 'pause' || a === 'unpause') {
  const c = state.containers.find((x) => x.name === b);
  if (!c || c.paused === (a === 'pause')) finish(1, 'cannot ' + a);
  c.paused = a === 'pause';
  finish();
}
if (a === 'inspect') {
  const c = state.containers.find((x) => x.name === args.at(-1));
  if (!c) finish(1, 'Error: No such container');
  out(String(!!c.paused) + ' ' + (c.project ?? ''));
  finish();
}
if (a === 'run') {
  const from = args[args.indexOf('-v') + 1].split(':')[0];
  state.copies.push({ from, allPaused: users(from).filter((c) => !c.name.startsWith('copy')).every((c) => c.paused) });
  finish();
}
finish();
`;

let dir: string;
let statePath: string;
let saved: Record<string, string | undefined>;

interface FakeState {
  volumes: Record<string, Record<string, string>>;
  containers: Array<{ name: string; project?: string; service?: string; volumes: string[]; paused?: boolean }>;
  calls: string[];
  copies: Array<{ from: string; allPaused: boolean }>;
}

async function state(): Promise<FakeState> {
  return JSON.parse(await fs.readFile(statePath, 'utf8')) as FakeState;
}

async function setState(patch: Partial<FakeState>): Promise<void> {
  await fs.writeFile(statePath, JSON.stringify({ ...(await state()), ...patch }));
}

async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-checkout-volumes-')));
  saved = { PATH: process.env.PATH, PORTLER_GLOBAL_DIR: process.env.PORTLER_GLOBAL_DIR, FAKE_DOCKER_STATE: process.env.FAKE_DOCKER_STATE };
  process.env.PORTLER_GLOBAL_DIR = path.join(dir, 'global');
  statePath = path.join(dir, 'state.json');
  process.env.FAKE_DOCKER_STATE = statePath;
  await fs.writeFile(statePath, JSON.stringify({ volumes: {}, containers: [], calls: [], copies: [] }));
  await write(path.join(dir, 'bin', 'docker'), FAKE_DOCKER);
  await fs.chmod(path.join(dir, 'bin', 'docker'), 0o755);
  process.env.PATH = `${path.join(dir, 'bin')}${path.delimiter}${saved.PATH}`;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(dir, { recursive: true, force: true });
});

const YML = "services:\n  db:\n    image: postgres\n    volumes: ['@data:/var/lib/data']\n";

// A main checkout and a linked git worktree of it, as `git worktree add` lays them out.
async function mainAndWorktree(extra = ''): Promise<{ main: PortlerConfig; worktree: PortlerConfig }> {
  const main = path.join(dir, 'main');
  const worktree = path.join(dir, 'wt');
  await write(path.join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
  await write(path.join(main, '.git', 'worktrees', 'wt', 'gitdir'), `${path.join(worktree, '.git')}\n`);
  await write(path.join(worktree, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'wt')}\n`);
  await write(path.join(main, 'portler.yml'), extra + YML);
  await write(path.join(worktree, 'portler.yml'), extra + YML);
  return { main: await loadConfig(main), worktree: await loadConfig(worktree) };
}

describe('the first up of a linked checkout', () => {
  it('copies the source data while pausing the source database, and labels the copy with its source', async () => {
    const { main, worktree } = await mainAndWorktree();
    const source = `${projectVolumePrefix(main.projectDir)}data`;
    await setState({
      volumes: { [source]: { 'portler.project': main.projectDir } },
      containers: [{ name: 'main-db', project: main.projectDir, service: 'db', volumes: [source] }],
    });

    assert.deepEqual(await seedCheckoutVolumes(worktree, ['db']), ['data']);
    const after = await state();
    assert.deepEqual(after.copies, [{ from: source, allPaused: true }]);
    assert.equal(after.containers[0]!.paused, false, 'unpaused after the copy');
    const target = after.volumes[`${projectVolumePrefix(worktree.projectDir)}data`];
    assert.equal(target?.['portler.project'], worktree.projectDir);
    assert.equal(target?.['portler.source'], main.projectDir);
    assert.deepEqual(await fs.readdir(path.join(dir, 'global', 'paused')), [], 'no pause record is left');

    assert.deepEqual(await seedCheckoutVolumes(worktree, ['db']), [], 'a second up keeps its own copy');
    assert.equal((await state()).copies.length, 1);
  });

  it('refuses to pause a container Portler did not start, and copies nothing it cannot prove is the source', async () => {
    const { main, worktree } = await mainAndWorktree();
    const source = `${projectVolumePrefix(main.projectDir)}data`;
    await setState({ volumes: { [source]: { 'portler.project': main.projectDir } }, containers: [{ name: 'hand-made', volumes: [source] }] });
    await assert.rejects(seedCheckoutVolumes(worktree, ['db']), /in use by hand-made, which Portler did not start/);
    await setState({ containers: [{ name: 'other-repo', project: path.join(dir, 'elsewhere'), volumes: [source] }] });
    await assert.rejects(seedCheckoutVolumes(worktree, ['db']), /in use by other-repo/);
    assert.equal((await state()).containers.some((c) => c.paused), false);

    await setState({ volumes: { [source]: {} }, containers: [] });
    await assert.rejects(seedCheckoutVolumes(worktree, ['db']), /not labelled portler\.project=.*worktrees: \{ volumes: empty \}/);
    assert.deepEqual((await state()).copies, []);
  });

  it('starts empty when the source has no data, with worktrees.volumes empty or share, and under --prod', async () => {
    const { worktree } = await mainAndWorktree();
    assert.deepEqual(await seedCheckoutVolumes(worktree, ['db']), []);
    assert.deepEqual(await seedCheckoutVolumes({ ...worktree, production: true }, ['db']), []);
    for (const mode of ['empty', 'share']) {
      const { worktree: other } = await mainAndWorktree(`worktrees: {volumes: ${mode}}\n`);
      assert.deepEqual(await seedCheckoutVolumes(other, ['db']), []);
    }
    assert.deepEqual((await state()).copies, []);
  });
});

describe('a container an interrupted copy left paused', () => {
  it('is unpaused by a later command once its copier is gone, and only then', async () => {
    await setState({ containers: [{ name: 'main-db', project: '/main', volumes: [], paused: true }, { name: 'busy-db', project: '/main', volumes: [], paused: true }] });
    const records = path.join(dir, 'global', 'paused');
    await write(path.join(records, 'main-db.json'), JSON.stringify({ container: 'main-db', pid: 2 ** 22 + 1, host: os.hostname(), startToken: null }));
    await write(path.join(records, 'busy-db.json'), JSON.stringify({ container: 'busy-db', pid: process.pid, host: os.hostname(), startToken: null }));

    assert.deepEqual(await unpauseLeftovers(), ['main-db']);
    const after = await state();
    assert.deepEqual(after.containers.map((c) => c.paused), [false, true], 'a live copier keeps its pause');
    assert.deepEqual(await fs.readdir(records), ['busy-db.json']);
  });
});

describe('generated secrets of a Workler clone', () => {
  it('reads the source value without writing there, and keeps its own once it has one', async () => {
    const source = path.join(dir, 'source');
    const clone = path.join(dir, 'clone');
    await write(path.join(clone, '.git', 'config'), `[core]\n\tbare = false\n[workler]\n\troot = ${source}\n`);
    await write(path.join(clone, 'portler.yml'), `env:\n  KEY: { generate: true }\n${YML}`);
    const sourceValue = generatedSecret(source, 'KEY');

    const config = await loadConfig(clone);
    assert.deepEqual([config.volumeRoot, config.checkoutSource, config.secretsSource], [clone, source, source]);
    assert.equal(generatedSecret(config.volumeRoot, 'KEY', config.secretsSource), sourceValue);
    assert.deepEqual(await fs.readdir(path.join(dir, 'global', 'secrets')), [path.basename(path.dirname(generatedSecretFile(source, 'KEY')))], 'nothing is written for the clone');

    const own = generatedSecret(clone, 'OTHER', source);
    assert.equal(await fs.readFile(generatedSecretFile(source, 'OTHER'), 'utf8').catch(() => 'absent'), 'absent', 'nothing is written to the source');
    assert.equal(generatedSecret(clone, 'OTHER', source), own, 'a key the source lacks is generated once for the clone');
  });
});

describe('volumes of removed checkouts', () => {
  it('lists each checkout, and prunes only volumes of a gone one, with --yes', async () => {
    const { main } = await mainAndWorktree();
    const wtVolume = `${projectVolumePrefix(path.join(dir, 'wt'))}data`;
    const goneDir = path.join(dir, 'gone-wt');
    const goneVolume = `${projectVolumePrefix(goneDir)}data`;
    const busyDir = path.join(dir, 'busy-wt');
    const busyVolume = `${projectVolumePrefix(busyDir)}data`;
    const label = (checkout: string) => ({ 'portler.project': checkout, 'portler.source': main.projectDir });
    await setState({
      volumes: {
        [wtVolume]: label(path.join(dir, 'wt')),
        [goneVolume]: label(goneDir),
        [busyVolume]: label(busyDir),
        'portler-not-named-for-it-data': label(goneDir),
      },
      containers: [{ name: 'busy-db', project: busyDir, volumes: [busyVolume] }],
    });

    const listed = await linkedCheckoutVolumes(main);
    assert.deepEqual(listed.map((v) => [v.fullName, v.status]), [[busyVolume, 'gone'], [goneVolume, 'gone'], [wtVolume, 'exists']]);

    // The worktree folder is gone but git still lists it: not gone yet.
    await fs.rm(path.join(dir, 'wt'), { recursive: true });
    assert.equal((await linkedCheckoutVolumes(main)).find((v) => v.fullName === wtVolume)?.status, 'missing');

    assert.equal(await pruneCheckoutVolumes(main, false), 0);
    assert.ok(goneVolume in (await state()).volumes, 'without --yes nothing is deleted');
    assert.equal(await pruneCheckoutVolumes(main, true), 0);
    assert.deepEqual(Object.keys((await state()).volumes).sort(), [busyVolume, wtVolume, 'portler-not-named-for-it-data'].sort());
  });
});
