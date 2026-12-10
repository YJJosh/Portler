import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../src/config/loader.ts';
import { projectVolumePrefix } from '../src/config/naming.ts';
import { generatedSecret, generatedSecretFile } from '../src/env/generated-secrets.ts';
import { linkedCheckoutVolumes, pruneCheckoutVolumes } from '../src/volumes/checkouts.ts';
import { unpauseLeftovers, whilePaused } from '../src/volumes/pause.ts';
import { seedCheckoutVolumes } from '../src/volumes/seed.ts';
import { copyBatchPath, copyRecordPath, dropCopyRecord, ensureCopyImage, forkVolume } from '../src/volumes/manager.ts';
import { resetNetworkSettings } from '../src/net/settings.ts';
import type { PortlerConfig } from '../src/types/index.ts';

// A fake `docker` keeping volumes and containers in state.json. `run` (the copy) records which containers using
// the source were paused at that moment; with hangCopy it runs until `kill`.
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.env.FAKE_DOCKER_STATE;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args.join(' '));
// Atomic: copies of this script can run at the same time (docker ps for several volumes).
const save = () => { fs.writeFileSync(file + '.' + process.pid, JSON.stringify(state)); fs.renameSync(file + '.' + process.pid, file); };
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
if (a === 'image' && b === 'inspect') finish(state.noImage ? 1 : 0);
const byRef = (ref) => state.containers.find((x) => x.name === ref || x.id === ref);
if (a === 'pause' || a === 'unpause') {
  const c = byRef(b);
  if (!c || c.paused === (a === 'pause')) finish(1, 'cannot ' + a);
  c.paused = a === 'pause';
  finish(a === 'pause' && state.pauseFails ? 1 : 0, a === 'pause' && state.pauseFails ? 'context canceled' : '');
}
if (a === 'inspect') {
  if (state.daemonDown) finish(1, 'Cannot connect to the Docker daemon');
  const c = byRef(args.at(-1));
  if (!c) finish(1, 'Error: No such container: ' + args.at(-1));
  const format = args[args.indexOf('--format') + 1];
  out(format.replace('{{.Id}}', c.id).replace('{{.State.Paused}}', String(!!c.paused)));
  finish();
}
if (a === 'kill') {
  if (state.killFailures > 0) { state.killFailures -= 1; finish(1, 'Error: No such container: ' + b); }
  state.killed = b;
  finish();
}
if (a === 'run') {
  const from = args[args.indexOf('-v') + 1].split(':')[0];
  state.copies.push({ from, allPaused: users(from).filter((c) => !c.name.startsWith('copy')).every((c) => c.paused) });
  if (state.failCopyFrom === from) { state.failCopyFrom = undefined; finish(1, 'disk full'); }
  if (!state.hangCopy) finish();
  save();
  const name = args[args.indexOf('--name') + 1];
  setInterval(() => {
    const now = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (now.killed === name) process.exit(137);
  }, 20);
} else {
  finish();
}
`;

let dir: string;
let statePath: string;
let saved: Record<string, string | undefined>;

interface FakeState {
  volumes: Record<string, Record<string, string>>;
  containers: Array<{ name: string; id?: string; project?: string; service?: string; volumes: string[]; paused?: boolean }>;
  daemonDown?: boolean;
  hangCopy?: boolean;
  killed?: string;
  killFailures?: number;
  failCopyFrom?: string;
  noImage?: boolean;
  pauseFails?: boolean;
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
  await write(path.join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n');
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
      containers: [{ name: 'main-db', id: 'aaaaaaaaaaaa1', project: main.projectDir, service: 'db', volumes: [source] }],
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

    // A copy interrupted after the target was created is made again, not taken as done.
    const targetName = `${projectVolumePrefix(worktree.projectDir)}data`;
    await setState({ volumes: { ...(await state()).volumes, [targetName]: { ...target!, 'portler.fork-attempt': 'cut-short' } } });
    await write(path.join(dir, 'global', 'copies', 'batch-old'), '');
    await write(path.join(dir, 'global', 'copies', `${targetName}.json`), JSON.stringify({ attempt: 'cut-short', batch: 'old' }));
    assert.deepEqual(await seedCheckoutVolumes(worktree, ['db']), ['data']);
    assert.equal((await state()).copies.length, 2);
    assert.deepEqual(await fs.readdir(path.join(dir, 'global', 'copies')), []);
    // One whose attempt cannot be proven is left for the user.
    await write(path.join(dir, 'global', 'copies', `${targetName}.json`), JSON.stringify({ attempt: 'someone-else' }));
    await assert.rejects(seedCheckoutVolumes(worktree, ['db']), /copy of @data .* was interrupted.*portler volumes remove/);
  });

  it('points to prune once volumes of three removed checkouts pile up', async () => {
    const { main, worktree } = await mainAndWorktree();
    const gone = (name: string) => path.join(dir, name);
    const volumes: FakeState['volumes'] = { [`${projectVolumePrefix(main.projectDir)}data`]: { 'portler.project': main.projectDir } };
    for (const name of ['gone-a', 'gone-b']) volumes[`${projectVolumePrefix(gone(name))}data`] = { 'portler.project': gone(name), 'portler.source': main.projectDir };
    await setState({ volumes });
    const output: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string) => (output.push(String(chunk)), true)) as typeof process.stdout.write;
    try {
      await seedCheckoutVolumes(worktree, ['db']);
      assert.ok(!output.join('').includes('portler volumes prune'), 'two are no pile yet');
      await setState({ volumes: { [`${projectVolumePrefix(gone('gone-c'))}data`]: { 'portler.project': gone('gone-c'), 'portler.source': main.projectDir }, ...volumes } });
      await seedCheckoutVolumes(worktree, ['db']);
      assert.match(output.join(''), new RegExp(`3 volumes of 3 removed checkouts of ${main.projectDir} still take disk space.*"portler volumes prune --yes"`));
    } finally {
      process.stdout.write = write;
    }
  });

  it('stops the copy on a signal, removes the partial copy and unpauses the source', async () => {
    const { main, worktree } = await mainAndWorktree();
    const source = `${projectVolumePrefix(main.projectDir)}data`;
    await setState({
      volumes: { [source]: { 'portler.project': main.projectDir } },
      containers: [{ name: 'main-db', id: 'aaaaaaaaaaaa1', project: main.projectDir, volumes: [source] }],
      hangCopy: true,
      // Ctrl-C can come before the copy container exists.
      killFailures: 2,
    });
    const abort = new AbortController();
    const seeding = seedCheckoutVolumes(worktree, ['db'], abort.signal);
    while ((await state()).copies.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    abort.abort('SIGINT');
    await assert.rejects(seeding, /copying volume data was interrupted \(SIGINT\)/);
    const after = await state();
    assert.match(after.killed ?? '', /^portler-copy-/);
    assert.equal(after.containers[0]!.paused, false);
    assert.equal(after.volumes[`${projectVolumePrefix(worktree.projectDir)}data`], undefined, 'the partial copy is rolled back');
    await assert.rejects(seedCheckoutVolumes(worktree, ['db'], abort.signal), /SIGINT/, 'an aborted up does not start a copy');
    assert.equal((await state()).copies.length, 1);
    assert.equal((await state()).calls.filter((call) => call.startsWith('kill ')).length, 3, 'docker kill is retried');
    assert.deepEqual(await fs.readdir(path.join(dir, 'global', 'copies')), [], 'a rolled-back copy leaves nothing to redo');
  });

  it('unpauses a container whose docker pause failed after Docker paused it', async () => {
    const { main, worktree } = await mainAndWorktree();
    const source = `${projectVolumePrefix(main.projectDir)}data`;
    await setState({
      volumes: { [source]: { 'portler.project': main.projectDir } },
      containers: [{ name: 'main-db', id: 'aaaaaaaaaaaa1', project: main.projectDir, volumes: [source] }],
      pauseFails: true,
    });
    await assert.rejects(seedCheckoutVolumes(worktree, ['db']), /could not pause container main-db/);
    assert.equal((await state()).containers[0]!.paused, false);
    assert.deepEqual(await fs.readdir(path.join(dir, 'global', 'paused')), []);
  });

  it('copies a whole interrupted batch again when up starts only some of its services', async () => {
    const twoServices = "services:\n  db:\n    image: postgres\n    volumes: ['@data:/var/lib/data']\n  log:\n    image: postgres\n    volumes: ['@wal:/var/lib/wal']\n";
    const { main, worktree } = await mainAndWorktree();
    await write(path.join(worktree.projectDir, 'portler.yml'), twoServices);
    const config = await loadConfig(worktree.projectDir);
    const own = (name: string) => `${projectVolumePrefix(worktree.projectDir)}${name}`;
    const from = (name: string) => `${projectVolumePrefix(main.projectDir)}${name}`;
    const labels = (name: string, attempt: string) => ({ 'portler.project': worktree.projectDir, 'portler.fork-attempt': attempt, 'portler.volume': name });
    await setState({ volumes: {
      [from('data')]: { 'portler.project': main.projectDir }, [from('wal')]: { 'portler.project': main.projectDir },
      [own('data')]: labels('data', 'a1'), [own('wal')]: labels('wal', 'a2'),
    } });
    const copies = path.join(dir, 'global', 'copies');
    await write(path.join(copies, 'batch-cut'), '');
    await write(path.join(copies, `${own('data')}.json`), JSON.stringify({ attempt: 'a1', batch: 'cut', name: 'data' }));
    await write(path.join(copies, `${own('wal')}.json`), JSON.stringify({ attempt: 'a2', batch: 'cut', name: 'wal' }));
    assert.deepEqual((await seedCheckoutVolumes(config, ['db'])).sort(), ['data', 'wal']);
    assert.deepEqual((await state()).copies.map((copy) => copy.from).sort(), [from('data'), from('wal')]);
    assert.deepEqual(await fs.readdir(copies), []);
  });

  it('copies the rest of an interrupted batch again after the started service\'s own copy was already dropped', async () => {
    const twoServices = "services:\n  db:\n    image: postgres\n    volumes: ['@data:/var/lib/data']\n  log:\n    image: postgres\n    volumes: ['@wal:/var/lib/wal']\n";
    const { main, worktree } = await mainAndWorktree();
    await write(path.join(worktree.projectDir, 'portler.yml'), twoServices);
    const config = await loadConfig(worktree.projectDir);
    const own = (name: string) => `${projectVolumePrefix(worktree.projectDir)}${name}`;
    const from = (name: string) => `${projectVolumePrefix(main.projectDir)}${name}`;
    // @data's partial copy and its record were removed; @wal still waits to be copied again with it.
    await setState({ volumes: {
      [from('data')]: { 'portler.project': main.projectDir }, [from('wal')]: { 'portler.project': main.projectDir },
      [own('wal')]: { 'portler.project': worktree.projectDir, 'portler.fork-attempt': 'a2', 'portler.volume': 'wal' },
    } });
    const copies = path.join(dir, 'global', 'copies');
    await write(path.join(copies, 'batch-cut'), '');
    await write(path.join(copies, `${own('wal')}.json`), JSON.stringify({ attempt: 'a2', batch: 'cut', name: 'wal' }));
    assert.deepEqual((await seedCheckoutVolumes(config, ['db'])).sort(), ['data', 'wal']);
    assert.deepEqual((await state()).copies.map((copy) => copy.from).sort(), [from('data'), from('wal')]);
    assert.deepEqual(await fs.readdir(copies), []);
  });

  it('keeps a batch marker while another record of the batch cannot be read', async () => {
    if (process.getuid?.() === 0) return;
    await write(copyBatchPath('b'), '');
    await write(copyRecordPath('portler-x-1-a'), JSON.stringify({ attempt: '1', batch: 'b' }));
    await write(copyRecordPath('portler-x-1-b'), JSON.stringify({ attempt: '2', batch: 'b' }));
    await fs.chmod(copyRecordPath('portler-x-1-b'), 0o000);
    await dropCopyRecord('portler-x-1-a');
    assert.ok(await fs.stat(copyBatchPath('b')).then(() => true, () => false));
    await fs.chmod(copyRecordPath('portler-x-1-b'), 0o600);
    await dropCopyRecord('portler-x-1-b');
    assert.equal(await fs.stat(copyBatchPath('b')).then(() => true, () => false), false);
  });

  it('leaves a container that was paused already paused', async () => {
    const { main, worktree } = await mainAndWorktree();
    const source = `${projectVolumePrefix(main.projectDir)}data`;
    await setState({
      volumes: { [source]: { 'portler.project': main.projectDir } },
      containers: [{ name: 'main-db', id: 'aaaaaaaaaaaa1', project: main.projectDir, volumes: [source], paused: true }],
    });
    assert.deepEqual(await seedCheckoutVolumes(worktree, ['db']), ['data']);
    assert.equal((await state()).containers[0]!.paused, true);
    assert.equal((await state()).calls.some((call) => call.startsWith('pause') || call.startsWith('unpause')), false);
  });

  it('copies all volumes again when a batch was cut short, so they stay one point in time', async () => {
    const twoVolumes = "services:\n  db:\n    image: postgres\n    volumes: ['@data:/var/lib/data', '@wal:/var/lib/wal']\n";
    const { main, worktree } = await mainAndWorktree();
    await write(path.join(worktree.projectDir, 'portler.yml'), twoVolumes);
    const config = await loadConfig(worktree.projectDir);
    const data = `${projectVolumePrefix(main.projectDir)}data`;
    const wal = `${projectVolumePrefix(main.projectDir)}wal`;
    await setState({ volumes: { [data]: { 'portler.project': main.projectDir }, [wal]: { 'portler.project': main.projectDir } }, failCopyFrom: wal });
    await assert.rejects(seedCheckoutVolumes(config, ['db']), /disk full/);
    const ownData = `${projectVolumePrefix(worktree.projectDir)}data`;
    assert.equal(ownData in (await state()).volumes, false, 'the finished copy of the batch is undone too');
    assert.deepEqual(await fs.readdir(path.join(dir, 'global', 'copies')), []);
    assert.deepEqual(await seedCheckoutVolumes(config, ['db']), ['data', 'wal'], 'both are copied again');
    assert.deepEqual((await state()).copies.map((copy) => copy.from), [data, wal, data, wal]);

    // A record whose batch marker is gone belongs to a batch that finished: nothing to redo.
    await write(path.join(dir, 'global', 'copies', `${ownData}.json`), JSON.stringify({ attempt: 'x', batch: 'done-batch' }));
    assert.deepEqual(await seedCheckoutVolumes(config, ['db']), []);
    assert.deepEqual(await fs.readdir(path.join(dir, 'global', 'copies')), []);

    // A record Portler cannot read proves no attempt: the target is left for the user.
    await write(path.join(dir, 'global', 'copies', `${ownData}.json`), '{"attempt"');
    await assert.rejects(seedCheckoutVolumes(config, ['db']), /interrupted.*portler volumes remove/);
    // `empty` does not start on part of a copy either.
    await write(path.join(worktree.projectDir, 'portler.yml'), `worktrees: {volumes: empty}\n${twoVolumes}`);
    await assert.rejects(seedCheckoutVolumes(await loadConfig(worktree.projectDir), ['db']), /holds part of an interrupted copy/);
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
    await setState({
      containers: [
        { name: 'main-db', id: 'aaaaaaaaaaaa1', volumes: [], paused: true },
        { name: 'busy-db', id: 'bbbbbbbbbbbb2', volumes: [], paused: true },
        // Took over the name of a container that was paused and is gone.
        { name: 'old-db', id: 'cccccccccccc4', volumes: [], paused: true },
      ],
    });
    const records = path.join(dir, 'global', 'paused');
    const record = (container: string, id: string, pid: number) => write(path.join(records, `${id}.json`), JSON.stringify({ container, id, pid, host: os.hostname(), startToken: null }));
    await record('main-db', 'aaaaaaaaaaaa1', 2 ** 22 + 1);
    await record('busy-db', 'bbbbbbbbbbbb2', process.pid);
    await record('old-db', 'cccccccccccc3', 2 ** 22 + 1);
    // A pause asked for just now by a copier that died may still land.
    await write(path.join(records, 'dddddddddddd5.json'), JSON.stringify({ container: 'late-db', id: 'dddddddddddd5', pid: 2 ** 22 + 1, host: os.hostname(), startToken: null, at: Date.now() }));
    await setState({ containers: [...(await state()).containers, { name: 'late-db', id: 'dddddddddddd5', volumes: [] }] });

    await setState({ daemonDown: true });
    assert.deepEqual(await unpauseLeftovers(), []);
    assert.equal((await fs.readdir(records)).length, 4, 'records stay while Docker cannot answer');
    await setState({ daemonDown: false });

    assert.deepEqual(await unpauseLeftovers(), ['main-db']);
    const after = await state();
    assert.deepEqual(after.containers.map((c) => c.paused), [false, true, true, undefined], 'a live copier keeps its pause; a new container with the old name is not touched');
    assert.deepEqual((await fs.readdir(records)).sort(), ['bbbbbbbbbbbb2.json', 'dddddddddddd5.json']);
    // Another engine's record: this engine does not know the ID, so it leaves the record for that engine.
    await write(path.join(records, 'eeeeeeeeeeee6.json'), JSON.stringify({ container: 'pod-db', id: 'eeeeeeeeeeee6', pid: 2 ** 22 + 1, host: os.hostname(), startToken: null, engine: 'podman' }));
    assert.deepEqual(await unpauseLeftovers(), []);
    assert.ok((await fs.readdir(records)).includes('eeeeeeeeeeee6.json'));
  });
});

describe('a copy in progress, seen from a shell with another time zone', () => {
  it('keeps the source paused: the copier is recognised whatever TZ and LC_ALL the reader has', async () => {
    // macOS reads start times with ps, whose output depends on TZ and LC_ALL; Linux ps does too, so this runs anywhere.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const env = { TZ: process.env.TZ, LC_ALL: process.env.LC_ALL };
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    try {
      await setState({ containers: [{ name: 'main-db', id: 'aaaaaaaaaaaa1', volumes: [] }] });
      process.env.TZ = 'Asia/Tokyo';
      const seen = await whilePaused(['main-db'], async () => {
        const [file] = await fs.readdir(path.join(dir, 'global', 'paused'));
        const record = JSON.parse(await fs.readFile(path.join(dir, 'global', 'paused', file!), 'utf8')) as Record<string, unknown>;
        assert.equal(record.startToken, null, 'Portler before startTime never unpauses under it');
        assert.equal(typeof record.startTime, 'string');
        process.env.TZ = 'America/New_York';
        process.env.LC_ALL = 'C';
        return unpauseLeftovers();
      });
      assert.deepEqual(seen, [], 'nothing is unpaused while the copier runs');

      // A record from before startTime holds a token in its writer's time zone: a live pid keeps the pause.
      await setState({ containers: [{ name: 'old-db', id: 'bbbbbbbbbbbb2', volumes: [], paused: true }] });
      await write(path.join(dir, 'global', 'paused', 'bbbbbbbbbbbb2.json'), JSON.stringify({ container: 'old-db', id: 'bbbbbbbbbbbb2', pid: process.pid, host: os.hostname(), startToken: 'Thu Dec 10 01:02:03 2026 1' }));
      assert.deepEqual(await unpauseLeftovers(), []);
      assert.equal((await state()).calls.filter((call) => call.startsWith('unpause')).length, 1, 'only the copier itself unpauses, once done');
    } finally {
      Object.defineProperty(process, 'platform', platform);
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('generated secrets of a Workler clone', () => {
  it('reads the source value without writing there, and keeps its own once it has one', async () => {
    const source = path.join(dir, 'source');
    const clone = path.join(dir, 'clone');
    await write(path.join(clone, '.git', 'config'), `[core]\n\tbare = false\n[workler]\n\troot = ${source}\n`);
    await write(path.join(source, '.git', 'config'), `[workler-workspace "clone"]\n\tpath = ${clone}\n`);
    await write(path.join(clone, 'portler.yml'), `env:\n  KEY: { generate: true }\n${YML}`);
    const sourceValue = generatedSecret(source, 'KEY');

    const config = await loadConfig(clone);
    assert.deepEqual([config.volumeRoot, config.checkoutSource, config.secretsSource], [clone, source, source]);
    assert.equal(generatedSecret(config.volumeRoot, 'KEY', config.secretsSource), sourceValue);
    await fs.rm(generatedSecretFile(source, 'KEY'));
    assert.equal(generatedSecret(clone, 'KEY', source), sourceValue, 'the clone keeps the value it took when the source loses it');

    const own = generatedSecret(clone, 'OTHER', source);
    assert.equal(await fs.readFile(generatedSecretFile(source, 'OTHER'), 'utf8').catch(() => 'absent'), 'absent', 'nothing is written to the source');
    assert.equal(generatedSecret(clone, 'OTHER', source), own, 'a key the source lacks is generated once for the clone');
  });

  it('reads the value a git worktree source keeps under its main checkout', async () => {
    const { main, worktree } = await mainAndWorktree();
    assert.equal(worktree.secretsRoot, main.projectDir);
    const clone = path.join(worktree.projectDir, '.workspaces', 'ws');
    await write(path.join(clone, '.git', 'config'), `[workler]\n\troot = ${worktree.projectDir}\n`);
    await write(path.join(clone, 'portler.yml'), YML);
    const sourceValue = generatedSecret(worktree.secretsRoot!, 'KEY', worktree.secretsSource);

    const config = await loadConfig(clone);
    assert.deepEqual([config.checkoutSource, config.secretsSource], [worktree.projectDir, main.projectDir]);
    assert.equal(generatedSecret(config.secretsRoot ?? config.volumeRoot, 'KEY', config.secretsSource), sourceValue);
  });
});

describe('volumes of removed checkouts', () => {
  it('counts nothing as gone while the source is offline', async () => {
    const { main } = await mainAndWorktree();
    const goneDir = path.join(dir, 'gone-wt');
    await setState({ volumes: { [`${projectVolumePrefix(goneDir)}data`]: { 'portler.project': goneDir, 'portler.source': main.projectDir } } });
    assert.equal((await linkedCheckoutVolumes(main))[0]?.status, 'gone');
    await fs.rename(main.projectDir, path.join(dir, 'offline'));
    assert.equal((await linkedCheckoutVolumes(main))[0]?.status, 'missing');
  });

  it('counts nothing as gone while a separate git dir is offline', async () => {
    const main = path.join(dir, 'main');
    const gitDir = path.join(dir, 'sep.git');
    await write(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    await write(path.join(main, '.git'), `gitdir: ${gitDir}\n`);
    await write(path.join(main, 'portler.yml'), YML);
    const config = await loadConfig(main);
    const goneDir = path.join(dir, 'gone-wt');
    await setState({ volumes: { [`${projectVolumePrefix(goneDir)}data`]: { 'portler.project': goneDir, 'portler.source': main } } });
    assert.equal((await linkedCheckoutVolumes(config))[0]?.status, 'gone');
    await fs.rename(gitDir, path.join(dir, 'offline.git'));
    assert.equal((await linkedCheckoutVolumes(config))[0]?.status, 'missing');
  });

  it('places a clone made from a worktree by the worktree, not the main checkout', async () => {
    const { worktree } = await mainAndWorktree();
    const wtWeb = path.join(worktree.projectDir, 'apps', 'web');
    await write(path.join(wtWeb, 'portler.yml'), YML);
    const config = await loadConfig(wtWeb);
    const clone = path.join(dir, 'clone');
    await write(path.join(clone, 'README'), '');
    const cloneWeb = path.join(clone, 'apps', 'web');
    await setState({ volumes: { [`${projectVolumePrefix(cloneWeb)}data`]: { 'portler.project': cloneWeb, 'portler.source': wtWeb } } });
    assert.equal((await linkedCheckoutVolumes({ ...config, checkoutSource: undefined }))[0]?.status, 'missing', 'the clone is there; only apps/web moved');
  });

  for (const bareName of ['repo.git', path.join('project', '.git')]) it(`reads git's list of a bare repository (${bareName}) for a portler.yml in a subfolder`, async () => {
    const bare = path.join(dir, bareName);
    await write(path.join(bare, 'config'), '[core]\n\tbare = true\n');
    await write(path.join(bare, 'HEAD'), 'ref: refs/heads/main\n');
    await fs.mkdir(path.join(bare, 'objects'));
    await fs.mkdir(path.join(bare, 'refs'));
    for (const name of ['wta', 'wtb']) {
      await write(path.join(bare, 'worktrees', name, 'commondir'), '../..\n');
      await write(path.join(bare, 'worktrees', name, 'gitdir'), `${path.join(dir, name, '.git')}\n`);
      await write(path.join(dir, name, '.git'), `gitdir: ${path.join(bare, 'worktrees', name)}\n`);
    }
    const wtaWeb = path.join(dir, 'wta', 'apps', 'web');
    await write(path.join(wtaWeb, 'portler.yml'), YML);
    const config = await loadConfig(wtaWeb);
    // A bare repository in a `.git` folder is the main checkout of the folder holding it, as git sees it.
    assert.equal(config.checkoutSource, path.join(path.basename(bare) === '.git' ? path.dirname(bare) : bare, 'apps', 'web'));
    const wtbWeb = path.join(dir, 'wtb', 'apps', 'web');
    await setState({ volumes: { [`${projectVolumePrefix(wtbWeb)}data`]: { 'portler.project': wtbWeb, 'portler.source': config.checkoutSource! } } });
    await fs.rm(path.join(dir, 'wtb'), { recursive: true });
    assert.equal((await linkedCheckoutVolumes(config))[0]?.status, 'missing', 'git still lists wtb');
    await fs.rm(path.join(bare, 'worktrees', 'wtb'), { recursive: true });
    assert.equal((await linkedCheckoutVolumes(config))[0]?.status, 'gone');
  });

  it('sees a removed checkout as gone when its portler.yml is in a subfolder', async () => {
    const mainWeb = path.join(dir, 'main', 'apps', 'web');
    await write(path.join(dir, 'main', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await write(path.join(mainWeb, 'portler.yml'), YML);
    // A project folder named like a git file.
    await fs.mkdir(path.join(mainWeb, 'config'));
    const main = await loadConfig(mainWeb);
    const removed = path.join(dir, 'removed', 'apps', 'web');
    const half = path.join(dir, 'half', 'apps', 'web');
    await fs.mkdir(path.join(dir, 'half'));
    const label = (checkout: string) => ({ 'portler.project': checkout, 'portler.source': mainWeb });
    await setState({ volumes: { [`${projectVolumePrefix(removed)}data`]: label(removed), [`${projectVolumePrefix(half)}data`]: label(half) } });
    const status = Object.fromEntries((await linkedCheckoutVolumes(main)).map((v) => [v.checkout, v.status]));
    assert.deepEqual(status, { [removed]: 'gone', [half]: 'missing' });
  });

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

    // The worktree folder is gone but git still lists it (with a path relative to its entry): not gone yet.
    await write(path.join(dir, 'main', '.git', 'worktrees', 'wt', 'gitdir'), '../../../../wt/.git\n');
    await fs.rm(path.join(dir, 'wt'), { recursive: true });
    assert.equal((await linkedCheckoutVolumes(main)).find((v) => v.fullName === wtVolume)?.status, 'missing');
    // A folder named `worktrees`, or a file named HEAD, in the project is not git's.
    await write(path.join(dir, 'main', 'worktrees', 'note'), '');
    await write(path.join(dir, 'main', 'HEAD'), '');
    await write(path.join(dir, 'main', 'config'), '[demo]\n\tbare = true\n');
    assert.equal((await linkedCheckoutVolumes(main)).find((v) => v.fullName === wtVolume)?.status, 'missing');
    // One removed with its own parent folder (`worktrees/<id>/<repo>`) is gone.
    const nested = path.join(dir, 'id', 'clone');
    const nestedVolume = `${projectVolumePrefix(nested)}data`;
    await setState({ volumes: { ...(await state()).volumes, [nestedVolume]: label(nested) } });
    assert.equal((await linkedCheckoutVolumes(main)).find((v) => v.fullName === nestedVolume)?.status, 'gone');
    const mountPoint = path.join(dir, 'mnt');
    await fs.mkdir(mountPoint);
    const onMountPoint = path.join(mountPoint, 'clone');
    await setState({ volumes: { ...(await state()).volumes, [`${projectVolumePrefix(onMountPoint)}data`]: label(onMountPoint) } });
    assert.equal((await linkedCheckoutVolumes(main)).find((v) => v.checkout === onMountPoint)?.status, 'missing', 'an empty parent is a Linux mount point');
    // One Portler may not look into is not gone.
    const locked = path.join(dir, 'locked');
    const hidden = path.join(locked, 'clone');
    await fs.mkdir(hidden, { recursive: true });
    await setState({ volumes: { ...(await state()).volumes, [`${projectVolumePrefix(hidden)}data`]: label(hidden) } });
    await fs.chmod(locked, 0o000);
    try {
      if (process.getuid?.() !== 0) assert.equal((await linkedCheckoutVolumes(main)).find((v) => v.checkout === hidden)?.status, 'missing');
    } finally {
      await fs.chmod(locked, 0o700);
    }

    assert.equal(await pruneCheckoutVolumes(main, false), 0);
    assert.ok(goneVolume in (await state()).volumes, 'without --yes nothing is deleted');
    assert.equal(await pruneCheckoutVolumes(main, true), 0);
    assert.deepEqual(Object.keys((await state()).volumes).sort(), [busyVolume, wtVolume, `${projectVolumePrefix(hidden)}data`, `${projectVolumePrefix(onMountPoint)}data`, 'portler-not-named-for-it-data'].sort());
  });
});

describe('the copy container\'s image', () => {
  it('comes through the registry mirror an image rule names, tagged as alpine:3', async () => {
    const state = JSON.parse(await fs.readFile(statePath, 'utf8')) as FakeState;
    await fs.writeFile(statePath, JSON.stringify({ ...state, noImage: true }));
    const previous = process.env.PORTLER_IMAGE_REPLACEMENTS;
    process.env.PORTLER_IMAGE_REPLACEMENTS = '{"docker.io/": "mirror.example.com/hub/"}';
    try {
      await ensureCopyImage();
    } finally {
      if (previous === undefined) delete process.env.PORTLER_IMAGE_REPLACEMENTS;
      else process.env.PORTLER_IMAGE_REPLACEMENTS = previous;
      resetNetworkSettings();
    }
    const { calls } = JSON.parse(await fs.readFile(statePath, 'utf8')) as { calls: string[] };
    assert.deepEqual(calls, ['image inspect alpine:3', 'pull mirror.example.com/hub/library/alpine:3', 'tag mirror.example.com/hub/library/alpine:3 alpine:3']);
  });

  it('is pulled, tagged and run under the same name with Podman, which stores a bare tag as localhost/', async () => {
    const state = JSON.parse(await fs.readFile(statePath, 'utf8')) as FakeState;
    await fs.writeFile(statePath, JSON.stringify({ ...state, noImage: true }));
    await fs.copyFile(path.join(dir, 'bin', 'docker'), path.join(dir, 'bin', 'podman'));
    const previous = { replacements: process.env.PORTLER_IMAGE_REPLACEMENTS, engine: process.env.PORTLER_CONTAINER_ENGINE };
    process.env.PORTLER_IMAGE_REPLACEMENTS = '{"docker.io/": "mirror.example.com/hub/"}';
    process.env.PORTLER_CONTAINER_ENGINE = 'podman';
    try {
      await ensureCopyImage();
    } finally {
      for (const [key, value] of [['PORTLER_IMAGE_REPLACEMENTS', previous.replacements], ['PORTLER_CONTAINER_ENGINE', previous.engine]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetNetworkSettings();
    }
    const { calls } = JSON.parse(await fs.readFile(statePath, 'utf8')) as { calls: string[] };
    assert.deepEqual(calls, ['image inspect docker.io/library/alpine:3', 'pull mirror.example.com/hub/library/alpine:3', 'tag mirror.example.com/hub/library/alpine:3 docker.io/library/alpine:3']);
  });

  it('comes through a mirror from the user config for "portler volumes fork" too', async () => {
    const { main } = await mainAndWorktree();
    const source = `${projectVolumePrefix(main.projectDir)}data`;
    await setState({ noImage: true, volumes: { [source]: { 'portler.project': main.projectDir, 'portler.volume': 'data' } } });
    await write(path.join(dir, 'global', 'config.yml'), 'mirrors:\n  images:\n    "docker.io/": "mirror.example.com/hub/"\n');
    resetNetworkSettings();
    try {
      await forkVolume(main, 'data', 'feature');
    } finally {
      resetNetworkSettings();
    }
    const calls = (await state()).calls;
    assert.ok(calls.includes('pull mirror.example.com/hub/library/alpine:3'), calls.join('\n'));
    assert.ok(calls.includes('tag mirror.example.com/hub/library/alpine:3 alpine:3'));
    assert.ok(calls.indexOf('tag mirror.example.com/hub/library/alpine:3 alpine:3') < calls.findIndex((call) => call.startsWith('run ')), 'pulled before the copy runs');
  });
});
