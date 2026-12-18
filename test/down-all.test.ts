/** `down --all`: list what runs in every project, and with --yes stop it, from any folder, as `down` would there. */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { home, recordKnownProject } from '../src/cli/known-projects.ts';
import { startIdentity } from '../src/process/identity.ts';
import { isPidAlive, runCopyPath, updatePids } from '../src/process/pids.ts';
import { readRegistry, writeRegistry } from '../src/ports/registry.ts';
import { withLifecycleLock } from '../src/state/lock.ts';
import type { PidServiceInfo } from '../src/types/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let root: string;
let globalDir: string;
let binDir: string;
const children: ChildProcess[] = [];
const previousGlobal = process.env.PORTLER_GLOBAL_DIR;

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-down-all-')));
  globalDir = path.join(root, 'global');
  binDir = path.join(root, 'bin');
  await fs.mkdir(binDir);
  // No Docker here: every call fails, as with a daemon that is down.
  await fs.writeFile(path.join(binDir, 'docker'), '#!/bin/sh\necho "Cannot connect to the Docker daemon" >&2\nexit 1\n', { mode: 0o755 });
  process.env.PORTLER_GLOBAL_DIR = globalDir;
});

after(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, 'SIGKILL');
  if (previousGlobal === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobal;
  await fs.rm(root, { recursive: true, force: true });
});

function portler(args: string[], options: { cwd?: string; onStdout?: (text: string) => void } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', cli, ...args], {
      cwd: options.cwd ?? root,
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, PORTLER_NO_UPDATE_CHECK: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk;
      options.onStdout?.(stdout);
    });
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function project(name: string, config = 'services:\n  web:\n    command: sleep 100\n'): Promise<string> {
  const dir = path.join(root, 'code', name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'portler.yml'), config);
  await recordKnownProject(dir, path.join(dir, 'portler.yml'));
  return dir;
}

async function runningService(cwd: string, port: number, proven = true): Promise<PidServiceInfo> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  children.push(child);
  return { pid: child.pid!, command: 'node', cwd, port, url: `http://localhost:${port}`, startedAt: new Date().toISOString(), ...(proven ? await startIdentity(child.pid!) : {}) };
}

async function start(dir: string, name: string, port: number, proven = true): Promise<PidServiceInfo> {
  const info = await runningService(dir, port, proven);
  await updatePids(dir, (pids) => Object.assign(pids.services, { [name]: info }));
  return info;
}

async function reserve(dir: string, service: string, port: number): Promise<void> {
  const registry = await readRegistry();
  registry.ports[String(port)] = { project: dir, service, port, assignedAt: new Date().toISOString() };
  await writeRegistry(registry);
}

async function waitDead(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe('down --all', () => {
  let shop: string;
  let broken: string;
  let linked: string;
  let gone: string;
  let legacy: string;
  let shopWeb: PidServiceInfo;
  let shopApi: PidServiceInfo;
  let brokenWeb: PidServiceInfo;
  let goneWeb: PidServiceInfo;
  let legacyWeb: PidServiceInfo;

  before(async () => {
    shop = await project('shop');
    shopWeb = await start(shop, 'web', 27901);
    shopApi = await start(shop, 'api', 27902);
    await reserve(shop, 'web', 27901);
    // Its portler.yml is broken: down --all never reads it.
    broken = await project('broken', 'services: [\n');
    brokenWeb = await start(broken, 'web', 27903);
    // Stopped: nothing to list.
    await project('blog');
    // Its .portler is a link: never followed.
    linked = await project('linked');
    await fs.mkdir(path.join(root, 'elsewhere'));
    await fs.symlink(path.join(root, 'elsewhere'), path.join(linked, '.portler'));
    // Deleted while its service runs: clean --global's to stop.
    gone = await project('gone');
    goneWeb = await start(gone, 'web', 27904);
    await fs.rm(gone, { recursive: true });
    // Its entry has no start token: down does not signal it.
    legacy = await project('legacy');
    legacyWeb = await start(legacy, 'web', 27905, false);
  });

  it('lists what it would stop, and stops nothing without --yes', async () => {
    const { code, stdout, stderr } = await portler(['down', '--all']);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /Would stop 3 projects:/);
    assert.match(stdout, /shop .*api \(local\), web \(local\)|shop .*web \(local\), api \(local\)/);
    assert.match(stdout, /broken .*web \(local\)/);
    assert.match(stdout, /legacy .*web \(local; its process is not proven to be the one Portler started, so it may be left running\)/);
    assert.doesNotMatch(stdout, /blog/);
    assert.match(stdout, /Left running:\n {2}gone .*web: its folder is gone; "portler clean --global" stops what it left/);
    assert.match(stdout, /Not checked:\n {2}linked .*symbolic link/);
    assert.match(stdout, /Nothing was stopped\. Run "portler down --all --yes" to stop them\./);
    for (const info of [shopWeb, shopApi, brokenWeb, goneWeb, legacyWeb]) assert.ok(isPidAlive(info.pid));
  });

  it('takes --yes only with --all, and no names, mode, --file, --force, --volumes or --json', async () => {
    const plain = await portler(['down', '--yes'], { cwd: shop });
    assert.equal(plain.code, 2);
    assert.match(plain.stderr, /--yes does not apply to "portler down"/);
    for (const extra of [['web'], ['docker'], ['--file', 'x.yml'], ['--force'], ['--volumes'], ['--json']]) {
      const { code, stderr } = await portler(['down', '-a', '--yes', ...extra]);
      assert.equal(code, 2, `${extra.join(' ')}: ${stderr}`);
    }
    assert.ok(isPidAlive(shopWeb.pid));
  });

  it('with --yes, stops each project by its own entries, keeps going, and exits 1 for what it left', async () => {
    const { code, stdout, stderr } = await portler(['down', '--all', '--yes'], { cwd: os.homedir() });
    assert.equal(code, 1, stderr);
    assert.match(stdout, /Stopping 3 projects:/);
    assert.match(stdout, /\[portler\] shop: stopped (web, api|api, web)/);
    assert.match(stdout, /\[portler\] broken: stopped web/);
    assert.match(stderr, /\[portler\] legacy: did not stop web \(identity not verified\)/);
    assert.match(stdout, /\[portler\] stopped 2 of 3 projects/);
    assert.match(stderr, /not fully stopped: .*legacy/);
    // Never --force: the hint names the folder, not "portler down --force".
    assert.doesNotMatch(stderr, /down --force/);
    for (const info of [shopWeb, shopApi, brokenWeb]) assert.ok(await waitDead(info.pid));
    for (const info of [goneWeb, legacyWeb]) assert.ok(isPidAlive(info.pid));
    assert.deepEqual(Object.values((await readRegistry()).ports).filter((entry) => entry.project === shop), []);
    // The other folders are as they were: no .portler made, no link followed.
    assert.deepEqual(await fs.readdir(path.join(root, 'elsewhere')), []);
    await assert.rejects(fs.lstat(gone));
    assert.ok(await fs.lstat(runCopyPath(gone)));
  });

  it('says nothing runs once only what it leaves is left, and still exits 1 with --yes', async () => {
    const plan = await portler(['down', '--all']);
    assert.equal(plan.code, 0);
    assert.match(plan.stdout, /Would stop 1 project:/);
    await updatePids(legacy, (pids) => {
      delete pids.services.web;
    });
    const { code, stdout } = await portler(['down', '--all', '--yes']);
    assert.equal(code, 1);
    assert.match(stdout, /\[portler\] nothing to stop/);
    assert.match(stdout, /Left running:/);
  });

  it('stops nothing in a project that changed after it was listed', async () => {
    const busy = await project('busy');
    const web = await start(busy, 'web', 27906);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = withLifecycleLock(busy, async () => {
      locked();
      await held;
    });
    await lockTaken;
    let listed!: () => void;
    const wasListed = new Promise<void>((resolve) => (listed = resolve));
    const running = portler(['down', '--all', '--yes'], { onStdout: (text) => text.includes('Stopping') && listed() });
    await wasListed;
    // An `up` that started another service while down --all waited for the lock.
    const api = await start(busy, 'api', 27907);
    release();
    await holder;
    const { code, stderr } = await running;
    assert.equal(code, 1);
    assert.match(stderr, /busy: changed since it was listed, so nothing was stopped/);
    assert.ok(isPidAlive(web.pid));
    assert.ok(isPidAlive(api.pid));
  });
});

describe('down --all, what it does not stop', () => {
  it('lists a project up k8s deployed as left running, also without a port-forward, and exits 1 with --yes', async () => {
    const kube = await project('kube');
    await fs.mkdir(path.join(kube, '.portler'));
    await fs.writeFile(path.join(kube, '.portler', 'k8s-context.json'), JSON.stringify({ context: 'kind-test', namespace: 'kube' }));
    const plan = await portler(['down', '--all']);
    assert.equal(plan.code, 0);
    assert.match(plan.stdout, /Left running:[^]*kube .*what "portler up k8s" deployed: the cluster is not touched; "portler down k8s" in .*kube deletes it/);
    const { code } = await portler(['down', '--all', '--yes']);
    assert.equal(code, 1);
    await fs.rm(kube, { recursive: true });
  });

  it('lists a project it cannot check as not checked, and the others as usual', async () => {
    const damaged = await project('damaged');
    // A dead pid with a container name no command can take.
    await updatePids(damaged, (pids) => Object.assign(pids.services, { db: { pid: 2147483646, command: 'docker run', cwd: damaged, dockerContainer: 'bad\u0000name', startedAt: new Date().toISOString() } }));
    const fine = await project('fine');
    const web = await start(fine, 'web', 27908);
    const { code, stdout } = await portler(['down', '--all']);
    assert.equal(code, 0);
    assert.match(stdout, /fine .*web \(local\)/);
    assert.match(stdout, /Not checked:[^]*damaged /);
    assert.ok(isPidAlive(web.pid));
  });
});

describe('down --all, a folder removed while it stops', () => {
  it('does not make the folder or its .portler again', async () => {
    const doomed = await project('doomed');
    // A service that deletes its own checkout when it is told to stop.
    const script = `process.on('SIGTERM', () => { require('fs').rmSync(${JSON.stringify(doomed)}, { recursive: true, force: true }); process.exit(0); }); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore' });
    children.push(child);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const info: PidServiceInfo = { pid: child.pid!, command: 'node', cwd: doomed, port: 27909, url: 'http://localhost:27909', startedAt: new Date().toISOString(), dependsOn: ['db'], ...(await startIdentity(child.pid!)) };
    // What it depends on stops after it, once pids.json went with the checkout.
    const db = await runningService(doomed, 27910);
    await updatePids(doomed, (pids) => Object.assign(pids.services, { web: info, db }));
    const { code, stdout, stderr } = await portler(['down', '--all', '--yes']);
    assert.match(stdout, /doomed: stopped web, db/, stderr);
    // This project was stopped fully; the exit code also counts what the other tests left.
    assert.doesNotMatch(stderr, /doomed/, `exit ${code}`);
    assert.ok(await waitDead(db.pid));
    await assert.rejects(fs.lstat(doomed));
  });
});

describe('down --all, what up k8s left', () => {
  it('lists nothing in a cluster once down k8s deleted every service it recorded', async () => {
    const emptied = await project('emptied');
    await fs.mkdir(path.join(emptied, '.portler'));
    await fs.writeFile(
      path.join(emptied, '.portler', 'k8s-context.json'),
      JSON.stringify({ version: 1, project: emptied, context: 'kind-test', namespace: 'emptied', kubeconfig: '/nowhere', recordedAt: new Date().toISOString(), services: [] }),
    );
    const { stdout } = await portler(['down', '--all']);
    assert.doesNotMatch(stdout, /emptied/);
    await fs.rm(emptied, { recursive: true });
  });
});

describe('down --all, an unfinished Docker teardown', () => {
  it('lists a project whose entry was kept for a Docker network, and retries it with --yes', async () => {
    const left = await project('netleft');
    await updatePids(left, (pids) => Object.assign(pids.services, { db: { pid: 2147483645, command: 'docker run', cwd: left, dockerNetwork: 'portler-netleft', startedAt: new Date().toISOString() } }));
    const plan = await portler(['down', '--all']);
    assert.match(plan.stdout, /netleft .*db \(not running; what is left in Docker is removed\)/);
    // No Docker here: the retry fails again, says so, and keeps the entry.
    const { stderr } = await portler(['down', '--all', '--yes']);
    assert.match(stderr, /netleft: could not remove Docker network "portler-netleft"/);
    assert.match(stderr, /not fully stopped: .*netleft/);
    await fs.rm(left, { recursive: true });
  });

  it('keeps both entries of dependent services whose network could not be removed', async () => {
    const pair = await project('netpair');
    const entry = (dependsOn: string[]): PidServiceInfo => ({ pid: 2147483644, command: 'docker run', cwd: pair, dockerNetwork: 'portler-netpair', dependsOn, startedAt: new Date().toISOString() });
    await updatePids(pair, (pids) => Object.assign(pids.services, { web: entry(['db']), db: entry([]) }));
    const { stderr } = await portler(['down', '--all', '--yes']);
    assert.match(stderr, /netpair: could not remove Docker network "portler-netpair"/);
    const kept = JSON.parse(await fs.readFile(path.join(pair, '.portler', 'pids.json'), 'utf8')) as { services: Record<string, unknown> };
    assert.deepEqual(Object.keys(kept.services).sort(), ['db', 'web']);
    // And the next run lists it again.
    assert.match((await portler(['down', '--all'])).stdout, /netpair /);
    await fs.rm(pair, { recursive: true });
  });
});

describe('down --all, a .portler made again while it stops', () => {
  it('leaves the new run its entries and ports, also when the folder gets the same inode', async () => {
    const remade = await project('remade-run');
    const portlerDirPath = path.join(remade, '.portler');
    const newRun = JSON.stringify({ version: 1, project: remade, startedAt: new Date().toISOString(), services: { api: { pid: 2147483643, command: 'node', cwd: remade, port: 27912, startedAt: new Date().toISOString() } } });
    // A service that, when told to stop, empties .portler/ (the lock in it too) and leaves a new run's pids.json there:
    // the same folder, as one made again with the same inode would be.
    const script = `process.on('SIGTERM', () => { const fs = require('fs'); for (const entry of fs.readdirSync(${JSON.stringify(portlerDirPath)})) fs.rmSync(require('path').join(${JSON.stringify(portlerDirPath)}, entry), { recursive: true, force: true }); fs.writeFileSync(${JSON.stringify(path.join(portlerDirPath, 'pids.json'))}, ${JSON.stringify(newRun)}); process.exit(0); }); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore' });
    children.push(child);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const info: PidServiceInfo = { pid: child.pid!, command: 'node', cwd: remade, port: 27911, url: 'http://localhost:27911', startedAt: new Date().toISOString(), ...(await startIdentity(child.pid!)) };
    await updatePids(remade, (pids) => Object.assign(pids.services, { web: info }));
    await reserve(remade, 'api', 27912);
    const { stderr } = await portler(['down', '--all', '--yes']);
    assert.match(stderr, /remade-run: its \.portler\/ was replaced while it stopped, so its ports were kept/);
    const kept = JSON.parse(await fs.readFile(path.join(portlerDirPath, 'pids.json'), 'utf8')) as { services: Record<string, unknown> };
    assert.deepEqual(Object.keys(kept.services), ['api']);
    assert.ok(Object.values((await readRegistry()).ports).some((entry) => entry.project === remade && entry.service === 'api'));
    await fs.rm(remade, { recursive: true });
  });
});

describe('down --all, two projects with the same folder name', () => {
  it('says the folder in the lines after the table, only for those two', async () => {
    const first = await project('a/twin');
    const second = await project('b/twin');
    const solo = await project('solo');
    const firstWeb = await start(first, 'web', 27913);
    // Its entry has no start token, so it is left running (the after hook stops it): its failure line must say which twin.
    const secondWeb = await start(second, 'web', 27914, false);
    const soloWeb = await start(solo, 'web', 27915);
    const { stdout, stderr } = await portler(['down', '--all', '--yes']);
    assert.ok(stdout.includes(`[portler] twin (${home(first)}): stopped web\n`), stdout);
    assert.ok(stderr.includes(`[portler] twin (${home(second)}): did not stop web (identity not verified)`), stderr);
    assert.match(stdout, /\[portler\] solo: stopped web\n/);
    assert.ok(await waitDead(firstWeb.pid));
    assert.ok(await waitDead(soloWeb.pid));
    assert.ok(isPidAlive(secondWeb.pid));
  });
});
