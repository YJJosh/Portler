/** Kubernetes services without a port have no port-forward and no pids.json entry: commands ask the cluster. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { releasePorts } from '../src/ports/index.ts';
import { readPids, stopServices } from '../src/process/index.ts';
import { projectHash } from '../src/util/hash.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));

// Remembers applied Deployments, honours `delete --selector`, and logs every call.
// FAKE_KUBECTL_FAIL_APPLY makes every apply fail.
const kubectl = `#!/usr/bin/env node
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const dir = process.env.FAKE_KUBECTL_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(args) + '\\n');
const stateFile = path.join(dir, 'deployed.json');
const deployed = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : []);
if (args.includes('current-context') || args.includes('get-contexts')) {
  console.log('docker-desktop');
} else if (args.includes('config') && args.includes('view')) {
  console.log('https://127.0.0.1:6443');
} else if (args.includes('port-forward')) {
  const mapping = args.find((arg) => /^\\d+:\\d+$/.test(arg));
  const server = net.createServer((socket) => socket.end());
  server.listen(Number(mapping.split(':')[0]), '127.0.0.1');
  const close = () => server.close(() => process.exit(0));
  process.on('SIGTERM', close);
  process.on('SIGINT', close);
} else if (args.includes('get') && args.includes('namespace')) {
  if (args.some((arg) => arg.includes('jsonpath'))) console.log('Active');
  else console.log(JSON.stringify({metadata: {labels: {
    'app.kubernetes.io/managed-by': 'portler',
    'portler.dev/project': process.env.FAKE_KUBECTL_PROJECT,
  }}}));
} else if (args.includes('get') && args.includes('pods')) {
  console.log(JSON.stringify({items: [{status: {phase: 'Running', conditions: [{type: 'Ready', status: 'True'}], containerStatuses: [{restartCount: 0}]}}]}));
} else if (args.includes('get') && args.includes('deployment')) {
  for (const name of deployed()) console.log('deployment.apps/' + name);
} else if (args.includes('apply')) {
  if (process.env.FAKE_KUBECTL_FAIL_APPLY) { console.error('apply refused'); process.exit(1); }
  const names = new Set(deployed());
  args.forEach((arg, index) => { if (arg === '-f') names.add(path.basename(args[index + 1], '.yml')); });
  fs.writeFileSync(stateFile, JSON.stringify([...names]));
} else if (args.includes('delete')) {
  const selector = args[args.indexOf('--selector') + 1] || '';
  const match = selector.match(/app in \\(([^)]+)\\)/);
  const removed = deployed().filter((name) => !match || match[1].split(',').includes(name));
  fs.writeFileSync(stateFile, JSON.stringify(deployed().filter((name) => !removed.includes(name))));
  for (const name of removed) console.log('deployment.apps/' + name);
} else if (args[2] === 'logs') {
  console.log('pod says hello');
}
`;

const CONFIG = [
  'port_range: {start: 56300, end: 56399}',
  'services:',
  '  api:',
  '    image: example/api:latest',
  '    port: 8080',
  '  worker:',
  '    image: example/worker:latest',
  '    command: ./work',
  '    env: {MODE: local}',
  '    k8s: {env: {MODE: cluster}}',
  '',
].join('\n');

let tempDir: string;
let projectDir: string;
let env: NodeJS.ProcessEnv;
let previousGlobalDir: string | undefined;

beforeEach(async () => {
  tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-k8s-noport-')));
  projectDir = path.join(tempDir, 'project');
  const binDir = path.join(tempDir, 'bin');
  await fs.mkdir(projectDir);
  await fs.mkdir(binDir);
  await fs.writeFile(path.join(binDir, 'kubectl'), kubectl, { mode: 0o755 });
  await fs.writeFile(path.join(projectDir, 'portler.yml'), CONFIG);
  previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
  process.env.PORTLER_GLOBAL_DIR = path.join(tempDir, 'global');
  env = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    PORTLER_GLOBAL_DIR: path.join(tempDir, 'global'),
    PORTLER_NO_UPDATE_CHECK: '1',
    FAKE_KUBECTL_DIR: tempDir,
    FAKE_KUBECTL_PROJECT: projectHash(projectDir),
  };
});

afterEach(async () => {
  const pids = await readPids(projectDir).catch(() => null);
  if (pids && Object.keys(pids.services).length > 0) await stopServices(projectDir, undefined, { force: true });
  await releasePorts(projectDir).catch(() => {});
  if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
  await fs.rm(tempDir, { recursive: true, force: true });
});

function portler(args: string[], extra: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], { cwd: projectDir, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000 });
}

async function deployed(): Promise<string[]> {
  return JSON.parse(await fs.readFile(path.join(tempDir, 'deployed.json'), 'utf8').catch(() => '[]')) as string[];
}

async function deletes(): Promise<string[][]> {
  const log = await fs.readFile(path.join(tempDir, 'calls.log'), 'utf8').catch(() => '');
  return log.split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]).filter((call) => call.includes('delete'));
}

describe('Kubernetes services already in the cluster', () => {
  it('refuses to start a port-less service that is already deployed, and deletes nothing', async () => {
    await fs.writeFile(path.join(tempDir, 'deployed.json'), JSON.stringify(['worker']));
    const result = portler(['up', 'k8s', 'worker', '-d']);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /already running in Kubernetes: worker\. Use "portler down k8s worker" first/);
    assert.deepEqual(await deployed(), ['worker']);
    assert.deepEqual(await deletes(), []);
  });

  it('a failed start leaves a Deployment an earlier run made', async () => {
    await fs.writeFile(path.join(tempDir, 'deployed.json'), JSON.stringify(['api']));
    const result = portler(['up', 'k8s', 'api', '-d'], { FAKE_KUBECTL_FAIL_APPLY: '1' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /left api in the cluster: it was deployed before this run/);
    assert.deepEqual(await deployed(), ['api']);
    assert.deepEqual(await deletes(), []);
  });
});

describe('a foreground up k8s of a service without a port', () => {
  it('stays until Ctrl-C and shows the pod logs, while ps, run and logs see the service in the cluster', async () => {
    const foreground = spawn(process.execPath, ['--experimental-strip-types', cli, 'up', 'k8s', 'worker'], { cwd: projectDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    foreground.stdout.on('data', (chunk) => (output += chunk));
    foreground.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise<number | null>((resolve) => foreground.once('exit', resolve));
    try {
      const deadline = Date.now() + 60_000;
      while (!output.includes('press Ctrl+C')) {
        assert.equal(foreground.exitCode, null, `foreground run exited early:\n${output}`);
        assert.ok(Date.now() < deadline, `foreground run never became ready:\n${output}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      while (!output.includes('[worker] pod says hello')) {
        assert.ok(Date.now() < deadline, `foreground run never showed the pod's logs:\n${output}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(foreground.exitCode, null, `foreground run exited without Ctrl-C:\n${output}`);
      assert.match(await fs.readFile(path.join(projectDir, '.portler', 'k8s', 'worker.yml'), 'utf8'), /args:\n\s+- sh\n\s+- '-lc'\n\s+- '\.\/work'/);

      const ps = portler(['ps']);
      assert.equal(ps.status, 0, ps.stderr);
      assert.match(ps.stdout, /worker\s+k8s\s+-\s+running \(cluster\)/);

      const run = portler(['run', 'worker', '--', 'printenv', 'MODE']);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout.trim(), 'cluster');

      await fs.mkdir(path.join(projectDir, '.portler', 'logs'), { recursive: true });
      await fs.writeFile(path.join(projectDir, '.portler', 'logs', 'worker.log'), 'stale local line\n');
      const logs = portler(['logs', 'worker']);
      assert.equal(logs.status, 0, logs.stderr);
      assert.match(logs.stdout, /\[worker\] pod says hello/);
      assert.doesNotMatch(logs.stdout, /stale local line/);
      const logCall = (await fs.readFile(path.join(tempDir, 'calls.log'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]).find((call) => call[2] === 'logs')!;
      assert.deepEqual(logCall.slice(0, 3), ['--context', 'docker-desktop', 'logs']);
      assert.ok(logCall.includes('--tail=-1'), JSON.stringify(logCall));
      assert.match(logCall[logCall.indexOf('--selector') + 1]!, /,app in \(worker\)$/);

      foreground.kill('SIGINT');
      assert.equal(await exited, 130, output);
    } finally {
      if (foreground.exitCode === null && foreground.signalCode === null) foreground.kill('SIGKILL');
    }
    assert.deepEqual(await deployed(), []);
  });
});

describe('down and clean on a Kubernetes stack', () => {
  it('plain down and clean say what stays in the cluster', async () => {
    const up = portler(['up', 'k8s', 'api', '-d']);
    assert.equal(up.status, 0, up.stdout + up.stderr);

    const down = portler(['down']);
    assert.equal(down.status, 0, down.stderr);
    assert.match(down.stderr, /what "portler up k8s" deployed stays in the cluster; "portler down k8s" deletes it/);
    assert.deepEqual(await deployed(), ['api']);

    const clean = portler(['clean']);
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stderr, /forgot kubectl context "docker-desktop", where "portler up k8s" started this project/);
  });
});
