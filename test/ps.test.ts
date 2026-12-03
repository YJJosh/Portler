import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readProcessStartToken } from '../src/process/identity.ts';
import { liveServiceNames } from '../src/process/liveness.ts';
import { isPidAlive, isPidRunning, writePids } from '../src/process/pids.ts';
import type { PidServiceInfo } from '../src/types/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function sleeper(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  cleanup.push(async () => {
    child.kill('SIGKILL');
  });
  return child;
}

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(child, 'exit');
  return child.pid!;
}

// The child of a stopped parent: it has exited, but nothing reaps it until the parent runs again.
async function zombie(): Promise<number> {
  const script = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 200)'], { stdio: 'ignore' });",
    "process.stdout.write(child.pid + '\\n', () => process.kill(process.pid, 'SIGSTOP'));",
  ].join('\n');
  const helper = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  let pid = 0;
  cleanup.push(async () => {
    // Let the helper reap its child and exit: a kill right after SIGCONT could land before
    // it reaps, leaving the zombie to a PID 1 that may never reap it.
    if (helper.exitCode !== null || helper.signalCode !== null) return;
    helper.kill('SIGCONT');
    const fallback = setTimeout(() => helper.kill('SIGKILL'), 2000);
    await once(helper, 'exit');
    clearTimeout(fallback);
    if (pid > 0) assert.equal(isPidRunning(pid), false, 'the helper reaped its child before exiting');
  });
  const [chunk] = await once(helper.stdout!, 'data');
  pid = Number(String(chunk).trim());
  for (let i = 0; i < 100 && isPidAlive(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(isPidRunning(pid) && !isPidAlive(pid), true, 'the helper child is a zombie');
  return pid;
}

// A `docker` on PATH answering `inspect` by name: c-running and c-exited carry the
// project's label, c-unreachable stands for a daemon that cannot be asked.
async function fakeDocker(dir: string, projectDir: string): Promise<{ bin: string; calls: () => Promise<string[]> }> {
  const bin = path.join(dir, 'fake-bin');
  const log = path.join(dir, 'docker-calls.log');
  await fs.mkdir(bin, { recursive: true });
  const inspected = (running: boolean) => JSON.stringify({ id: 'sha256:c', labels: { 'portler.project': projectDir }, running });
  await fs.writeFile(
    path.join(bin, 'docker'),
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${log}'`,
      'eval last=\\${$#}',
      'case "$last" in',
      `  c-running) printf '%s\\n' '${inspected(true)}' ;;`,
      `  c-exited) printf '%s\\n' '${inspected(false)}' ;;`,
      '  c-unreachable) echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2; exit 1 ;;',
      '  *) echo "Error: No such object: $last" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return { bin, calls: async () => (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean) };
}

describe('portler ps', () => {
  it('selects the synthetic proxy only when a proxy block is configured', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-ps-proxy-')));
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
    const projectDir = path.join(dir, 'project');
    await fs.mkdir(projectDir);
    const env = { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global') };
    const runPs = () => spawnSync(process.execPath, ['--experimental-strip-types', cli, 'ps', 'proxy'], {
      cwd: projectDir,
      env,
      encoding: 'utf8',
    });

    await fs.writeFile(path.join(projectDir, 'portler.yml'), [
      'services:',
      '  app:',
      '    command: node -e ""',
      '    port: 3000',
      'proxy:',
      '  routes:',
      '    "/": app',
      '',
    ].join('\n'));
    const token = await readProcessStartToken(process.pid);
    await writePids(projectDir, {
      version: 1,
      project: projectDir,
      startedAt: new Date().toISOString(),
      services: {
        proxy: { pid: process.pid, command: 'proxy', cwd: projectDir, startedAt: new Date().toISOString(), ...(token ? { startToken: token } : {}) },
      },
    });

    const configured = runPs();
    assert.equal(configured.status, 0, configured.stderr);
    assert.match(configured.stdout, /^proxy\s/m);

    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  app:\n    command: node -e ""\n');
    const unconfigured = runPs();
    assert.equal(unconfigured.status, 1);
    assert.match(unconfigured.stderr, /unknown service "proxy".*Available services: app\./);
  });

  it('reports each entry by the same liveness the teardown uses', { timeout: 15_000 }, async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-ps-')));
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
    const projectDir = path.join(dir, 'project');
    await fs.mkdir(projectDir);
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  app:\n    command: node -e ""\n');

    const live = sleeper();
    const recycled = sleeper();
    const liveToken = (await readProcessStartToken(live.pid!)) ?? undefined;
    const dead = await exitedPid();
    const zombiePid = await zombie();
    const entry = (pid: number, extra: Partial<PidServiceInfo> = {}): PidServiceInfo => ({ pid, command: 'x', cwd: projectDir, startedAt: new Date().toISOString(), ...extra });

    await writePids(projectDir, {
      version: 1,
      project: projectDir,
      startedAt: new Date().toISOString(),
      services: {
        live: entry(live.pid!, { startToken: liveToken }),
        exited: entry(dead),
        recycled: entry(recycled.pid!, { startToken: 'not the token of whatever runs there now' }),
        zombie: entry(zombiePid),
        'docker-live-pid': entry(live.pid!, { startToken: liveToken, dockerContainer: 'c-live-pid' }),
        'docker-running': entry(dead, { dockerContainer: 'c-running' }),
        'docker-exited': entry(dead, { dockerContainer: 'c-exited' }),
        'docker-unreachable': entry(dead, { dockerContainer: 'c-unreachable' }),
        k8s: entry(live.pid!, { startToken: liveToken, runMode: 'k8s', command: 'portler __k8s-forward (kubectl port-forward service/app 1:2)' }),
        'k8s-legacy': entry(live.pid!, { startToken: liveToken, command: 'portler __k8s-forward (kubectl port-forward service/app 1:2)' }),
      },
    });

    const docker = await fakeDocker(dir, projectDir);
    const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'ps'], {
      cwd: projectDir,
      env: { ...process.env, PATH: `${docker.bin}${path.delimiter}${process.env.PATH ?? ''}`, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);

    const column = (service: string, index: number) => {
      const row = result.stdout.split('\n').find((line) => line.startsWith(`${service} `));
      assert.ok(row, `a row for ${service}`);
      return row.split(/ {2,}/)[index];
    };
    const status = (service: string) => column(service, 3);
    const mode = (service: string) => column(service, 1);
    assert.equal(status('live'), 'running');
    assert.equal(status('exited'), 'dead (stale)');
    assert.equal(status('recycled'), 'dead (stale)', 'a pid now held by another process is not the service');
    assert.equal(status('zombie'), 'dead (stale)', 'a zombie has exited');
    assert.equal(status('docker-live-pid'), 'running');
    assert.equal(status('docker-running'), 'running (container)', 'the container runs on after its shell');
    assert.equal(status('docker-exited'), 'dead (stale)');
    assert.equal(status('docker-unreachable'), 'unknown');
    assert.equal(status('k8s'), 'running');
    assert.equal(mode('live'), 'local');
    assert.equal(mode('docker-running'), 'docker');
    assert.equal(mode('k8s'), 'k8s', 'an up k8s port-forward is not a local process');
    assert.equal(mode('k8s-legacy'), 'k8s', 'an entry written before runMode was recorded is known by its command');
    assert.match(result.stderr, /could not inspect container "c-unreachable" of docker-unreachable: Cannot connect to the Docker daemon/);

    const inspected = (await docker.calls()).map((call) => call.split(' ').at(-1));
    assert.deepEqual(inspected.sort(), ['c-exited', 'c-running', 'c-unreachable'], 'only the entries whose pid is gone are inspected');
  });

  it('liveServiceNames counts a container that outlives its shell, and one it cannot inspect', { timeout: 15_000 }, async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-live-')));
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
    const live = sleeper();
    const liveToken = (await readProcessStartToken(live.pid!)) ?? undefined;
    const dead = await exitedPid();
    const entry = (pid: number, extra: Partial<PidServiceInfo> = {}): PidServiceInfo => ({ pid, command: 'x', cwd: dir, startedAt: new Date().toISOString(), ...extra });
    const pids = {
      version: 1 as const,
      project: dir,
      startedAt: new Date().toISOString(),
      services: {
        live: entry(live.pid!, { startToken: liveToken }),
        exited: entry(dead),
        'docker-running': entry(dead, { dockerContainer: 'c-running' }),
        'docker-exited': entry(dead, { dockerContainer: 'c-exited' }),
        'docker-unreachable': entry(dead, { dockerContainer: 'c-unreachable' }),
      },
    };
    const docker = await fakeDocker(dir, dir);
    const savedPath = process.env.PATH;
    process.env.PATH = `${docker.bin}${path.delimiter}${savedPath ?? ''}`;
    const unknown: string[] = [];
    try {
      const names = await liveServiceNames(dir, pids, (serviceName, message) => unknown.push(`${serviceName}: ${message}`));
      assert.deepEqual(names.sort(), ['docker-running', 'docker-unreachable', 'live']);
    } finally {
      process.env.PATH = savedPath;
    }
    assert.equal(unknown.length, 1);
    assert.match(unknown[0], /^docker-unreachable: .*Cannot connect to the Docker daemon/);
    assert.deepEqual(await liveServiceNames(dir, null), []);
  });
});

describe('container-aware lifecycle guards', () => {
  for (const container of ['c-running', 'c-unreachable']) {
    for (const flags of [[], ['--ports']]) {
      it(`clean ${flags.join(' ')} refuses ${container} after its supervisor exits`, async () => {
        const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-clean-live-')));
        cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
        await fs.writeFile(path.join(dir, 'portler.yml'), 'services: {worker: {image: alpine:3.20}}\n');
        await writePids(dir, {
          version: 1, project: dir, startedAt: new Date().toISOString(),
          services: { worker: { pid: await exitedPid(), command: 'docker run', cwd: dir, startedAt: new Date().toISOString(), dockerContainer: container } },
        });
        const pidsPath = path.join(dir, '.portler', 'pids.json');
        const before = await fs.readFile(pidsPath, 'utf8');
        const docker = await fakeDocker(dir, dir);
        const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'clean', ...flags], {
          cwd: dir,
          env: { ...process.env, PATH: `${docker.bin}${path.delimiter}${process.env.PATH ?? ''}`, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
          encoding: 'utf8',
        });
        assert.equal(result.status, 1, 'plain clean must refuse rather than stop a container');
        assert.match(result.stderr, /services are still running: worker/);
        assert.equal(await fs.readFile(pidsPath, 'utf8'), before, 'the only record of the container is retained');
        assert.ok((await docker.calls()).every((call) => call.startsWith('inspect ')), 'refusal does not remove any Docker resource');
      });
    }
  }
});

for (const container of ['c-running', 'c-unreachable']) {
  it(`env preserves the busy port of ${container} without a supervisor`, async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-env-live-')));
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as net.AddressInfo).port;
    await fs.writeFile(path.join(dir, 'portler.yml'), 'services: {worker: {image: alpine:3.20, container_name: '+container+', port: 80}, extra: {command: "sleep 60", port: 81}}\n');
    await writePids(dir, {
      version: 1, project: dir, startedAt: new Date().toISOString(),
      services: { worker: { pid: await exitedPid(), command: 'docker run', cwd: dir, startedAt: new Date().toISOString(), dockerContainer: container } },
    });
    await fs.writeFile(path.join(dir, '.portler', 'state.json'), JSON.stringify({
      version: 1, project: dir, updatedAt: new Date().toISOString(), services: {
        worker: { name: 'worker', port, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', url: `http://localhost:${port}`, containerName: container },
      },
    }));
    const docker = await fakeDocker(dir, dir);
    const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'env'], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, PATH: `${docker.bin}${path.delimiter}${process.env.PATH ?? ''}`, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`PORTLER_WORKER_PORT=${port}\\b`));
  });

  it(`env finds the port of ${container} in pids.json when state.json and the registry are gone`, async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-env-pidport-')));
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as net.AddressInfo).port;
    await fs.writeFile(path.join(dir, 'portler.yml'), 'services: {worker: {image: alpine:3.20, container_name: '+container+', port: 80}}\n');
    await writePids(dir, {
      version: 1, project: dir, startedAt: new Date().toISOString(),
      services: { worker: { pid: await exitedPid(), command: 'docker run', cwd: dir, startedAt: new Date().toISOString(), dockerContainer: container, port } },
    });
    const docker = await fakeDocker(dir, dir);
    const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'env'], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, PATH: `${docker.bin}${path.delimiter}${process.env.PATH ?? ''}`, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`PORTLER_WORKER_PORT=${port}\\b`));
  });

  it(`up k8s refuses overlap with ${container} without a supervisor`, async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-k8s-live-')));
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
    await fs.writeFile(path.join(dir, 'portler.yml'), 'services: {worker: {image: alpine:3.20, port: 80}}\n');
    await writePids(dir, {
      version: 1, project: dir, startedAt: new Date().toISOString(),
      services: { worker: { pid: await exitedPid(), command: 'docker run', cwd: dir, startedAt: new Date().toISOString(), dockerContainer: container } },
    });
    const before = await fs.readFile(path.join(dir, '.portler', 'pids.json'), 'utf8');
    const docker = await fakeDocker(dir, dir);
    await fs.writeFile(path.join(docker.bin, 'kubectl'), [
      '#!/bin/sh',
      'case "$*" in',
      '  *current-context*) echo docker-desktop ;;',
      '  *config*view*) echo https://127.0.0.1:6443 ;;',
      '  *get*namespace*) echo "Error from server (NotFound): namespace not found" >&2; exit 1 ;;',
      '  *) echo "unexpected kubectl mutation" >&2; exit 1 ;;',
      'esac', '',
    ].join('\n'), { mode: 0o755 });
    const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'up', 'k8s', '-d'], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, PATH: `${docker.bin}${path.delimiter}${process.env.PATH ?? ''}`, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /already running: worker/);
    assert.equal(await fs.readFile(path.join(dir, '.portler', 'pids.json'), 'utf8'), before);
  });
}

describe('a broken or missing portler.yml', () => {
  it('ps, down and clean go by .portler/ alone; named services still need the config', { timeout: 20_000 }, async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-broken-config-')));
    const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
    });
    let pid = 0;
    cleanup.push(async () => {
      if (pid > 0) try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
      await fs.rm(dir, { recursive: true, force: true });
    });
    await fs.writeFile(path.join(dir, 'server.js'), "require('node:net').createServer().listen(Number(process.env.PORT), '127.0.0.1');\n");
    await fs.writeFile(path.join(dir, 'portler.yml'), 'services: {worker: {command: "exec node server.js", port: 4999, port_env: PORT}}\n');
    const started = run('up', '-d');
    assert.equal(started.status, 0, started.stderr);
    pid = JSON.parse(await fs.readFile(path.join(dir, '.portler', 'pids.json'), 'utf8')).services.worker.pid;

    await fs.writeFile(path.join(dir, 'portler.yml'), 'services: [oops\n');
    const ps = run('ps');
    assert.equal(ps.status, 0, ps.stderr);
    assert.match(ps.stdout, /worker\s+local\s+\d+\s+running/);
    assert.match(ps.stderr, /"ps" goes by \.portler\/ alone/);
    const named = run('down', 'worker');
    assert.notEqual(named.status, 0, 'a name needs the config');
    assert.doesNotMatch(named.stderr, /goes by \.portler/);

    // A reservation without a PID entry, as `portler env` leaves one.
    const registryPath = path.join(dir, 'global', 'ports.json');
    const before = JSON.parse(await fs.readFile(registryPath, 'utf8'));
    before.ports['4998'] = { ...Object.values(before.ports)[0] as object, service: 'idle', port: 4998 };
    await fs.writeFile(registryPath, JSON.stringify(before));

    await fs.rm(path.join(dir, 'portler.yml'));
    const down = run('down');
    assert.equal(down.status, 0, down.stderr);
    assert.match(down.stdout, /stopped: worker/);
    assert.equal(isPidAlive(pid), false);
    // Stopped: its group id may belong to something else from now on.
    pid = 0;
    const registry = JSON.parse(await fs.readFile(path.join(dir, 'global', 'ports.json'), 'utf8'));
    assert.deepEqual(Object.values(registry.ports).filter((entry) => (entry as { project: string }).project === dir), []);

    const clean = run('clean');
    assert.equal(clean.status, 0, clean.stderr);
    await assert.rejects(fs.stat(path.join(dir, '.portler')));
    assert.match(run('down').stderr, /could not find portler\.yml/, 'with nothing recorded, the config error stands');
  });
});
