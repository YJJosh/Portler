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
    assert.deepEqual(found.get(search), { ...base, dir: search, kind: 'worktree', name: 'feat/search' });
    assert.deepEqual(found.get(detached), { ...base, dir: detached, kind: 'worktree', name: 'shop-old' });
    assert.deepEqual(found.get(flow), { ...base, dir: flow, kind: 'workspace', name: 'flow' });
    assert.deepEqual(found.get(nested), { ...base, dir: nested, kind: 'workspace', name: 'try-2', source: flow, sourceName: 'flow' });
    assert.deepEqual(found.get(elsewhere), { ...base, dir: elsewhere, kind: 'workspace', name: 'far', target: true });
    assert.equal(found.has(shop), false, 'the main checkout never ran, so it is no row');

    await record(shop);
    assert.deepEqual(checkoutsByDir().get(shop), { kind: 'main', dir: shop, name: null, main: shop, project: 'shop', source: null, sourceName: null, target: false });
  });

  it('keeps a folder whose link the other side does not confirm as a project of its own', async () => {
    const claimed = await workspace(shop, path.join(root, 'claimed'), 'claimed');
    await record(claimed);
    const found = checkoutsByDir().get(claimed);
    assert.deepEqual([found?.kind, found?.main, found?.project], ['main', claimed, 'claimed']);
    // An empty or relative path in the source names no clone, whatever folder Portler runs in.
    const loose = await checkout(path.join(root, 'loose-source'));
    await write(path.join(loose, '.git', 'config'), '[workler-workspace "a"]\n\tpath =\n[workler-workspace "b"]\n\tpath = .\n');
    await workspace(loose, root, 'cwd');
    await record(root);
    assert.equal(checkoutsByDir().get(root)?.kind, 'main');
    await fs.rm(path.join(root, '.git'), { recursive: true });
  });

  it('keeps workspaces that name each other as source as projects of their own', async () => {
    const one = path.join(root, 'ring-one');
    const two = path.join(root, 'ring-two');
    await workspace(two, one, 'one');
    await workspace(one, two, 'two', true);
    await fs.appendFile(path.join(two, '.git', 'config'), `[workler-workspace "one"]\n\tpath = ${one}\n`);
    await record(one);
    await record(two);
    const self = path.join(root, 'self');
    await fs.symlink(self, path.join(root, 'self-link'));
    await workspace(path.join(root, 'self-link'), self, '');
    const blank = await workspace(shop, path.join(shop, '.workspaces', 'blank'), '');
    await fs.appendFile(path.join(blank, '.git', 'config'), '\tgroup = /tmp/example\n');
    await record(blank);
    await fs.appendFile(path.join(self, '.git', 'config'), `[workler-workspace "self"]\n\tpath = ${self}\n`);
    await record(self);
    const found = checkoutsByDir();
    assert.deepEqual([found.get(one)?.main, found.get(two)?.main], [one, two]);
    assert.equal(found.get(self)?.kind, 'main');
    assert.equal(found.get(blank)?.name, 'blank');
  });

  it('does not follow a subfolder that is a symbolic link in the main checkout to another project', async () => {
    const mono = await checkout(path.join(root, 'mono'), null);
    const other = await checkout(path.join(root, 'other'), 'name: unrelated\nservices: {}\n');
    await fs.symlink(other, path.join(mono, 'api'));
    const tree = await worktree(mono, path.join(root, 'mono-wt'), 'ref: refs/heads/wt');
    await write(path.join(tree, 'api', 'portler.yml'), 'services: {}\n');
    await record(path.join(tree, 'api'));
    const found = checkoutsByDir().get(path.join(tree, 'api'));
    assert.deepEqual([found?.name, found?.main, found?.project], ['wt', path.join(mono, 'api'), 'api']);
  });

  it('names bare repositories, reftable worktrees, and a bare repository inside another checkout', async () => {
    const bare = async (dir: string): Promise<string> => {
      for (const name of ['objects', 'refs']) await fs.mkdir(path.join(dir, name), { recursive: true });
      await write(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n');
      await write(path.join(dir, 'config'), '[core]\n\tbare = true\n');
      return dir;
    };
    const bareWorktree = async (repository: string, dir: string, head: string): Promise<string> => {
      const gitDir = path.join(repository, 'worktrees', path.basename(dir));
      await write(path.join(gitDir, 'commondir'), '../..\n');
      await write(path.join(gitDir, 'gitdir'), `${path.join(dir, '.git')}\n`);
      await write(path.join(gitDir, 'HEAD'), `${head}\n`);
      await write(path.join(dir, '.git'), `gitdir: ${gitDir}\n`);
      await record(dir);
      return dir;
    };
    const site = await bare(path.join(root, 'site', '.bare'));
    const siteMain = await bareWorktree(site, path.join(root, 'site', 'main'), 'ref: refs/heads/main');
    const kit = await bare(path.join(root, 'kit.git'));
    const kitTable = await bareWorktree(kit, path.join(root, 'kit-table'), 'ref: refs/heads/.invalid');
    const outer = await worktree(shop, path.join(root, 'shop-outer'), 'ref: refs/heads/outer');
    const inner = await bare(path.join(outer, 'inner.git'));
    const innerMain = await bareWorktree(inner, path.join(root, 'inner-main'), 'ref: refs/heads/main');
    const found = checkoutsByDir();
    assert.deepEqual([found.get(siteMain)?.project, found.get(siteMain)?.name, found.get(siteMain)?.main], ['site', 'main', site]);
    assert.deepEqual([found.get(kitTable)?.project, found.get(kitTable)?.name], ['kit', 'kit-table']);
    assert.deepEqual([found.get(innerMain)?.project, found.get(innerMain)?.main], ['inner', inner]);
  });

  it('gives the real folder of a project reached through a symbolic link', async () => {
    const real = await checkout(path.join(root, 'moved'));
    const link = path.join(root, 'before-move');
    await fs.symlink(real, link);
    await record(link);
    assert.deepEqual([checkoutsByDir().get(link)?.dir, checkoutsByDir().get(link)?.main], [real, real]);
  });

  it('reads no name through a link in .portler/, and waits for no FIFO', async () => {
    const custom = await checkout(path.join(root, 'custom'));
    await fs.mkdir(path.join(custom, '.portler'));
    await write(path.join(root, 'secret.yml'), 'name: secret\nservices: {}\n');
    await fs.symlink(path.join(root, 'secret.yml'), path.join(custom, '.portler', 'custom.yml'));
    await recordKnownProject(custom, path.join(custom, '.portler', 'custom.yml'));
    assert.equal(checkoutsByDir().get(custom)?.project, 'custom');
    const sub = path.join(custom, '.portler', 'sub');
    await fs.mkdir(sub);
    await fs.rename(path.join(custom, '.portler', 'custom.yml'), path.join(sub, 'custom.yml'));
    await recordKnownProject(custom, path.join(sub, 'custom.yml'));
    await fs.chmod(sub, 0o111);
    assert.equal(checkoutsByDir().get(custom)?.project, 'custom');
    await fs.chmod(sub, 0o755);
    await fs.rm(path.join(sub, 'custom.yml'));
    await write(path.join(sub, 'custom.yml'), 'name: preset\nservices: {}\n');
    assert.equal(checkoutsByDir().get(custom)?.project, 'preset');

    const piped = await checkout(path.join(root, 'piped'), null);
    spawnSync('mkfifo', [path.join(piped, 'portler.yml')]);
    spawnSync('mkfifo', [path.join(piped, 'config')]);
    const tree = await worktree(piped, path.join(root, 'piped-wt'), 'ref: refs/heads/wt');
    await fs.rm(path.join(piped, '.git', 'worktrees', 'piped-wt', 'HEAD'));
    spawnSync('mkfifo', [path.join(piped, '.git', 'worktrees', 'piped-wt', 'HEAD')]);
    const { volumes } = portlerJson<{ volumes: Array<{ checkout: Checkout | null }> }>(['volumes', '--all'], { 'portler-p': { 'portler.project': tree } });
    assert.deepEqual([volumes[0]!.checkout?.project, volumes[0]!.checkout?.name], ['piped', 'piped-wt']);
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
    assert.deepEqual(found.get(recorded), { kind: 'workspace', dir: recorded, name: 'recorded', main: shop, project: 'shop', source: shop, sourceName: null, target: false });
    assert.equal(found.get(older), null);

    const flow = path.join(shop, '.workspaces', 'flow');
    const shopLink = path.join(root, 'shop-link');
    await fs.symlink(shop, shopLink);
    const labels = {
      'portler-a': { 'portler.project': shop, 'portler.volume': 'db' },
      'portler-b': { 'portler.project': older, 'portler.volume': 'db', 'portler.source': shop },
      'portler-c': { 'portler.project': path.join(root, 'nowhere'), 'portler.volume': 'db' },
      'portler-f': { 'portler.project': path.join(root, 'gone-f'), 'portler.volume': 'db', 'portler.source': 'shop-folder' },
      'portler-g': { 'portler.project': path.join(root, 'gone-g'), 'portler.volume': 'db', 'portler.source': shopLink },
      'portler-d': { 'portler.project': 'shop', 'portler.volume': 'db' },
      'portler-e': { 'portler.project': path.join(flow, 'gone'), 'portler.volume': 'db', 'portler.source': flow },
    };
    const { volumes } = portlerJson<{ volumes: Array<{ fullName: string; checkout: Checkout | null }> }>(['volumes', '--all'], labels);
    const of = new Map(volumes.map((volume) => [volume.fullName, volume.checkout]));
    assert.deepEqual([of.get('portler-a')?.kind, of.get('portler-a')?.project], ['main', 'shop']);
    assert.deepEqual(of.get('portler-b'), { kind: null, dir: older, name: 'older', main: shop, project: 'shop', source: shop, sourceName: null, target: false });
    assert.equal(of.get('portler-c'), null);
    assert.equal(of.get('portler-f'), null, 'a relative source names no folder');
    assert.deepEqual([of.get('portler-g')?.main, of.get('portler-g')?.source], [shop, shop]);
    assert.equal(of.get('portler-d'), null, 'a production name is no checkout');
    assert.deepEqual([of.get('portler-e')?.main, of.get('portler-e')?.sourceName], [shop, 'flow']);
  });
});
