import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { parseArgs } from '../src/cli/args.ts';
import { commandUp } from '../src/cli/commands/up.ts';
import { releasePorts } from '../src/ports/index.ts';
import { readRegistry } from '../src/ports/registry.ts';
import { readPids, serviceLogPath, stopServices } from '../src/process/index.ts';
import { writePids } from '../src/process/pids.ts';
import { readState } from '../src/state/index.ts';
import { projectHash } from '../src/util/hash.ts';
import { trustTestKey } from '../src/runtime/pgp.ts';
import { signDetached, TEST_KEY } from './fixtures/pgp.ts';

trustTestKey(TEST_KEY);

let tempDir: string;
let projectDir: string;
let previousCwd: string;
let previousPath: string;
let previousGlobalDir: string | undefined;

async function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (connected: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(connected);
    };
    const timer = setTimeout(() => done(false), 1_000);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// What every fake kubectl here answers: a Docker Desktop context on loopback, ready pods, and
// a real TCP listener for `port-forward`. Each fake appends its own namespace and object answers.
const kubectlCommon = `#!/usr/bin/env node
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const args = process.argv.slice(2);
if (process.env.FAKE_KUBECTL_CALLS) fs.appendFileSync(process.env.FAKE_KUBECTL_CALLS, JSON.stringify(args) + '\\n');
if (args[0] === 'config' && args[1] === 'current-context') {
  console.log('docker-desktop');
} else if (args[0] === 'config' && args[1] === 'view') {
  console.log('https://127.0.0.1:6443');
} else if (args.includes('port-forward')) {
  const localPort = Number(args.find((arg) => /^\\d+:\\d+$/.test(arg)).split(':')[0]);
  const addressAt = args.indexOf('--address');
  const server = net.createServer((socket) => { socket.on('error', () => {}); socket.end(); });
  server.listen(localPort, addressAt === -1 ? '127.0.0.1' : args[addressAt + 1]);
  const close = () => server.close(() => process.exit(0));
  process.on('SIGTERM', close);
  process.on('SIGINT', close);
} else if (args.includes('get') && args.includes('pods')) {
  console.log(JSON.stringify({items: [{status: {phase: 'Running', conditions: [{type: 'Ready', status: 'True'}], containerStatuses: [{restartCount: 0}]}}]}));
}`;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-up-k8s-'));
  projectDir = path.join(tempDir, 'project');
  const binDir = path.join(tempDir, 'bin');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(binDir, { recursive: true });
  // macOS reaches /var through /private/var; use the real path, as process.cwd() and Portler do.
  projectDir = await fs.realpath(projectDir);

  await fs.writeFile(
    path.join(projectDir, 'portler.yml'),
    'port_range: {start: 26000, end: 26999}\nservices:\n  api:\n    image: example/api:latest\n    port: 8080\n    k8s: true\nproxy:\n  routes:\n    /: api\n',
    'utf8',
  );

  // The only kubectl on PATH; its namespace does not exist yet. No cluster or Docker daemon is used.
  const kubectl = `${kubectlCommon} else if (args.includes('get') && args.includes('namespace')) {
  console.error('Error from server (NotFound): namespaces "portler-test" not found');
  process.exit(1);
}
`;
  await fs.writeFile(path.join(binDir, 'kubectl'), kubectl, { mode: 0o755 });

  previousCwd = process.cwd();
  previousPath = process.env.PATH ?? '';
  previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
  process.chdir(projectDir);
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  process.env.PORTLER_GLOBAL_DIR = path.join(tempDir, 'global');
});

afterEach(async () => {
  try {
    const pids = await readPids(projectDir).catch(() => null);
    if (pids && Object.keys(pids.services).length > 0) await stopServices(projectDir, undefined, { force: true });
    await releasePorts(projectDir).catch(() => {});
  } finally {
    process.chdir(previousCwd);
    process.env.PATH = previousPath;
    if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
    else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

describe('Kubernetes proxy lifecycle (fake kubectl)', () => {
  it('stops a detached port-forward whose process id cannot be recorded', async () => {
    const hook = path.join(tempDir, 'reject-pid.mjs');
    await fs.writeFile(hook, `
      import fs from 'node:fs/promises';
      const rename = fs.rename;
      fs.rename = async (from, to) => {
        if (to.startsWith(process.cwd()) && to.endsWith('/pids.json')) {
          const { services } = JSON.parse(await fs.readFile(from, 'utf8'));
          if (services.api?.startedAt !== 'before') {
            await fs.writeFile('forward-pid', String(services.api.pid));
            throw new Error('cannot record the forward');
          }
        }
        return rename(from, to);
      };
    `);
    // Left by an earlier run: it says nothing about this run's forward.
    await writePids(projectDir, { version: 1, project: projectDir, startedAt: 'before', services: { api: { pid: 2 ** 22 + 1, command: 'x', cwd: projectDir, startedAt: 'before' } } });
    const cli = path.join(previousCwd, 'bin/portler.ts');
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--import', hook, cli, 'up', 'k8s', '-d'], { encoding: 'utf8', timeout: 25_000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /cannot record the forward/);
    const pid = Number(await fs.readFile('forward-pid', 'utf8'));
    try {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
    }
    assert.deepEqual((await readRegistry()).ports, {});
  });

  it('starts and records the host proxy after the port-forward is ready, with the --image pin on the port-forward entry', async () => {
    assert.equal(await commandUp(parseArgs(['k8s', '--detach', '--image', 'api=example/api@sha256:pinned'], 'up')), 0);

    const pids = await readPids(projectDir);
    assert.deepEqual(Object.keys(pids?.services ?? {}).sort(), ['api', 'proxy']);
    assert.equal(pids?.services.api?.image, 'example/api@sha256:pinned', 'env rebuilds state from the pin');
    assert.equal(pids?.services.api?.runMode, 'k8s');

    const state = await readState(projectDir);
    assert.ok(state?.services.api);
    assert.ok(state?.services.proxy);
    assert.equal(await canConnect(state!.services.api!.port), true, 'fake Kubernetes port-forward should be live');
    assert.equal(await canConnect(state!.services.proxy!.port), true, 'host reverse proxy should be live');
    assert.match(await fs.readFile(serviceLogPath(projectDir, 'proxy'), 'utf8'), /^listening on /, 'the detached proxy writes its log');

    const stopped = await stopServices(projectDir);
    assert.deepEqual(stopped.unverified, []);
    assert.deepEqual(stopped.failures, []);
    assert.deepEqual(stopped.completed.sort(), ['api', 'proxy']);
    await releasePorts(projectDir);
  });

  it('writes and builds the image of a service that only has a runtime', async () => {
    // A nodejs.org with one release: the Dockerfile needs its list and checksums, never an archive.
    const files = ['linux-x64', 'linux-arm64', 'linux-x64-musl', 'osx-x64-tar', 'osx-arm64-tar'];
    const mirror = http.createServer((request, response) => {
      if (request.url === '/index.json') return void response.end(JSON.stringify([{ version: 'v24.0.0', lts: 'Krypton', files }]));
      const sums = Buffer.from(files.map((file) => `${'a'.repeat(64)}  node-v24.0.0-${file.replace(/^osx-(\w+)-tar$/, 'darwin-$1')}.tar.gz`).join('\n'));
      if (request.url === '/v24.0.0/SHASUMS256.txt') return void response.end(sums);
      if (request.url === '/v24.0.0/SHASUMS256.txt.sig') return void response.end(signDetached(sums));
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mirror.listen(0, '127.0.0.1', resolve));
    const previousMirror = process.env.PORTLER_NODE_MIRROR;
    process.env.PORTLER_NODE_MIRROR = `http://127.0.0.1:${(mirror.address() as net.AddressInfo).port}`;
    try {
      await fs.writeFile(
        path.join(projectDir, 'portler.yml'),
        'port_range: {start: 26000, end: 26999}\nservices:\n  api:\n    runtime: node@24\n    command: node server.js\n    setup: npm ci\n    port: 8080\n',
      );
      const log = path.join(tempDir, 'docker-calls.log');
      await fs.writeFile(path.join(tempDir, 'bin', 'docker'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`, { mode: 0o755 });

      assert.equal(await commandUp(parseArgs(['k8s', '--detach'], 'up')), 0);
      const dockerfile = path.join(projectDir, '.portler', 'build', 'api.Dockerfile');
      const builds = (await fs.readFile(log, 'utf8')).split('\n').filter((call) => call.startsWith('build '));
      assert.equal(builds.length, 1);
      assert.match(builds[0]!, new RegExp(` -f ${dockerfile} ${projectDir}$`));
      assert.match(await fs.readFile(dockerfile, 'utf8'), /RUN \["sh","-lc","npm ci"\]/, 'the setup step k8s mode does not run here is in the image');
      await stopServices(projectDir);
      await releasePorts(projectDir);
    } finally {
      if (previousMirror === undefined) delete process.env.PORTLER_NODE_MIRROR;
      else process.env.PORTLER_NODE_MIRROR = previousMirror;
      await new Promise((resolve) => mirror.close(resolve));
    }
  });
});

describe('foreground teardown after the config grew (fake kubectl)', () => {
  // A fake kubectl that remembers which Deployments were applied and honours
  // `delete --selector`, so what a teardown removes can be read back from it.
  const statefulKubectl = `${kubectlCommon} else if (args.includes('get') && args.includes('namespace')) {
  if (args.some((arg) => arg.includes('jsonpath'))) console.log('Active');
  else console.log(JSON.stringify({metadata: {labels: {
    'app.kubernetes.io/managed-by': 'portler',
    'portler.dev/project': process.env.FAKE_KUBECTL_PROJECT,
  }}}));
} else if (args.includes('apply')) {
  const objects = new Set(load());
  args.forEach((arg, index) => { if (arg === '-f') objects.add(path.basename(args[index + 1], '.yml')); });
  fs.writeFileSync(process.env.FAKE_KUBECTL_STATE, JSON.stringify([...objects]));
} else if (args.includes('delete')) {
  const selector = args[args.indexOf('--selector') + 1] || '';
  const match = selector.match(/app in \\(([^)]+)\\)/);
  const objects = load();
  const removed = objects.filter((name) => !match || match[1].split(',').includes(name));
  fs.writeFileSync(process.env.FAKE_KUBECTL_STATE, JSON.stringify(objects.filter((name) => !removed.includes(name))));
  for (const name of removed) console.log('deployment.apps/' + name + '\\nservice/' + name);
}
function load() {
  const stateFile = process.env.FAKE_KUBECTL_STATE;
  return fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : [];
}
`;

  const cli = (): string => path.resolve(previousCwd, 'bin/portler.ts');
  const cliEnv = (stateFile: string, callsFile: string): NodeJS.ProcessEnv => ({
    ...process.env,
    FAKE_KUBECTL_STATE: stateFile,
    FAKE_KUBECTL_CALLS: callsFile,
    FAKE_KUBECTL_PROJECT: projectHash(projectDir),
  });

  it('leaves a newer run\'s services alone when a foreground run that selected the whole config is interrupted', async () => {
    const binDir = path.join(tempDir, 'bin');
    const stateFile = path.join(tempDir, 'objects.json');
    const callsFile = path.join(tempDir, 'calls.log');
    await fs.writeFile(path.join(binDir, 'kubectl'), statefulKubectl, { mode: 0o755 });
    const env = cliEnv(stateFile, callsFile);
    const config = ['port_range: {start: 27100, end: 27199}', 'services:', '  api:', '    image: example/api:latest', '    port: 8080', ''].join('\n');
    await fs.writeFile(path.join(projectDir, 'portler.yml'), config, 'utf8');

    // `up k8s` with no names starts every service the config has right now: api.
    let output = '';
    const foreground = spawn(process.execPath, ['--experimental-strip-types', cli(), 'up', 'k8s'], {
      cwd: projectDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    foreground.stdout.on('data', (chunk) => (output += chunk));
    foreground.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise<number | null>((resolve) => foreground.once('exit', resolve));

    try {
      const deadline = Date.now() + 30_000;
      while (!output.includes('verified 1 port-forward')) {
        assert.equal(foreground.exitCode, null, `foreground run exited early:\n${output}`);
        assert.ok(Date.now() < deadline, `foreground run never became ready:\n${output}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      // The config grows, and a newer detached run takes the new service.
      await fs.writeFile(path.join(projectDir, 'portler.yml'), `${config}  worker:\n    image: example/worker:latest\n    port: 8081\n`, 'utf8');
      const detached = spawnSync(process.execPath, ['--experimental-strip-types', cli(), 'up', 'k8s', 'worker', '--detach'], {
        cwd: projectDir,
        env,
        encoding: 'utf8',
        timeout: 60_000,
      });
      assert.equal(detached.status, 0, `${detached.stdout}\n${detached.stderr}`);
      assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')).sort(), ['api', 'worker']);

      foreground.kill('SIGINT');
      assert.equal(await exited, 130, output);
    } finally {
      if (foreground.exitCode === null && foreground.signalCode === null) foreground.kill('SIGKILL');
    }

    const deletes = (await fs.readFile(callsFile, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[])
      .filter((call) => call.includes('delete'));
    assert.equal(deletes.length, 1, JSON.stringify(deletes));
    assert.match(deletes[0]![deletes[0]!.indexOf('--selector') + 1]!, /,app in \(api\)$/);

    assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')), ['worker']);
    const pids = await readPids(projectDir);
    assert.deepEqual(Object.keys(pids?.services ?? {}), ['worker']);
  });
});

describe('Kubernetes healthchecks see the env the pods got (fake kubectl)', () => {
  it('resolves an export in the healthcheck URL with use_env values', async () => {
    await fs.writeFile(path.join(projectDir, 'portler.yml'), `port_range: {start: 26000, end: 26999}
use_env: .env
services:
  api:
    image: example/api:latest
    port: 8080
    k8s: true
    env:
      CHECK_PATH: { default: fallback }
    exports:
      health_path: '/\${env.CHECK_PATH}'
    healthcheck:
      url: 'http://localhost:\${api.port}\${api.health_path}'
      timeout_ms: 4000
`, 'utf8');
    await fs.writeFile(path.join(projectDir, '.env'), 'CHECK_PATH=actual\n', 'utf8');
    const kubectl = path.join(tempDir, 'bin', 'kubectl');
    const source = await fs.readFile(kubectl, 'utf8');
    // The forwarded "pod" answers only on the path the env file names.
    await fs.writeFile(
      kubectl,
      source.replace(
        "const server = net.createServer((socket) => { socket.on('error', () => {}); socket.end(); });",
        "const server = require('node:http').createServer((req, res) => { res.statusCode = req.url === '/actual' ? 200 : 404; res.end(); });",
      ),
      { mode: 0o755 },
    );
    assert.equal(await commandUp(parseArgs(['k8s', '--detach'], 'up')), 0);
    const stopped = await stopServices(projectDir);
    assert.deepEqual(stopped.failures, []);
    await releasePorts(projectDir);
  });
});
