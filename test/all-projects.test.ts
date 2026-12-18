/** `ps --all` and `volumes --all`: every project and volume on this machine, read-only, from any folder. */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { forgetGoneProjectRecords, recordKnownProject } from '../src/cli/known-projects.ts';
import { abandonedLookups, DEADLINE_TEXT, runnerWithDeadline } from '../src/cli/bounded-runner.ts';
import { usersOfAll } from '../src/cli/commands/volumes-all.ts';
import { startIdentity } from '../src/process/identity.ts';
import { isPidAlive, runCopyPath, updatePids } from '../src/process/pids.ts';
import type { PidServiceInfo } from '../src/types/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const SERVER = `require('http').createServer((q, s) => s.end('ok')).listen(process.env.PORT)`;
let root: string;
let globalDir: string;
let binDir: string;
const children: ChildProcess[] = [];
/** Portler commands the tests ran, and pids of fixture processes they started: killed at the end, whatever happened. */
const clis: ChildProcess[] = [];
const strays = new Set<number>();

function killPid(pid: number): void {
  // Never 0 or 1: kill(0) would signal this test's own process group.
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Gone already.
  }
}
const previousGlobal = process.env.PORTLER_GLOBAL_DIR;

// docker: `volume ls`, `volume inspect` and `ps --filter volume=` answer from MOCK_* variables; everything else fails.
const DOCKER = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (process.env.MOCK_DOCKER_DOWN) { console.error('Cannot connect to the Docker daemon'); process.exit(1); }
if (args[0] === 'version') { console.log('29.0.0'); process.exit(0); }
if (args[0] === 'volume' && args[1] === 'ls') { console.log(['other-volume', ...Object.keys(JSON.parse(process.env.MOCK_LABELS))].join('\\n')); process.exit(0); }
if (args[0] === 'volume' && args[1] === 'inspect' && process.env.MOCK_INSPECT_FAIL) { console.error('inspect failed'); process.exit(1); }
if (args[0] === 'volume' && args[1] === 'inspect') {
  const labels = JSON.parse(process.env.MOCK_LABELS);
  for (const name of args.slice(3)) console.log(name + '\\t' + JSON.stringify(labels[name]));
  process.exit(0);
}
if (args[0] === 'ps') {
  const volume = args[args.indexOf('--filter') + 1].slice('volume='.length);
  for (const user of JSON.parse(process.env.MOCK_USERS)[volume] ?? []) console.log(user.join('\\t'));
  process.exit(0);
}
if (args[0] === 'system' && process.env.MOCK_SIZES_FAIL) { console.error('df failed'); process.exit(1); }
if (args[0] === 'system') { console.log(JSON.stringify([{ Name: 'portler-shop-abc-db', Size: '12MB' }])); process.exit(0); }
process.exit(1);
`;

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-all-')));
  globalDir = path.join(root, 'global');
  binDir = path.join(root, 'bin');
  await fs.mkdir(binDir);
  await fs.writeFile(path.join(binDir, 'docker'), DOCKER, { mode: 0o755 });
  process.env.PORTLER_GLOBAL_DIR = globalDir;
});

after(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, 'SIGKILL');
  for (const cli of clis) if (cli.exitCode === null && cli.signalCode === null) killPid(cli.pid!);
  for (const pid of strays) killPid(pid);
  if (previousGlobal === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobal;
  await fs.rm(root, { recursive: true, force: true });
});

function portler(args: string[], options: { cwd?: string; env?: Record<string, string> } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', cli, ...args], {
      cwd: options.cwd ?? root,
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, PORTLER_NO_UPDATE_CHECK: '1', ...options.env },
    });
    clis.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function project(name: string, config = `services:\n  web:\n    command: node -e "${SERVER}"\n    port: 3000\n    port_env: PORT\n`): Promise<string> {
  const dir = path.join(root, 'code', name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'portler.yml'), config);
  return dir;
}

async function runningService(cwd: string): Promise<PidServiceInfo> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  children.push(child);
  return { pid: child.pid!, command: 'node', cwd, port: 27801, url: 'http://localhost:27801', volumeSet: 'demo', startedAt: new Date().toISOString(), ...(await startIdentity(child.pid!)) };
}

interface ProjectJson {
  name: string;
  dir: string;
  folder: string;
  status: string;
  config: { file: string | null; error: string | null };
  services: Array<{ name: string; status: string; setup: boolean | null; volumeSet: string | null; port: number | null; earlierRun: boolean }>;
  problems: string[];
}

describe('ps --all', () => {
  let shop: string;
  let blog: string;
  let broken: string;
  let linked: string;
  let gone: string;

  before(async () => {
    shop = await project('shop');
    await recordKnownProject(shop, path.join(shop, 'portler.yml'));
    const shopWeb = await runningService(shop);
    await updatePids(shop, (pids) => Object.assign(pids.services, { web: shopWeb }));
    blog = await project('blog');
    await recordKnownProject(blog, path.join(blog, 'portler.yml'));
    broken = await project('broken', 'services: [\n');
    await recordKnownProject(broken, path.join(broken, 'portler.yml'));
    linked = await project('linked');
    await recordKnownProject(linked, path.join(linked, 'portler.yml'));
    await fs.mkdir(path.join(root, 'elsewhere'));
    await fs.symlink(path.join(root, 'elsewhere'), path.join(linked, '.portler'));
    // A folder deleted while its service runs: only the copy of its pids.json is left.
    gone = await project('gone');
    const goneWeb = await runningService(gone);
    await updatePids(gone, (pids) => Object.assign(pids.services, { web: goneWeb }));
    await fs.rm(gone, { recursive: true });
  });

  it('lists every known project, running ones first, with what each could not check', async () => {
    const { code, stdout, stderr } = await portler(['ps', '--all', '--json']);
    assert.equal(code, 0, stderr);
    const projects = (JSON.parse(stdout) as { projects: ProjectJson[] }).projects;
    const byName = new Map(projects.map((entry) => [entry.name, entry]));
    assert.deepEqual(projects.map((entry) => entry.status), ['running', 'running', 'unknown', 'stopped', 'stopped']);

    const running = byName.get('shop')!;
    assert.equal(running.folder, 'present');
    assert.deepEqual(running.services.map((service) => [service.name, service.status, service.volumeSet, service.port]), [['web', 'running', 'demo', 27801]]);
    assert.equal(byName.get('gone')!.folder, 'gone');
    assert.equal(byName.get('gone')!.services[0]!.status, 'running');

    assert.deepEqual(byName.get('blog')!.services.map((service) => [service.name, service.status]), [['web', 'stopped']]);
    assert.deepEqual([running.services[0]!.setup, byName.get('blog')!.services[0]!.setup], [true, null]);
    assert.match(byName.get('broken')!.config.error ?? '', /unterminated/);
    assert.match(byName.get('linked')!.problems.join('\n'), /symbolic link/);
    assert.match(stderr, /linked .*symbolic link/);
  });

  it('prints running projects with their services, and the stopped ones in one table', async () => {
    const { code, stdout } = await portler(['ps', '-a']);
    assert.equal(code, 0);
    assert.match(stdout, /^shop {2}running {2}.*\(volume set: demo\)$/m);
    assert.match(stdout, /^ {2}web +local +running +27801 +http:\/\/localhost:27801$/m);
    assert.match(stdout, /^gone {2}running .*folder gone; "portler clean --global" stops what still runs/m);
    assert.match(stdout, /^STOPPED +LAST UP +FOLDER$/m);
    assert.match(stdout, /^broken .*\(portler\.yml cannot be loaded\)$/m);
  });

  it('prints LAST UP in the local time zone', async () => {
    const projects = (JSON.parse((await portler(['ps', '--all', '--json'])).stdout) as { projects: Array<ProjectJson & { lastUpAt: string }> }).projects;
    const lastUpAt = new Date(projects.find((entry) => entry.name === 'blog')!.lastUpAt);
    const local = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata', dateStyle: 'short', timeStyle: 'short' }).format(lastUpAt);
    const { stdout } = await portler(['ps', '-a'], { env: { TZ: 'Asia/Kolkata' } });
    assert.match(stdout, new RegExp(`^blog +${local}  `, 'm'));
  });

  it('works where the folder\'s .portler is the global one, and changes nothing', async () => {
    const before = await fs.readdir(globalDir, { recursive: true });
    const { code } = await portler(['ps', '-a'], { cwd: root, env: { PORTLER_GLOBAL_DIR: path.join(root, '.portler') } });
    assert.equal(code, 0);
    assert.deepEqual(await fs.readdir(globalDir, { recursive: true }), before);
  });

  it('reads no state file through a link, skips a damaged record, and reports a recorded portler.yml that is gone', async () => {
    const leaky = await project('leaky');
    await recordKnownProject(leaky, path.join(leaky, 'portler.yml'));
    await fs.mkdir(path.join(leaky, '.portler'));
    await fs.writeFile(path.join(root, 'secret.json'), '{}');
    await fs.symlink(path.join(root, 'secret.json'), path.join(leaky, '.portler', 'state.json'));
    const custom = await project('custom');
    await recordKnownProject(custom, path.join(custom, 'portler.other.yml'));
    await fs.writeFile(path.join(globalDir, 'projects', 'damaged.json'), '{not json');
    const { code, stdout, stderr } = await portler(['ps', '-a', '--json']);
    assert.equal(code, 0, stderr);
    const byName = new Map((JSON.parse(stdout) as { projects: ProjectJson[] }).projects.map((entry) => [entry.name, entry]));
    assert.match(byName.get('leaky')!.problems.join('\n'), /state\.json" is a symbolic link/);
    assert.match(byName.get('custom')!.config.error ?? '', /portler\.other\.yml/);
    assert.deepEqual(byName.get('custom')!.services, []);
    assert.match(stderr, /damaged\.json is not a readable project record/);
    await fs.rm(path.join(globalDir, 'projects', 'damaged.json'));
  });

  it('loads no portler.yml or preset through a link in another project\'s .portler', async () => {
    const preset = await project('preset', 'services:\n  web:\n    use: ./.portler/preset.yml\n');
    await recordKnownProject(preset, path.join(preset, 'portler.yml'));
    await fs.mkdir(path.join(preset, '.portler'));
    await fs.writeFile(path.join(root, 'outside.yml'), 'secret_key: 1\n');
    await fs.symlink(path.join(root, 'outside.yml'), path.join(preset, '.portler', 'preset.yml'));
    const { stdout } = await portler(['ps', '-a', '--json']);
    const entry = (JSON.parse(stdout) as { projects: ProjectJson[] }).projects.find((candidate) => candidate.dir === preset)!;
    assert.equal(entry.status, 'unknown');
    assert.match(entry.config.error ?? '', /not safe to read/);
    assert.doesNotMatch(stdout, /secret_key/);
    assert.match(entry.problems.join('\n'), /symbolic link/);
  });

  it('does not block on a FIFO in another project\'s .portler', async () => {
    const piped = await project('piped');
    await recordKnownProject(piped, path.join(piped, 'portler.yml'));
    await fs.mkdir(path.join(piped, '.portler'));
    assert.equal(spawnSync('mkfifo', [path.join(piped, '.portler', 'state.json')]).status, 0);
    const { code, stdout } = await portler(['ps', '-a', '--json']);
    assert.equal(code, 0);
    const entry = (JSON.parse(stdout) as { projects: ProjectJson[] }).projects.find((candidate) => candidate.dir === piped)!;
    assert.match(entry.problems.join('\n'), /state\.json is not a plain file/);
  });

  it('lists what a run left when the folder\'s pids.json is gone but the copy still records it', async () => {
    const remade = await project('remade');
    const web = await runningService(remade);
    await updatePids(remade, (pids) => Object.assign(pids.services, { web }));
    await fs.rm(path.join(remade, '.portler', 'pids.json'));
    const { stdout } = await portler(['ps', '-a', '--json']);
    const entry = (JSON.parse(stdout) as { projects: ProjectJson[] }).projects.find((candidate) => candidate.dir === remade)!;
    assert.equal(entry.status, 'running');
    assert.deepEqual(entry.services.map((service) => [service.name, service.status, service.earlierRun]), [['web', 'running', true]]);
  });

  it('lists what a project still records after its portler.yml lost its services', async () => {
    const emptied = await project('emptied');
    const web = await runningService(emptied);
    await updatePids(emptied, (pids) => Object.assign(pids.services, { web }));
    await fs.writeFile(path.join(emptied, 'portler.yml'), 'tasks:\n  lint: echo lint\n');
    const { stdout } = await portler(['ps', '-a', '--json']);
    const entry = (JSON.parse(stdout) as { projects: ProjectJson[] }).projects.find((candidate) => candidate.dir === emptied)!;
    assert.equal(entry.status, 'running');
    assert.deepEqual(entry.services.map((service) => [service.name, service.status]), [['web', 'running']]);
    assert.equal(entry.config.error, null, 'a file without services is no broken config');
  });

  it('shows the base volume set as null, and ignores this shell\'s PORTLER_VOLUME_SET', async () => {
    const based = await project('based');
    const web = { ...(await runningService(based)), volumeSet: '' };
    await updatePids(based, (pids) => Object.assign(pids.services, { web }));
    const { stdout } = await portler(['ps', '-a', '--json'], { env: { PORTLER_VOLUME_SET: 'bad--name' } });
    const projects = (JSON.parse(stdout) as { projects: ProjectJson[] }).projects;
    const entry = projects.find((candidate) => candidate.dir === based)!;
    assert.equal(entry.services[0]!.volumeSet, null);
    assert.equal(projects.find((candidate) => candidate.name === 'blog')!.config.error, null);
    assert.doesNotMatch((await portler(['ps', '-a'])).stdout, /volume set: \)/);
  });

  it('calls a project by its folder\'s name, as down --all does, with a name: that differs next to it', async () => {
    const config = (name: string) => `name: ${name}\nservices:\n  web:\n    command: node -e "${SERVER}"\n    port: 3000\n    port_env: PORT\n`;
    // Two checkouts of one app: the same name:, two folders.
    const bar = await project('bar', config('foo'));
    await recordKnownProject(bar, path.join(bar, 'portler.yml'));
    const web = await runningService(bar);
    await updatePids(bar, (pids) => Object.assign(pids.services, { web }));
    const copy = await project('bar-copy', config('foo'));
    await recordKnownProject(copy, path.join(copy, 'portler.yml'));
    const same = await project('same', config('same'));
    await recordKnownProject(same, path.join(same, 'portler.yml'));

    const { stdout } = await portler(['ps', '-a']);
    assert.match(stdout, /^bar \(name: foo\) {2}running {2}/m);
    assert.match(stdout, /^bar-copy \(name: foo\) +\d{4}-\d\d-\d\d /m);
    assert.match(stdout, /^same +\d{4}-\d\d-\d\d /m, 'no note when name: is the folder\'s name');
    const projects = (JSON.parse((await portler(['ps', '-a', '--json'])).stdout) as { projects: Array<ProjectJson & { folderName: string }> }).projects;
    const names = (dir: string) => projects.filter((entry) => entry.dir === dir).map((entry) => [entry.name, entry.folderName]);
    assert.deepEqual([names(bar), names(copy), names(same), names(shop)], [[['foo', 'bar']], [['foo', 'bar-copy']], [['same', 'same']], [['shop', 'shop']]]);

    const down = await portler(['down', '--all']);
    assert.match(down.stdout, /^ {2}bar +.*\/bar +web /m, 'down --all lists it by the same name');
    // The root folder: `name` stays what it was (the last part of the path, ""), `folderName` is "/". Only read.
    await recordKnownProject('/', '/portler.yml');
    const rootEntry = (JSON.parse((await portler(['ps', '-a', '--json'])).stdout) as { projects: Array<ProjectJson & { folderName: string }> }).projects.find((entry) => entry.dir === '/');
    assert.deepEqual([rootEntry?.name, rootEntry?.folderName], ['', '/']);
    assert.match((await portler(['ps', '-a'])).stdout, /^\/ +(\d{4}-|-)/m, 'no "(name: )" note');
    // Warnings name it the same way.
    await fs.writeFile(path.join(copy, '.portler', 'pids.json'), '{', { flag: 'w' }).catch(async () => {
      await fs.mkdir(path.join(copy, '.portler'), { recursive: true });
      await fs.writeFile(path.join(copy, '.portler', 'pids.json'), '{');
    });
    assert.match((await portler(['ps', '-a'])).stderr, /^\[portler\] warning: bar-copy \(name: foo\) \(/m);
  });

  it('takes no service names and no --file', async () => {
    assert.equal((await portler(['ps', '-a', 'web'])).code, 2);
    assert.equal((await portler(['ps', '--all', '--file', 'x.yml'])).code, 2);
  });
});

describe('the known-projects record', () => {
  it('is written by up and kept by down', async () => {
    const dir = await project('recorded', `port_range: {start: 27800, end: 27899}\nservices:\n  web:\n    command: node -e "${SERVER}"\n    port: 3000\n    port_env: PORT\n`);
    assert.equal((await portler(['up', '-d'], { cwd: dir })).code, 0);
    assert.equal((await portler(['down'], { cwd: dir })).code, 0);
    const projects = (JSON.parse((await portler(['ps', '-a', '--json'])).stdout) as { projects: ProjectJson[] }).projects;
    const entry = projects.find((candidate) => candidate.dir === dir);
    assert.equal(entry?.status, 'stopped');
    assert.equal(entry?.config.file, path.join(dir, 'portler.yml'));
  });

  it('is forgotten by clean --global once the folder is gone and nothing of it is recorded as running', async () => {
    const kept = await project('kept');
    const removed = await project('removed');
    await recordKnownProject(kept, path.join(kept, 'portler.yml'));
    await recordKnownProject(removed, path.join(removed, 'portler.yml'));
    await fs.rm(removed, { recursive: true });
    await forgetGoneProjectRecords();
    const files = await fs.readdir(path.join(globalDir, 'projects'));
    const projects = await Promise.all(files.map(async (file) => JSON.parse(await fs.readFile(path.join(globalDir, 'projects', file), 'utf8')).project as string));
    assert.ok(projects.includes(kept));
    assert.ok(!projects.includes(removed));
    // A gone folder with a copy of its pids.json still records something that may run.
    assert.ok(await fs.access(runCopyPath(path.join(root, 'code', 'gone'))).then(() => true));
  });
});

describe('volumes --all', () => {
  const labels = {
    'portler-shop-abc-db': { 'portler.project': '/nowhere/shop', 'portler.volume': 'db' },
    'portler-shop-abc-db--demo': { 'portler.project': '/nowhere/shop', 'portler.volume': 'db', 'portler.volume-set': 'demo' },
    'portler-site--data': { 'portler.project': 'site', 'portler.volume': 'data' },
    'portler-old-thing': null,
  };
  const users = {
    'portler-shop-abc-db': [['shop-db', 'running', '/nowhere/shop', 'db']],
    'portler-shop-abc-db--demo': [['shop-db-old', 'exited', '/nowhere/shop', 'db']],
  };
  const env = { MOCK_LABELS: JSON.stringify(labels), MOCK_USERS: JSON.stringify(users) };

  it('lists every Portler volume with its owner, size and users', async () => {
    const { code, stdout, stderr } = await portler(['volumes', '--all', '--json'], { env });
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout) as { engine: { reachable: boolean }; volumes: Array<Record<string, unknown>> };
    assert.equal(result.engine.reachable, true);
    const byName = new Map(result.volumes.map((volume) => [volume.fullName, volume]));
    assert.deepEqual([...byName.keys()].sort(), Object.keys(labels).sort());
    assert.deepEqual(byName.get('portler-shop-abc-db'), {
      fullName: 'portler-shop-abc-db', name: 'db', volumeSet: null, owner: '/nowhere/shop', ownerKind: 'folder', ownerFolder: 'gone',
      source: null, size: '12MB', use: 'running', users: [{ container: 'shop-db', state: 'running', project: '/nowhere/shop', service: 'db' }],
      checkout: null,
    });
    assert.equal(byName.get('portler-shop-abc-db--demo')!.use, 'stopped');
    assert.equal(byName.get('portler-shop-abc-db--demo')!.volumeSet, 'demo');
    assert.equal(byName.get('portler-site--data')!.ownerKind, 'name');
    assert.equal(byName.get('portler-old-thing')!.owner, null);
    assert.equal(byName.get('portler-old-thing')!.use, 'none');
  });

  it('prints a table', async () => {
    const { stdout } = await portler(['volumes', '-a'], { env });
    assert.match(stdout, /^PROJECT +VOLUME +SET +SIZE +USE +USED BY +OWNER$/m);
    assert.match(stdout, /^shop +db +demo +- +stopped +shop-db-old \(exited\) +\/nowhere\/shop \(gone\)$/m);
    assert.match(stdout, /^\(name: site\) +data .*site \(production name\)$/m, 'a production name:, written as ps --all writes one');
  });

  it('says so and exits 3 when Docker is not reachable', async () => {
    const { code, stdout, stderr } = await portler(['volumes', '-a', '--json'], { env: { ...env, MOCK_DOCKER_DOWN: '1' } });
    assert.equal(code, 3);
    assert.equal(JSON.parse(stdout).engine.reachable, false);
    assert.match(stderr, /Docker is not reachable/);
  });

  it('applies only to the list', async () => {
    assert.equal((await portler(['volumes', 'prune', '--all'], { env })).code, 2);
    assert.equal((await portler(['volumes', '--all', '--prod'], { env })).code, 2);
    assert.equal((await portler(['volumes', '-a', '--yes'], { env })).code, 2);
    assert.equal((await portler(['volumes', '-a', '--force'], { env })).code, 2);
  });

  it('tells labels that could not be read from no label', async () => {
    const { code, stdout } = await portler(['volumes', '-a', '--json'], { env: { ...env, MOCK_INSPECT_FAIL: '1' } });
    assert.equal(code, 3);
    const result = JSON.parse(stdout) as { volumes: Array<{ ownerKind: string | null }> };
    assert.ok(result.volumes.every((volume) => volume.ownerKind === 'unknown'));
    assert.match((await portler(['volumes', '-a'], { env: { ...env, MOCK_INSPECT_FAIL: '1' } })).stdout, /\(labels could not be read\)/);
  });

  it('keeps what it found and exits 3 when a lookup fails', async () => {
    const { code, stdout, stderr } = await portler(['volumes', '-a', '--json'], { env: { ...env, MOCK_SIZES_FAIL: '1' } });
    assert.equal(code, 3);
    const result = JSON.parse(stdout) as { volumes: Array<{ size: string | null }>; problems: string[] };
    assert.equal(result.volumes.length, Object.keys(labels).length);
    assert.ok(result.volumes.every((volume) => volume.size === null));
    assert.match(result.problems.join('\n'), /volume sizes could not be read/);
    assert.match(stderr, /volume sizes could not be read/);
  });
});

// Polls until `check` holds. The bound is far past anything a busy machine needs, so it only ends a test that would
// otherwise never finish; `signal` (the test's own) ends the wait when the test times out.
async function until(check: () => boolean | Promise<boolean>, signal?: AbortSignal, limitMs = 90_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    signal?.throwIfAborted();
    if (Date.now() - start > limitMs) throw new Error(`the condition did not hold within ${limitMs / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function exists(file: string): Promise<boolean> {
  return fs.access(file).then(() => true, () => false);
}

/** The pid a fixture published in `file`; only a real one, never 0 or 1. */
async function publishedPid(file: string): Promise<number> {
  const pid = Number(await fs.readFile(file, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 1, `${file} holds no pid`);
  return pid;
}

/** A deadline the test ends itself, once the command is known to run: no race against the clock. */
function manualDeadline(): { deadline: () => AbortSignal; expire: () => void; made: () => number } {
  let controller = new AbortController();
  let made = 0;
  return {
    deadline: () => {
      made += 1;
      controller = new AbortController();
      return controller.signal;
    },
    expire: () => controller.abort(new DOMException('The deadline passed', 'TimeoutError')),
    made: () => made,
  };
}

/** Node code that writes `pid` to `marker` in one step (a reader never sees it half written). */
function publish(marker: string, pid = 'process.pid'): string {
  return `require('fs').writeFileSync(${JSON.stringify(`${marker}.tmp`)}, String(${pid})); require('fs').renameSync(${JSON.stringify(`${marker}.tmp`)}, ${JSON.stringify(marker)});`;
}

/** A command that runs `setup`, then says it runs (its pid in `marker`), then runs `body`. */
function startsThen(marker: string, setup: string, body: string): string[] {
  return ['-e', `${setup} ${publish(marker)} ${body}`];
}

describe('runnerWithDeadline', () => {
  let marks = 0;
  const marker = (): string => path.join(root, `runner-${(marks += 1)}`);

  it('turns a command that does not answer in time into a failed result', async (t) => {
    const clock = manualDeadline();
    const run = runnerWithDeadline(200, { deadline: clock.deadline });
    const ready = marker();
    const pending = run(process.execPath, startsThen(ready, '', 'setInterval(() => {}, 1000)'));
    await until(() => exists(ready), t.signal);
    strays.add(await publishedPid(ready));
    clock.expire();
    const result = await pending;
    assert.equal(result.code, -1);
    assert.match(result.stderr, /did not answer within 0.2 s/);
  });

  it('gives up on a command whose helper in another session holds its output open', { timeout: 120_000 }, async (t) => {
    const clock = manualDeadline();
    const run = runnerWithDeadline(200, { deadline: clock.deadline });
    const ready = marker();
    // The helper outlives the group signal (detached: a session of its own) and keeps the pipes open until it is killed.
    const helper = `const h = require('child_process').spawn('sleep', ['600'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); h.unref(); ${publish(ready, 'h.pid')} setInterval(() => {}, 1000)`;
    const pending = run(process.execPath, ['-e', helper]);
    await until(() => exists(ready), t.signal);
    const helperPid = await publishedPid(ready);
    strays.add(helperPid);
    clock.expire();
    // It answers while the helper still holds the pipes: only that it gave up can end this wait.
    const result = await pending;
    assert.equal(result.code, -1);
    assert.ok(isPidAlive(helperPid), 'the helper still holds the pipes');
    assert.equal(abandonedLookups(), true);
  });

  it('with shared, gives all its commands one deadline', async (t) => {
    const clock = manualDeadline();
    const run = runnerWithDeadline(600, { shared: true, deadline: clock.deadline });
    assert.equal((await run(process.execPath, ['-e', ''])).code, 0);
    const ready = marker();
    const second = run(process.execPath, startsThen(ready, '', 'setInterval(() => {}, 1000)'));
    await until(() => exists(ready), t.signal);
    strays.add(await publishedPid(ready));
    // The deadline the first command started ends the second one too.
    clock.expire();
    assert.match((await second).stderr, /did not answer within/);
    assert.equal(clock.made(), 1);
  });

  it('also ends a command that ignores SIGTERM', { timeout: 120_000 }, async (t) => {
    const clock = manualDeadline();
    const run = runnerWithDeadline(200, { deadline: clock.deadline });
    const ready = marker();
    const termed = `${ready}.term`;
    // The handler is in place before it says it runs: the SIGTERM it then gets is the runner's, and it ignores it.
    const pending = run(process.execPath, startsThen(ready, `process.on('SIGTERM', () => require('fs').writeFileSync(${JSON.stringify(termed)}, 'TERM'));`, 'setInterval(() => {}, 1000)'));
    await until(() => exists(ready), t.signal);
    const pid = await publishedPid(ready);
    strays.add(pid);
    clock.expire();
    assert.equal((await pending).code, -1);
    // SIGKILL followed the ignored SIGTERM.
    await until(() => !isPidAlive(pid), t.signal);
    assert.ok(await exists(termed), 'it got SIGTERM first');
  });
});

describe('ps --all and a cluster', () => {
  async function k8sProject(name: string, config: string, services = ['api']): Promise<string> {
    const dir = await project(name, config);
    await recordKnownProject(dir, path.join(dir, 'portler.yml'));
    await fs.mkdir(path.join(dir, '.portler'), { recursive: true });
    const kubeconfig = path.join(root, 'kubeconfig');
    await fs.writeFile(kubeconfig, '');
    const record = { version: 1, project: dir, context: 'kind-test', namespace: 'test', kubeconfig, recordedAt: new Date().toISOString(), services };
    await fs.writeFile(path.join(dir, '.portler', 'k8s-context.json'), JSON.stringify(record));
    return dir;
  }
  const k8sConfig = 'services:\n  api:\n    image: nginx\n    port: 80\n';

  async function entryFor(dir: string, env: Record<string, string> = {}): Promise<{ code: number | null; entry: ProjectJson }> {
    const { code, stdout } = await portler(['ps', '-a', '--json'], { env: { KUBECONFIG: path.join(root, 'kubeconfig'), ...env } });
    return { code, entry: (JSON.parse(stdout) as { projects: ProjectJson[] }).projects.find((candidate) => candidate.dir === dir)! };
  }

  async function forget(dir: string): Promise<void> {
    await fs.rm(dir, { recursive: true, force: true });
    await forgetGoneProjectRecords();
  }

  it('gives up on a cluster that does not answer, and says the project may run there', { timeout: 120_000 }, async () => {
    // `old-api`: recorded by up k8s under a name portler.yml no longer has.
    const dir = await k8sProject('hung-cluster', k8sConfig, ['api', 'old-api']);
    const kubectlDir = path.join(root, 'hung-kubectl');
    await fs.mkdir(kubectlDir, { recursive: true });
    const signals = path.join(kubectlDir, 'signals');
    // It does not answer (for 10 minutes, so a broken deadline leaves nothing behind for long) and notes the SIGTERM
    // it gets: only the deadline can end the wait, and the note proves it did.
    await fs.writeFile(path.join(kubectlDir, 'kubectl'), `#!/bin/sh\ntrap 'echo TERM >> ${JSON.stringify(signals)}' TERM\ni=0\nwhile [ $i -lt 600 ]; do sleep 1 & wait $!; i=$((i + 1)); done\n`, { mode: 0o755 });
    try {
      const { code, entry } = await entryFor(dir, { PATH: `${kubectlDir}${path.delimiter}${binDir}${path.delimiter}${process.env.PATH}` });
      assert.match(await fs.readFile(signals, 'utf8'), /TERM/);
      assert.equal(code, 3);
      assert.equal(entry.status, 'unknown');
      assert.deepEqual(entry.services.map((service) => [service.name, service.status]).sort(), [['api', 'unknown'], ['old-api', 'unknown']]);
    } finally {
      await forget(dir);
    }
  });

  it('counts a damaged launch record as a cluster that could not be asked', async () => {
    const dir = await k8sProject('damaged-launch', k8sConfig);
    await fs.writeFile(path.join(dir, '.portler', 'k8s-context.json'), '{broken');
    try {
      const { code, entry } = await entryFor(dir);
      assert.equal(code, 3);
      assert.equal(entry.status, 'unknown');
    } finally {
      await forget(dir);
    }
  });

  it('with a broken portler.yml, lists what up k8s recorded once, as unknown', async () => {
    const dir = await k8sProject('broken-k8s', 'services: [\n');
    const exited = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
    const dead: PidServiceInfo = { pid: Number(exited.stdout.trim()), command: 'portler __k8s-forward', cwd: dir, runMode: 'k8s', startedAt: new Date().toISOString(), startToken: 'gone' };
    await updatePids(dir, (pids) => Object.assign(pids.services, { api: dead }));
    try {
      const { code, entry } = await entryFor(dir);
      assert.equal(code, 3);
      assert.equal(entry.status, 'unknown');
      assert.deepEqual(entry.services.map((service) => [service.name, service.status]), [['api', 'unknown']]);
      assert.match(entry.problems.join('\n'), /was not asked/);
    } finally {
      await forget(dir);
    }
  });
});

describe('volumes --all and a stalled engine', () => {
  it('starts no lookup after one missed its deadline', async () => {
    const clock = manualDeadline();
    const started: string[] = [];
    const run = runnerWithDeadline(200, { stopAfterMiss: true, deadline: clock.deadline }, async (command, args, input, signal) => {
      started.push(args.join(' '));
      // Answers only when its deadline ends it.
      await new Promise((resolve) => signal!.addEventListener('abort', resolve, { once: true }));
      throw signal!.reason;
    });
    const first = run('docker', ['inspect', 'a']);
    await until(() => started.length === 1);
    clock.expire();
    assert.match((await first).stderr, /did not answer within/);
    assert.match((await run('docker', ['inspect', 'b'])).stderr, /was not asked/);
    assert.deepEqual(started, ['inspect a']);
  });

  it('stops its lookups and exits 130 on Ctrl-C, also when the engine ignores SIGTERM', { timeout: 120_000 }, async (t) => {
    const stuck = path.join(root, 'stuck-bin');
    await fs.mkdir(stuck, { recursive: true });
    const started = path.join(root, 'stuck-started');
    await fs.mkdir(started, { recursive: true });
    const signals = path.join(root, 'stuck-signals');
    // Each lookup ignores SIGTERM and notes a SIGINT, both set up before it says (a file named by its pid) that it runs.
    await fs.writeFile(
      path.join(stuck, 'docker'),
      `#!/bin/sh\nif [ "$1" = version ]; then echo 29; exit 0; fi\nif [ "$1" = volume ] && [ "$2" = ls ]; then printf 'portler-a-1-x\\nportler-b-1-x\\n'; exit 0; fi\ntrap '' TERM\ntrap 'echo INT >> ${JSON.stringify(signals)}' INT\ntouch ${JSON.stringify(started)}/$$.tmp && mv ${JSON.stringify(started)}/$$.tmp ${JSON.stringify(started)}/$$\ni=0\nwhile [ $i -lt 600 ]; do sleep 1 & wait $!; i=$((i + 1)); done\n`,
      { mode: 0o755 },
    );
    const child = spawn(process.execPath, ['--experimental-strip-types', cli, 'volumes', '-a'], {
      cwd: root,
      env: { ...process.env, PATH: `${stuck}${path.delimiter}${process.env.PATH}`, PORTLER_NO_UPDATE_CHECK: '1' },
      stdio: 'ignore',
    });
    clis.push(child);
    const exited = new Promise<number | null>((resolve) => child.on('exit', (exitCode) => resolve(exitCode)));
    const lookups = async (): Promise<number[]> => (await fs.readdir(started)).filter((name) => /^\d+$/.test(name)).map(Number);
    await until(async () => (await lookups()).length > 0, t.signal);
    for (const pid of await lookups()) strays.add(pid);
    child.kill('SIGINT');
    assert.equal(await exited, 130);
    // The lookups got the SIGINT Portler passes on when interrupted (a deadline sends SIGTERM): it was the Ctrl-C that
    // stopped them, not their deadline.
    assert.match(await fs.readFile(signals, 'utf8'), /INT/);
    for (const pid of await lookups()) await until(() => !isPidAlive(pid), t.signal);
  });

  it('stops asking once a lookup did not answer', async () => {
    const asked: string[] = [];
    const results = await usersOfAll(['a', 'b', 'c', 'd', 'e'], 2, async (name) => {
      asked.push(name);
      return name === 'b' ? `"docker ps" failed: docker ${DEADLINE_TEXT} 15 s` : [];
    });
    assert.deepEqual(asked, ['a', 'b']);
    assert.equal(results.length, 5);
    assert.ok(results.slice(2).every((result) => typeof result === 'string' && result.startsWith('not asked')));
  });
});
