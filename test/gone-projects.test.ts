/** The copy of pids.json in the global folder, and `clean --global` stopping a gone project's services by it. */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stopGoneProjects } from '../src/cli/gone-projects.ts';
import { startIdentity } from '../src/process/identity.ts';
import { isPidAlive, readPids, removePidEntries, runCopyPath, runCopyStore, updatePids } from '../src/process/pids.ts';
import type { PidServiceInfo } from '../src/types/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let root: string;
const previousGlobal = process.env.PORTLER_GLOBAL_DIR;
const children: ChildProcess[] = [];

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-gone-')));
  process.env.PORTLER_GLOBAL_DIR = path.join(root, 'global');
});

after(async () => {
  // Only processes this file started, and only while not yet reaped.
  for (const child of children) if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, 'SIGKILL');
  if (previousGlobal === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobal;
  await fs.rm(root, { recursive: true, force: true });
});

async function project(name: string): Promise<string> {
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/** A process group of our own, as a service. */
async function service(): Promise<{ child: ChildProcess; info: PidServiceInfo }> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  children.push(child);
  const identity = await startIdentity(child.pid!);
  return { child, info: { pid: child.pid!, command: 'node', cwd: root, startedAt: new Date().toISOString(), ...identity } };
}

async function record(dir: string, services: Record<string, PidServiceInfo>): Promise<void> {
  await updatePids(dir, (pids) => Object.assign(pids.services, services));
}

// A reservation in the global registry, as `up` makes one.
async function reserve(dir: string, serviceName: string): Promise<void> {
  const file = path.join(process.env.PORTLER_GLOBAL_DIR!, 'ports.json');
  const registry = JSON.parse(await fs.readFile(file, 'utf8').catch(() => '{"version":1,"ports":{}}'));
  registry.ports['45999'] = { project: dir, service: serviceName, port: 45999, host: '127.0.0.1', assignedAt: new Date().toISOString() };
  await fs.writeFile(file, JSON.stringify(registry));
}

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false);

describe('the copy of pids.json', () => {
  it('follows every write, and goes with the last entry or a full removal', async () => {
    const dir = await project('copy');
    const placeholder: PidServiceInfo = { pid: 4242, command: 'x', cwd: dir, startedAt: 'now', startToken: 'x' };
    await record(dir, { a: placeholder, b: placeholder });
    const copy = JSON.parse(await fs.readFile(runCopyPath(dir), 'utf8'));
    assert.equal(copy.project, dir);
    assert.deepEqual(Object.keys(copy.services), ['a', 'b']);
    assert.equal((await fs.stat(runCopyPath(dir))).mode & 0o777, 0o600);
    await removePidEntries(dir, ['a']);
    assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(runCopyPath(dir), 'utf8')).services), ['b']);
    await removePidEntries(dir, ['b']);
    assert.equal(await exists(runCopyPath(dir)), false);
    await record(dir, { a: placeholder });
    await removePidEntries(dir);
    assert.equal(await exists(runCopyPath(dir)), false);
  });
});

describe('clean --global and gone projects', () => {
  it('stops what a deleted folder recorded, by its start identity, and drops the copy', { timeout: 30_000 }, async () => {
    const dir = await project('deleted');
    const { child, info } = await service();
    await record(dir, { web: info });
    await reserve(dir, 'web');
    await fs.rm(dir, { recursive: true });
    const exited = once(child, 'exit');
    assert.equal(await stopGoneProjects(), 0);
    await exited;
    assert.equal(await exists(runCopyPath(dir)), false);
    await assert.rejects(fs.access(dir), 'the folder is not created again');
    const registry = JSON.parse(await fs.readFile(path.join(process.env.PORTLER_GLOBAL_DIR!, 'ports.json'), 'utf8'));
    assert.ok(!Object.values(registry.ports).some((entry) => (entry as { project: string }).project === dir), 'its ports are released');
  });

  it('writes a gone folder whose name has control characters escaped, as ps --all does', { timeout: 30_000 }, async () => {
    const dir = await project('esc\u001b[31mred');
    const { child, info } = await service();
    await record(dir, { web: info });
    await fs.rm(dir, { recursive: true });
    const exited = once(child, 'exit');
    // Portler's own lines only; anything else (the test runner's) passes on as written.
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk === 'string' && chunk.startsWith('[portler]')) {
        lines.push(chunk);
        return true;
      }
      return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write;
    try {
      assert.equal(await stopGoneProjects(), 0);
    } finally {
      process.stdout.write = write;
    }
    await exited;
    assert.match(lines.join(''), /esc\\u\{1b\}\[31mred is gone: stopped web/);
    assert.ok(!lines.join('').includes('\u001b'), 'no raw escape character reaches the terminal');
  });

  it('reports and never signals what it cannot prove, and drops a pid now used by another process', { timeout: 30_000 }, async () => {
    const dir = await project('unproven');
    const unproven = await service();
    const reused = await service();
    const { startToken: _token, startTime: _time, ...noIdentity } = unproven.info;
    await record(dir, { old: noIdentity, other: { ...reused.info, startToken: 'not-this-process', startTime: 'not-this-process' } });
    await fs.rm(dir, { recursive: true });
    assert.equal(await stopGoneProjects(), 1);
    assert.equal(isPidAlive(unproven.info.pid), true, 'an unproven pid is left running');
    assert.equal(isPidAlive(reused.info.pid), true, 'a pid with another identity is not this project\'s');
    const copy = JSON.parse(await fs.readFile(runCopyPath(dir), 'utf8'));
    assert.deepEqual(Object.keys(copy.services), ['old'], 'the unproven entry stays to be reported again');
    // Left for the user; the next tests start without it.
    await fs.rm(runCopyPath(dir));
  });

  it('leaves the copy of an existing folder with its pids.json, and while its services run', { timeout: 30_000 }, async () => {
    const dir = await project('present');
    const { child, info } = await service();
    await record(dir, { web: info });
    assert.equal(await stopGoneProjects(), 0);
    assert.equal(isPidAlive(info.pid), true, 'never stops an existing folder\'s services');
    assert.equal(await exists(runCopyPath(dir)), true);
    child.kill('SIGKILL');
    await once(child, 'exit');
    assert.equal(await stopGoneProjects(), 0);
    assert.equal(await exists(runCopyPath(dir)), true, 'it mirrors pids.json, which may still list a network');
    await fs.rm(path.join(dir, '.portler'), { recursive: true });
    assert.equal(await stopGoneProjects(), 0);
    assert.equal(await exists(runCopyPath(dir)), false, 'without pids.json and with nothing running it goes');
  });

  it('never follows a link in place of an existing folder\'s .portler', { timeout: 30_000 }, async () => {
    const dir = await project('linked');
    const outside = await project('linked-target');
    const { child, info } = await service();
    await record(dir, { web: info });
    child.kill('SIGKILL');
    await once(child, 'exit');
    await fs.rm(path.join(dir, '.portler'), { recursive: true });
    await fs.symlink(outside, path.join(dir, '.portler'));
    assert.equal(await stopGoneProjects(), 0);
    assert.deepEqual(await fs.readdir(outside), [], 'nothing written through the link');
    assert.equal(await exists(runCopyPath(dir)), true, 'the copy stays');
    await fs.rm(runCopyPath(dir));
  });

  it('goes on when the runs folder cannot be read', async () => {
    const runs = path.join(process.env.PORTLER_GLOBAL_DIR!, 'runs');
    const aside = `${runs}.aside`;
    const had = await exists(runs);
    if (had) await fs.rename(runs, aside);
    await fs.writeFile(runs, 'not a folder');
    try {
      assert.equal(await stopGoneProjects(), 1);
    } finally {
      await fs.rm(runs);
      if (had) await fs.rename(aside, runs);
    }
  });

  it('never acts on a copy it cannot read, or one under another project\'s name', async () => {
    const runs = path.join(process.env.PORTLER_GLOBAL_DIR!, 'runs');
    await fs.mkdir(runs, { recursive: true });
    await fs.writeFile(path.join(runs, 'garbled.json'), '{');
    const elsewhere = JSON.stringify({ version: 1, project: path.join(root, 'nowhere'), startedAt: 'now', services: {} });
    await fs.writeFile(path.join(runs, 'misnamed.json'), elsewhere);
    try {
      assert.equal(await stopGoneProjects(), 1);
      assert.equal(await exists(path.join(runs, 'garbled.json')), true);
      assert.equal(await exists(path.join(runs, 'misnamed.json')), true);
    } finally {
      await fs.rm(path.join(runs, 'garbled.json'));
      await fs.rm(path.join(runs, 'misnamed.json'));
    }
  });

  it('leaves a folder it cannot look into alone, and says so', { timeout: 30_000, skip: process.getuid?.() === 0 && 'root reads any folder' }, async () => {
    const locked = await project('locked');
    const dir = path.join(locked, 'inside');
    await fs.mkdir(dir);
    const { info } = await service();
    await record(dir, { web: info });
    await fs.chmod(locked, 0o000);
    try {
      assert.equal(await stopGoneProjects(), 1);
      assert.equal(isPidAlive(info.pid), true, 'a folder that may exist is not gone');
    } finally {
      await fs.chmod(locked, 0o700);
    }
    assert.equal(await exists(runCopyPath(dir)), true);
    await removePidEntries(dir);
  });

  it('goes on past a registry it cannot read; with --force it leaves that to the prune', { timeout: 30_000 }, async () => {
    const registry = path.join(process.env.PORTLER_GLOBAL_DIR!, 'ports.json');
    const saved = await fs.readFile(registry, 'utf8').catch(() => null);
    try {
      for (const force of [false, true]) {
        const dir = await project(`corrupt-${force}`);
        const { child, info } = await service();
        await record(dir, { web: info });
        await fs.rm(dir, { recursive: true });
        await fs.writeFile(registry, '{ truncated');
        const exited = once(child, 'exit');
        assert.equal(await stopGoneProjects(force), force ? 0 : 1);
        await exited;
        assert.equal(await exists(runCopyPath(dir)), false, 'the copy is still dropped');
      }
    } finally {
      if (saved === null) await fs.rm(registry, { force: true });
      else await fs.writeFile(registry, saved);
    }
  });
});

describe('the copy store of a gone project', () => {
  const placeholder = (pid: number): PidServiceInfo => ({ pid, command: 'x', cwd: '/', startedAt: 'now', startToken: `t${pid}` });

  it('answers from what was read, and leaves a copy another writer replaced alone', async () => {
    const dir = await project('store-replaced');
    await record(dir, { web: placeholder(4242) });
    const file = runCopyPath(dir);
    const text = await fs.readFile(file, 'utf8');
    const store = runCopyStore(file, { pids: JSON.parse(text), text });
    // The folder came back and a new run recorded its own service.
    await record(dir, { fresh: placeholder(5353) });
    const replaced = await fs.readFile(file, 'utf8');
    assert.deepEqual(Object.keys((await store.read())!.services), ['web'], 'never the new run');
    await store.remove(['web']);
    assert.equal(await fs.readFile(file, 'utf8'), replaced, 'the new copy is untouched');
    await removePidEntries(dir);
  });

  it('writes the copy again when an entry is put back after the last removal', async () => {
    const dir = await project('store-restore');
    await record(dir, { db: placeholder(4242) });
    const file = runCopyPath(dir);
    const text = await fs.readFile(file, 'utf8');
    const store = runCopyStore(file, { pids: JSON.parse(text), text });
    await store.remove(['db']);
    assert.equal(await exists(file), false);
    await store.update((pids) => {
      pids.services.db = placeholder(4242);
    });
    assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(file, 'utf8')).services), ['db']);
    await fs.rm(file);
  });
});

describe('a folder deleted and made again while its services run', () => {
  function portler(dir: string, ...args: string[]): { status: number | null; output: string } {
    const env = { ...process.env, HOME: path.join(root, 'home'), PORTLER_NO_UPDATE_CHECK: '1' };
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }

  it('up names what the earlier run left running, signals nothing, and clean --global stops it once the folder is gone', { timeout: 120_000 }, async () => {
    const dir = await project('remade');
    const old = await service();
    await record(dir, { worker: old.info });
    // Deleted and made again (a fresh clone): the old worker runs on, recorded only by the copy.
    await fs.rm(dir, { recursive: true });
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'server.cjs'), `require('node:http').createServer((q, s) => s.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');`);
    await fs.writeFile(path.join(dir, 'portler.yml'), `services:\n  web:\n    command: exec "${process.execPath}" server.cjs\n    port: 4000\n    port_env: PORT\n`);
    let web: PidServiceInfo | undefined;
    try {
      const up = portler(dir, 'up', '-d');
      assert.equal(up.status, 0, up.output);
      assert.match(up.output, new RegExp(`worker: pid ${old.info.pid}; stop it yourself with "kill -TERM -- -${old.info.pid}"`));
      assert.equal(isPidAlive(old.info.pid), true, 'nothing was signalled');
      web = (await readPids(dir))?.services.web;
      assert.ok(web && isPidAlive(web.pid), 'the new run works');
      assert.deepEqual(Object.keys((await readPids(dir))!.services), ['web'], 'pids.json is the new run\'s');
      // While the folder exists, clean --global leaves both alone.
      assert.equal(await stopGoneProjects(), 0);
      assert.equal(isPidAlive(old.info.pid), true);
      const down = portler(dir, 'down');
      assert.equal(down.status, 0, down.output);
      web = undefined;
      await fs.rm(dir, { recursive: true });
      const exited = once(old.child, 'exit');
      assert.equal(await stopGoneProjects(), 0);
      await exited;
      const runs = await fs.readdir(path.join(process.env.PORTLER_GLOBAL_DIR!, 'runs')).catch(() => []);
      assert.ok(!runs.some((name) => name.startsWith(path.basename(runCopyPath(dir), '.json'))), 'no copy of it is left');
    } finally {
      if (web && isPidAlive(web.pid)) portler(dir, 'down');
    }
  });
});
