/** `checkout` in `ps --all --json` and `volumes --all --json`: which project each git worktree and Workler workspace belongs to. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Checkout } from '../src/cli/known-projects.ts';
import { recordKnownProject } from '../src/cli/known-projects.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const previousGlobal = process.env.PORTLER_GLOBAL_DIR;
let root: string;
let shop: string;

const DOCKER = `#!/usr/bin/env node
const args = process.argv.slice(2);
const labels = JSON.parse(process.env.MOCK_LABELS);
if (args[0] === 'version') { console.log('29.0.0'); process.exit(0); }
if (args[0] === 'volume' && args[1] === 'ls') { console.log(Object.keys(labels).join('\\n')); process.exit(0); }
if (args[0] === 'volume') { for (const name of args.slice(4)) console.log(name + '\\t' + JSON.stringify(labels[name])); process.exit(0); }
if (args[0] === 'system') { console.log('[]'); process.exit(0); }
process.exit(args[0] === 'ps' ? 0 : 1);
`;

async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

async function checkout(dir: string, config: string | null = 'services: {}\n'): Promise<string> {
  await write(path.join(dir, '.git', 'config'), '[core]\n\tbare = false\n');
  if (config !== null) await write(path.join(dir, 'portler.yml'), config);
  return dir;
}

/** A clone as Workler makes it; `target` also lists it in the source, as `workler create --target` does. */
async function workspace(source: string, dir: string, name: string, target = false): Promise<string> {
  await checkout(dir);
  await write(path.join(dir, '.git', 'config'), `[workler]\n\troot = ${source}\n\tname = ${name}\n`);
  if (target) await fs.appendFile(path.join(source, '.git', 'config'), `[workler-workspace "${name}"]\n\tpath = ${dir}\n`);
  return dir;
}

async function worktree(main: string, dir: string, head: string): Promise<string> {
  const gitDir = path.join(main, '.git', 'worktrees', path.basename(dir));
  await write(path.join(gitDir, 'commondir'), '../..\n');
  await write(path.join(gitDir, 'gitdir'), `${path.join(dir, '.git')}\n`);
  await write(path.join(gitDir, 'HEAD'), `${head}\n`);
  await write(path.join(dir, '.git'), `gitdir: ${gitDir}\n`);
  await write(path.join(dir, 'portler.yml'), 'services: {}\n');
  return dir;
}

function portlerJson<T>(args: string[], labels: Record<string, Record<string, string>> = {}): T {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args, '--json'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`, MOCK_LABELS: JSON.stringify(labels) },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as T;
}

function checkoutsByDir(): Map<string, Checkout | null> {
  const { projects } = portlerJson<{ projects: Array<{ dir: string; checkout: Checkout | null }> }>(['ps', '--all']);
  return new Map(projects.map((project) => [project.dir, project.checkout]));
}

const record = (dir: string): Promise<void> => recordKnownProject(dir, path.join(dir, 'portler.yml'));

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-checkouts-')));
  process.env.PORTLER_GLOBAL_DIR = path.join(root, 'global');
  await write(path.join(root, 'bin', 'docker'), DOCKER);
  await fs.chmod(path.join(root, 'bin', 'docker'), 0o755);
  shop = await checkout(path.join(root, 'shop-folder'), 'name: shop\nuse_env: [missing.env]\nservices: {}\n');
});

after(async () => {
  if (previousGlobal === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobal;
  await fs.rm(root, { recursive: true, force: true });
});

describe('checkout in the lists of every project', () => {
  it('names the main checkout of worktrees and workspaces, also when the main checkout never ran', async () => {
    const search = await worktree(shop, path.join(root, 'shop-search'), 'ref: refs/heads/feat/search');
    const detached = await worktree(shop, path.join(root, 'shop-old'), 'a'.repeat(40));
    const flow = await workspace(shop, path.join(shop, '.workspaces', 'flow'), 'flow');
    const nested = await workspace(flow, path.join(flow, '.workspaces', 'try-2'), 'try-2');
    const elsewhere = await workspace(shop, path.join(root, 'elsewhere'), 'far', true);
    for (const dir of [search, detached, flow, nested, elsewhere]) await record(dir);

    const found = checkoutsByDir();
    const base = { main: shop, project: 'shop', source: shop, sourceName: null, target: false };
    assert.deepEqual(found.get(search), { ...base, kind: 'worktree', name: 'feat/search' });
    assert.deepEqual(found.get(detached), { ...base, kind: 'worktree', name: 'shop-old' });
    assert.deepEqual(found.get(flow), { ...base, kind: 'workspace', name: 'flow' });
    assert.deepEqual(found.get(nested), { ...base, kind: 'workspace', name: 'try-2', source: flow, sourceName: 'flow' });
    assert.deepEqual(found.get(elsewhere), { ...base, kind: 'workspace', name: 'far', target: true });
    assert.equal(found.has(shop), false, 'the main checkout never ran, so it is no row');

    await record(shop);
    assert.deepEqual(checkoutsByDir().get(shop), { kind: 'main', name: null, main: shop, project: 'shop', source: null, sourceName: null, target: false });
  });

  it('keeps a folder whose link the other side does not confirm as a project of its own', async () => {
    const claimed = await workspace(shop, path.join(root, 'claimed'), 'claimed');
    await record(claimed);
    const found = checkoutsByDir().get(claimed);
    assert.deepEqual([found?.kind, found?.main, found?.project], ['main', claimed, 'claimed']);
  });

  it('ends when two workspaces name each other as source', async () => {
    const one = path.join(root, 'ring-one');
    const two = path.join(root, 'ring-two');
    await workspace(two, one, 'one');
    await workspace(one, two, 'two', true);
    await fs.appendFile(path.join(two, '.git', 'config'), `[workler-workspace "one"]\n\tpath = ${one}\n`);
    await record(one);
    assert.equal(checkoutsByDir().get(one)?.main, two);
  });

  it('places a gone folder by what up recorded, else by its volume label, else not at all', async () => {
    const recorded = await workspace(shop, path.join(shop, '.workspaces', 'recorded'), 'recorded');
    const older = await workspace(shop, path.join(shop, '.workspaces', 'older'), 'older');
    await record(recorded);
    await record(older);
    // As a Portler that did not record checkouts left it.
    const projects = path.join(root, 'global', 'projects');
    for (const file of await fs.readdir(projects)) {
      const value = JSON.parse(await fs.readFile(path.join(projects, file), 'utf8')) as { project: string; checkout?: unknown };
      if (value.project !== older) continue;
      delete value.checkout;
      await fs.writeFile(path.join(projects, file), JSON.stringify(value));
    }
    await fs.rm(recorded, { recursive: true });
    await fs.rm(older, { recursive: true });

    const found = checkoutsByDir();
    assert.deepEqual(found.get(recorded), { kind: 'workspace', name: 'recorded', main: shop, project: 'shop', source: shop, sourceName: null, target: false });
    assert.equal(found.get(older), null);

    const flow = path.join(shop, '.workspaces', 'flow');
    const labels = {
      'portler-a': { 'portler.project': shop, 'portler.volume': 'db' },
      'portler-b': { 'portler.project': older, 'portler.volume': 'db', 'portler.source': shop },
      'portler-c': { 'portler.project': path.join(root, 'nowhere'), 'portler.volume': 'db' },
      'portler-d': { 'portler.project': 'shop', 'portler.volume': 'db' },
      'portler-e': { 'portler.project': path.join(flow, 'gone'), 'portler.volume': 'db', 'portler.source': flow },
    };
    const { volumes } = portlerJson<{ volumes: Array<{ fullName: string; checkout: Checkout | null }> }>(['volumes', '--all'], labels);
    const of = new Map(volumes.map((volume) => [volume.fullName, volume.checkout]));
    assert.deepEqual([of.get('portler-a')?.kind, of.get('portler-a')?.project], ['main', 'shop']);
    assert.deepEqual(of.get('portler-b'), { kind: null, name: 'older', main: shop, project: 'shop', source: shop, sourceName: null, target: false });
    assert.equal(of.get('portler-c'), null);
    assert.equal(of.get('portler-d'), null, 'a production name is no checkout');
    assert.deepEqual([of.get('portler-e')?.main, of.get('portler-e')?.sourceName], [shop, 'flow']);
  });
});
