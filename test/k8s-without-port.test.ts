/** Kubernetes services without a port have no port-forward and no pids.json entry: commands ask the cluster. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { releasePorts } from '../src/ports/index.ts';
import { readPids, stopServices } from '../src/process/index.ts';
import { writePids } from '../src/process/pids.ts';
import { projectHash } from '../src/util/hash.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));

// Remembers applied Deployments and their run label, honours `delete --selector`, and logs every call.
// FAKE_KUBECTL_FAIL_<APPLY|GET|LOGS> makes those calls fail; FAKE_KUBECTL_UNLABELLED names a Deployment without our labels.
const kubectl = `#!/usr/bin/env node
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const dir = process.env.FAKE_KUBECTL_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(args) + '\\n');
const stateFile = path.join(dir, 'deployed.json');
const deployed = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : []);
const runsFile = path.join(dir, 'runs.json');
const runs = () => (fs.existsSync(runsFile) ? JSON.parse(fs.readFileSync(runsFile, 'utf8')) : {});
if (args.includes('current-context') || args.includes('get-contexts')) {
  console.log('docker-desktop');
} else if (args.includes('config') && args.includes('view')) {
  console.log('https://127.0.0.1:6443');
} else if (args.includes('port-forward')) {
  const mapping = args.find((arg) => /^\\d+:\\d+$/.test(arg));
  const server = net.createServer((socket) => { socket.on('error', () => {}); socket.end(); });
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
  if (process.env.FAKE_KUBECTL_FAIL_GET) { console.error('cluster unreachable'); process.exit(1); }
  for (const name of deployed()) console.log('deployment.apps/' + name);
  if (process.env.FAKE_KUBECTL_UNLABELLED && !args.includes('--selector')) console.log('deployment.apps/' + process.env.FAKE_KUBECTL_UNLABELLED);
} else if (args.includes('apply')) {
  if (process.env.FAKE_KUBECTL_FAIL_APPLY) { console.error('apply refused'); process.exit(1); }
  const names = new Set(deployed());
  const runOf = runs();
  args.forEach((arg, index) => {
    if (arg !== '-f') return;
    const name = path.basename(args[index + 1], '.yml');
    names.add(name);
    const run = fs.readFileSync(args[index + 1], 'utf8').match(/portler\\.dev\\/run: '?(\\w+)/);
    if (run) runOf[name] = run[1];
  });
  fs.writeFileSync(stateFile, JSON.stringify([...names]));
  fs.writeFileSync(runsFile, JSON.stringify(runOf));
} else if (args.includes('delete')) {
  const selector = args[args.indexOf('--selector') + 1] || '';
  const match = selector.match(/app in \\(([^)]+)\\)/);
  const run = selector.match(/portler\\.dev\\/run=(\\w+)/);
  const removed = deployed().filter((name) => (!match || match[1].split(',').includes(name)) && (!run || runs()[name] === run[1]));
  fs.writeFileSync(stateFile, JSON.stringify(deployed().filter((name) => !removed.includes(name))));
  for (const name of removed) console.log('deployment.apps/' + name);
} else if (args[2] === 'logs') {
  if (process.env.FAKE_KUBECTL_FAIL_LOGS) { console.error('no pods'); process.exit(1); }
  console.log('pod says hello');
}
`;

const CONFIG = [
  'port_range: {start: 23500, end: 23599}',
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

function foregroundUp(args: string[]) {
  const child = spawn(process.execPath, ['--experimental-strip-types', cli, 'up', 'k8s', ...args], { cwd: projectDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  const waitFor = async (text: string): Promise<void> => {
    const deadline = Date.now() + 60_000;
    while (!output.includes(text)) {
      assert.equal(child.exitCode, null, `foreground run exited early:\n${output}`);
      assert.ok(Date.now() < deadline, `foreground run never printed ${JSON.stringify(text)}:\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  return { child, exited, waitFor, kill, output: () => output };
}

async function launchRecord(): Promise<{ services?: string[] } & Record<string, unknown>> {
  return JSON.parse(await fs.readFile(path.join(projectDir, '.portler', 'k8s-context.json'), 'utf8'));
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
    assert.ok(existsSync(path.join(projectDir, '.portler', 'k8s-context.json')), '"down k8s worker" finds it through the launch record');
  });

  it('a failed start leaves a same-named Deployment without our labels, which apply would take over', async () => {
    const result = portler(['up', 'k8s', 'api', '-d'], { FAKE_KUBECTL_FAIL_APPLY: '1', FAKE_KUBECTL_UNLABELLED: 'api' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /left api in the cluster: it was deployed before this run/);
    assert.deepEqual(await deletes(), []);
  });

  it('a failed start leaves a Deployment an earlier run made', async () => {
    await fs.writeFile(path.join(tempDir, 'deployed.json'), JSON.stringify(['api']));
    const result = portler(['up', 'k8s', 'api', '-d'], { FAKE_KUBECTL_FAIL_APPLY: '1' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /left api in the cluster: it was deployed before this run/);
    assert.deepEqual(await deployed(), ['api']);
    assert.deepEqual(await deletes(), []);
    assert.ok(existsSync(path.join(projectDir, '.portler', 'k8s-context.json')), 'the launch record stays with the Deployment');
  });

  it('starts a port-less service over a same-named Deployment without our labels', async () => {
    const result = portler(['up', 'k8s', 'worker', '-d'], { FAKE_KUBECTL_UNLABELLED: 'worker' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(await deployed(), ['worker']);
  });
});

describe('a foreground up k8s of a service without a port', () => {
  // A `portler logs` call. The foreground run follows the pod logs too, and starts its `kubectl logs --follow` again
  // whenever the fake one ends, at any time in between.
  const ownLogs = (call: string[]): boolean => call[2] === 'logs' && !call.includes('--follow');
  it('stays until Ctrl-C and shows the pod logs, while ps, run and logs see the service in the cluster', async () => {
    const foreground = foregroundUp(['worker']);
    try {
      await foreground.waitFor('press Ctrl+C');
      await foreground.waitFor('[worker] pod says hello');
      assert.equal(foreground.child.exitCode, null, `foreground run exited without Ctrl-C:\n${foreground.output()}`);
      assert.match(await fs.readFile(path.join(projectDir, '.portler', 'k8s', 'worker.yml'), 'utf8'), /args:\n\s+- sh\n\s+- '-lc'\n\s+- 'exec \.\/work'/);

      const ps = portler(['ps']);
      assert.equal(ps.status, 0, ps.stderr);
      assert.match(ps.stdout, /worker\s+k8s\s+-\s+running \(cluster\)/);
      const psJson = portler(['ps', '--json']);
      assert.equal(psJson.status, 0, psJson.stderr);
      assert.deepEqual(JSON.parse(psJson.stdout).services, [{
        name: 'worker', mode: 'k8s', prod: false, pid: null, status: 'running', via: 'cluster', starting: false,
        port: null, transport: null, url: null, shared: null, container: null, image: null,
      }]);
      const listCall = (await fs.readFile(path.join(tempDir, 'calls.log'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]).findLast((call) => call.includes('deployment'))!;
      assert.ok(listCall.includes('--request-timeout=10s'), JSON.stringify(listCall));

      const run = portler(['run', 'worker', '--', 'printenv', 'MODE']);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout.trim(), 'cluster');

      await fs.mkdir(path.join(projectDir, '.portler', 'logs'), { recursive: true });
      await fs.writeFile(path.join(projectDir, '.portler', 'logs', 'worker.log'), 'stale local line\n');
      const logs = portler(['logs', 'worker']);
      assert.equal(logs.status, 0, logs.stderr);
      assert.match(logs.stdout, /\[worker\] pod says hello/);
      assert.doesNotMatch(logs.stdout, /stale local line/);
      const logCall = (await fs.readFile(path.join(tempDir, 'calls.log'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]).find(ownLogs)!;
      assert.deepEqual(logCall.slice(0, 3), ['--context', 'docker-desktop', 'logs']);
      assert.ok(logCall.includes('--tail=-1'), JSON.stringify(logCall));
      assert.match(logCall[logCall.indexOf('--selector') + 1]!, /,app in \(worker\)$/);
      const tailed = portler(['logs', 'worker', '--tail', '5']);
      assert.equal(tailed.status, 0, tailed.stderr);
      const tailCall = (await fs.readFile(path.join(tempDir, 'calls.log'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]).findLast(ownLogs)!;
      // kubectl takes the last --tail it is given.
      assert.equal(tailCall.at(-1), '--tail=5', JSON.stringify(tailCall));

      const failedLogs = portler(['logs', 'worker'], { FAKE_KUBECTL_FAIL_LOGS: '1' });
      assert.equal(failedLogs.status, 1, failedLogs.stdout + failedLogs.stderr);
      assert.match(failedLogs.stderr, /\[worker\] no pods/);

      const unreachableRun = portler(['run', 'worker', '--', 'printenv', 'MODE'], { FAKE_KUBECTL_FAIL_GET: '1' });
      assert.equal(unreachableRun.status, 0, unreachableRun.stderr);
      assert.equal(unreachableRun.stdout.trim(), 'local');
      assert.match(unreachableRun.stderr, /could not ask the cluster whether worker runs there; using the local environment/);

      const unreachableLogs = portler(['logs', 'worker'], { FAKE_KUBECTL_FAIL_GET: '1' });
      assert.equal(unreachableLogs.status, 3, unreachableLogs.stdout + unreachableLogs.stderr);
      assert.match(unreachableLogs.stderr, /could not reach the cluster this project runs in \(kubectl context "docker-desktop"\); no logs for worker/);
      assert.doesNotMatch(unreachableLogs.stdout, /stale local line/);

      const startedAt = new Date().toISOString();
      await writePids(projectDir, { version: 1, project: projectDir, startedAt, services: { worker: { pid: 4_194_303, command: './work', cwd: projectDir, startedAt } } });
      const deadPs = portler(['ps']);
      assert.equal(deadPs.status, 0, deadPs.stderr);
      assert.match(deadPs.stdout, /worker\s+k8s\s+-\s+running \(cluster\)/);
      assert.doesNotMatch(deadPs.stdout, /4194303/);
      const deadLogs = portler(['logs', 'worker']);
      assert.equal(deadLogs.status, 0, deadLogs.stderr);
      assert.match(deadLogs.stdout, /\[worker\] pod says hello/);
      assert.doesNotMatch(deadLogs.stdout, /stale local line/);
      await fs.rm(path.join(projectDir, '.portler', 'pids.json'));

      const down = portler(['down', 'worker']);
      assert.equal(down.status, 0, down.stderr);
      assert.match(down.stderr, /may still run in the cluster; "portler down k8s worker" deletes it/);
      assert.deepEqual(await deployed(), ['worker']);

      foreground.child.kill('SIGINT');
      assert.equal(await foreground.exited, 130, foreground.output());
    } finally {
      foreground.kill();
    }
    assert.deepEqual(await deployed(), []);
  });

  it('on Ctrl-C deletes nothing a later run deployed in its place', async () => {
    const foreground = foregroundUp(['worker']);
    try {
      await foreground.waitFor('press Ctrl+C');
      const downK8s = portler(['down', 'k8s', 'worker']);
      assert.equal(downK8s.status, 0, downK8s.stdout + downK8s.stderr);
      assert.deepEqual(await deployed(), []);
      const again = portler(['up', 'k8s', 'worker', '-d']);
      assert.equal(again.status, 0, again.stdout + again.stderr);
      assert.deepEqual(await deployed(), ['worker']);

      foreground.child.kill('SIGINT');
      assert.equal(await foreground.exited, 130, foreground.output());
    } finally {
      foreground.kill();
    }
    assert.deepEqual(await deployed(), ['worker']);
    assert.ok(existsSync(path.join(projectDir, '.portler', 'k8s-context.json')), 'the launch record of the later run is kept');
    assert.deepEqual((await launchRecord()).services, ['worker'], 'the later run\'s worker stays recorded');
  });
});

describe('down and clean on a Kubernetes stack', () => {
  it('plain down and clean say what stays in the cluster', async () => {
    const up = portler(['up', 'k8s', 'api', '-d']);
    assert.equal(up.status, 0, up.stdout + up.stderr);

    const down = portler(['down']);
    assert.equal(down.status, 0, down.stderr);
    assert.match(down.stderr, /what "portler up k8s" deployed may still run in the cluster; "portler down k8s" deletes it/);
    assert.deepEqual(await deployed(), ['api']);

    const clean = portler(['clean']);
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stderr, /forgot kubectl context "docker-desktop", where "portler up k8s" started this project/);
  });

  it('plain down works with a broken launch record', async () => {
    const up = portler(['up', 'k8s', 'api', '-d']);
    assert.equal(up.status, 0, up.stdout + up.stderr);
    assert.equal(portler(['down']).status, 0);
    await fs.writeFile(path.join(projectDir, '.portler', 'k8s-context.json'), '{');

    const down = portler(['down']);
    assert.equal(down.status, 0, down.stdout + down.stderr);
  });
});

describe('a Kubernetes stack whose cluster cannot be reached', () => {
  it('ps and logs keep the service without a port, say the cluster is unreachable, and exit 3', async () => {
    const up = portler(['up', 'k8s', 'api', 'worker', '-d']);
    assert.equal(up.status, 0, up.stdout + up.stderr);
    const unreachable = { FAKE_KUBECTL_FAIL_GET: '1' };
    const warning = /could not reach the cluster this project runs in \(kubectl context "docker-desktop": kubectl could not list its Deployments\)/;

    const ps = portler(['ps'], unreachable);
    assert.equal(ps.status, 3, ps.stdout + ps.stderr);
    assert.match(ps.stdout, /api\s+k8s\s+\d+\s+running\s/);
    assert.match(ps.stdout, /worker\s+k8s\s+-\s+unknown \(cluster unreachable\)/);
    assert.match(ps.stderr, warning);
    const psJson = portler(['ps', '--json'], unreachable);
    assert.equal(psJson.status, 3, psJson.stderr);
    const rows = JSON.parse(psJson.stdout).services as Array<Record<string, unknown>>;
    assert.deepEqual(rows.map((row) => [row.name, row.status, row.via]), [['api', 'running', 'pid'], ['worker', 'unknown', 'cluster']]);
    const reachable = portler(['ps', '--json']);
    assert.equal(reachable.status, 0, reachable.stderr);
    assert.deepEqual(JSON.parse(reachable.stdout).services.map((row: Record<string, unknown>) => [row.name, row.status, row.via]), [['api', 'running', 'pid'], ['worker', 'running', 'cluster']]);

    await fs.mkdir(path.join(projectDir, '.portler', 'logs'), { recursive: true });
    await fs.writeFile(path.join(projectDir, '.portler', 'logs', 'worker.log'), 'stale local line\n');
    const logsWorker = portler(['logs', 'worker'], unreachable);
    assert.equal(logsWorker.status, 3, logsWorker.stdout + logsWorker.stderr);
    assert.doesNotMatch(logsWorker.stdout, /stale local line/);
    assert.match(logsWorker.stderr, /could not reach the cluster this project runs in \(kubectl context "docker-desktop"\); no logs for worker/);
    const logsAll = portler(['logs'], unreachable);
    assert.equal(logsAll.status, 3, logsAll.stdout + logsAll.stderr);
    assert.match(logsAll.stdout, /\[api\] pod says hello/);

    const downWorker = portler(['down', 'k8s', 'worker']);
    assert.equal(downWorker.status, 0, downWorker.stdout + downWorker.stderr);
    const after = portler(['ps'], unreachable);
    assert.equal(after.status, 3, after.stderr);
    assert.doesNotMatch(after.stdout, /worker/);
  });

  it('ps with names that all have a running port-forward does not depend on the cluster', async () => {
    const up = portler(['up', 'k8s', 'api', 'worker', '-d']);
    assert.equal(up.status, 0, up.stdout + up.stderr);
    const ps = portler(['ps', 'api'], { FAKE_KUBECTL_FAIL_GET: '1' });
    assert.equal(ps.status, 0, ps.stdout + ps.stderr);
    assert.doesNotMatch(ps.stderr, /could not reach/);
    assert.match(ps.stdout, /api\s+k8s\s+\d+\s+running\s/);
  });

  it('keeps a record from an older Portler without a service list, so logs still falls back to local logs', async () => {
    const first = portler(['up', 'k8s', 'worker', '-d']);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const { services, ...older } = await launchRecord();
    assert.deepEqual(services, ['worker']);
    await fs.writeFile(path.join(projectDir, '.portler', 'k8s-context.json'), JSON.stringify(older));
    const second = portler(['up', 'k8s', 'api', '-d']);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.equal((await launchRecord()).services, undefined, 'a list started now would miss worker');

    await fs.mkdir(path.join(projectDir, '.portler', 'logs'), { recursive: true });
    await fs.writeFile(path.join(projectDir, '.portler', 'logs', 'worker.log'), 'local line\n');
    const logs = portler(['logs', 'worker'], { FAKE_KUBECTL_FAIL_GET: '1' });
    assert.match(logs.stderr, /could not list the Deployments "portler up k8s" started; a service without a port-forward shows its local logs only/);
    assert.match(logs.stdout, /local line/);
    const ps = portler(['ps', 'worker'], { FAKE_KUBECTL_FAIL_GET: '1' });
    assert.equal(ps.status, 3, ps.stdout + ps.stderr);
    assert.match(ps.stderr, /could not reach the cluster this project runs in/);
  });

  it('a foreground run that leaves a Deployment keeps a service another run re-applied in the record', async () => {
    await fs.writeFile(path.join(projectDir, 'portler.yml'), `${CONFIG}  jobs:\n    image: example/jobs:latest\n    command: ./jobs\n`);
    env = { ...env, FAKE_KUBECTL_UNLABELLED: 'jobs' };
    const foreground = foregroundUp(['worker', 'jobs']);
    try {
      await foreground.waitFor('press Ctrl+C');
      assert.equal(portler(['down', 'k8s', 'worker']).status, 0);
      const again = portler(['up', 'k8s', 'worker', '-d']);
      assert.equal(again.status, 0, again.stdout + again.stderr);
      foreground.child.kill('SIGINT');
      assert.equal(await foreground.exited, 130, foreground.output());
      assert.match(foreground.output(), /left jobs in the cluster/);
    } finally {
      foreground.kill();
    }
    assert.ok((await deployed()).includes('worker'));
    assert.ok((await launchRecord()).services?.includes('worker'), 'the worker the later run started stays recorded');
  });

  it('a start that fails before it applies anything adds no names to an earlier record', async () => {
    const earlier = portler(['up', 'k8s', 'worker', '-d']);
    assert.equal(earlier.status, 0, earlier.stdout + earlier.stderr);
    const failed = portler(['up', 'k8s', 'api', '-d'], { FAKE_KUBECTL_FAIL_GET: '1' });
    assert.notEqual(failed.status, 0, failed.stdout + failed.stderr);
    assert.deepEqual((await launchRecord()).services, ['worker']);
  });

  it('a foreground run stopped with Ctrl-C takes its own service out of the record an earlier run wrote', async () => {
    const earlier = portler(['up', 'k8s', 'api', '-d']);
    assert.equal(earlier.status, 0, earlier.stdout + earlier.stderr);
    const foreground = foregroundUp(['worker']);
    try {
      await foreground.waitFor('press Ctrl+C');
      assert.deepEqual((await launchRecord()).services, ['api', 'worker']);
      foreground.child.kill('SIGINT');
      assert.equal(await foreground.exited, 130, foreground.output());
    } finally {
      foreground.kill();
    }
    assert.deepEqual(await deployed(), ['api']);
    assert.deepEqual((await launchRecord()).services, ['api']);
  });
});
