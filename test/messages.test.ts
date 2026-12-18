import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { recordedVolumeSet, recoveryCommand, upSuggestion } from '../src/cli/commands/down.ts';
import { restartSuggestion } from '../src/cli/commands/up.ts';
import { ensureNoOverlap } from '../src/cli/services.ts';
import { readProcessStartToken, writePids } from '../src/process/index.ts';
import { pidsPath } from '../src/process/pids.ts';
import type { PidServiceInfo, ServiceConfig } from '../src/types/index.ts';
import { projectHash } from '../src/util/hash.ts';
import { withDirLock } from '../src/util/lock.ts';
import './own-global-dir.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const projects: string[] = [];

afterEach(async () => {
  for (const projectDir of projects.splice(0)) {
    if (await fs.access(pidsPath(projectDir)).then(() => true, () => false)) portler(projectDir, 'down');
    await fs.rm(path.dirname(projectDir), { recursive: true, force: true });
  }
});

async function project(yaml: string, files: Record<string, string> = {}): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-messages-')));
  const projectDir = path.join(dir, 'app');
  await fs.mkdir(projectDir);
  await fs.writeFile(path.join(projectDir, 'portler.yml'), yaml);
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(projectDir, name), content);
  projects.push(projectDir);
  return projectDir;
}

function portler(projectDir: string, ...args: string[]) {
  return portlerWith(projectDir, {}, ...args);
}

function portlerWith(projectDir: string, extraEnv: NodeJS.ProcessEnv, ...args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, PORTLER_GLOBAL_DIR: path.join(path.dirname(projectDir), 'global'), ...extraEnv };
  delete env.PORT;
  delete env.PUBLIC_URL;
  delete env.ADMIN_TOKEN;
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], { cwd: projectDir, env, encoding: 'utf8' });
}

/** A portler.yml of node servers: [name, port, depends_on]. */
function stack(...services: Array<[string, number, string?]>): string {
  const lines = services.flatMap(([name, port, deps]) => [`  ${name}:`, '    command: node server.js', `    port: ${port}`, '    port_env: PORT', ...(deps ? [`    depends_on: [${deps}]`] : [])]);
  return ['services:', ...lines, ''].join('\n');
}

const server = "require('http').createServer((_, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');\n";

describe('up for a service that is partly running', () => {
  it('suggests restart before down, built from the refused invocation', () => {
    assert.throws(
      () => ensureNoOverlap(new Set(['redis']), ['redis', 'worker'], 'portler restart worker'),
      /^Error: already running: redis\. .*"portler restart worker".*"portler down redis" first\.$/,
    );
    // No alternative: Kubernetes mode, which restart does not cover.
    assert.throws(() => ensureNoOverlap(new Set(['redis']), ['redis'], undefined), /^Error: already running: redis\. Use "portler down redis" first\.$/);

    assert.equal(restartSuggestion({}, 'local', ['worker']), 'portler restart worker');
    assert.equal(
      restartSuggestion(
        { file: 'deploy/portler.yml', prod: true, setup: false, images: { worker: 'registry/worker@sha256:abc' }, volumeSet: 'feat x' },
        'docker',
        ['worker'],
      ),
      "portler restart docker worker --file deploy/portler.yml --prod --no-setup --image worker=registry/worker@sha256:abc --volume-set 'feat x'",
    );
  });

  it('names only what is not running, keeps the options, and the suggestion works, or suggests only down when restart would refuse', async () => {
    const projectDir = await project(stack(['db', 4200], ['api', 4201, 'db']), { 'server.js': server });
    assert.equal(portler(projectDir, 'up', '-d', 'db').status, 0);

    const refused = portler(projectDir, 'up', '--file', 'portler.yml', '--no-setup', 'api');
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /use "portler restart api --file portler\.yml --no-setup" .*"portler down db" first/);

    const all = portler(projectDir, 'up', '-d');
    assert.equal(all.status, 1, all.stdout + all.stderr);
    assert.match(all.stderr, /use "portler restart api"/);

    // db runs in development mode, so a restart under --prod would refuse it.
    const prod = portler(projectDir, 'up', '-d', '--prod', 'api');
    assert.equal(prod.status, 1, prod.stdout + prod.stderr);
    assert.match(prod.stderr, /already running: db\. Use "portler down db" first\./);
    assert.doesNotMatch(prod.stderr, /portler restart/);

    const restart = portler(projectDir, 'restart', 'api', '--file', 'portler.yml', '--no-setup');
    assert.equal(restart.status, 0, restart.stdout + restart.stderr);
    assert.match(portler(projectDir, 'ps').stdout, /^api\s.*running/m);
  });
});

describe('down for one service', () => {
  it('warns about running services that depend on it', async () => {
    const projectDir = await project(stack(['db', 4100], ['api', 4101, 'db']), { 'server.js': server });
    const up = portler(projectDir, 'up', '-d');
    assert.equal(up.status, 0, up.stdout + up.stderr);

    const down = portler(projectDir, 'down', 'db');
    assert.equal(down.status, 0, down.stdout + down.stderr);
    assert.match(down.stdout, /stopped: db/);
    assert.match(down.stderr, /warning: still running and depending on what was stopped: api \(on db\)\..*"portler up -d db"/);

    const downApi = portler(projectDir, 'down', 'api');
    assert.equal(downApi.status, 0, downApi.stdout + downApi.stderr);
    assert.doesNotMatch(downApi.stderr, /warning/);
  });
});

function entry(fields: Partial<PidServiceInfo>): PidServiceInfo {
  return { pid: 1, command: 'x', cwd: '/', startedAt: new Date(0).toISOString(), ...fields };
}

describe('the up a dependents warning suggests', () => {
  it('starts the services again the way they were started, on the volume set they were on, only when one command can', () => {
    assert.equal(upSuggestion(['db'], [entry({ runMode: 'local' })], 'local', undefined), 'portler up -d db');
    assert.equal(
      upSuggestion(['db'], [entry({ runMode: 'docker', prod: true, setup: false, image: 'registry/pg@sha256:abc' })], 'local', 'deploy/portler.yml'),
      'portler up docker -d db --file deploy/portler.yml --prod --no-setup --image db=registry/pg@sha256:abc',
    );
    // An older entry records no mode: the mode down ran in stands in for it.
    assert.equal(upSuggestion(['db'], [entry({})], 'docker', undefined), 'portler up docker -d db');
    assert.equal(upSuggestion(['db'], [undefined], 'k8s', undefined), undefined);
    assert.equal(upSuggestion(['db'], [entry({ runMode: 'k8s' })], 'local', undefined), undefined);
    assert.equal(upSuggestion(['db', 'cache'], [entry({ runMode: 'docker' }), entry({ runMode: 'local' })], 'local', undefined), undefined, 'different modes');
    assert.equal(upSuggestion(['db', 'cache'], [entry({ prod: true }), entry({})], 'local', undefined), undefined, 'prod and development');

    const docker = entry({ runMode: 'docker', dockerContainer: 'c-db' });
    assert.equal(upSuggestion(['db'], [docker], 'local', undefined, ['branch'], undefined), 'portler up docker -d db --volume-set branch');
    assert.equal(upSuggestion(['db'], [docker], 'local', undefined, [''], undefined), 'portler up docker -d db');
    assert.equal(upSuggestion(['db', 'cache'], [docker, docker], 'local', undefined, ['branch', undefined], undefined), 'portler up docker -d db cache --volume-set branch');
    assert.equal(upSuggestion(['db', 'cache'], [docker, docker], 'local', undefined, ['branch', ''], undefined), undefined);
    assert.equal(upSuggestion(['db'], [docker], 'local', undefined, [null], undefined), undefined);
    // Base volumes have no flag, so PORTLER_VOLUME_SET would make a plain up pick another set.
    assert.equal(upSuggestion(['db'], [docker], 'local', undefined, [''], 'branch'), undefined);
    assert.equal(upSuggestion(['db'], [docker], 'local', undefined, ['branch'], 'other'), 'portler up docker -d db --volume-set branch');

    // recordedVolumeSet: null when an older entry cannot tell, undefined when no managed volume is mounted.
    const service = (volumes: string[]): ServiceConfig =>
      ({ dependsOn: [], env: {}, docker: { image: 'postgres:16-alpine', volumes } }) as unknown as ServiceConfig;
    assert.equal(recordedVolumeSet(service(['@data:/data']), entry({ runMode: 'local', dockerContainer: 'c', volumeSet: 'branch' })), 'branch');
    assert.equal(recordedVolumeSet(service(['@data:/data']), entry({ runMode: 'local', dockerContainer: 'c', volumeSet: '' })), '');
    assert.equal(recordedVolumeSet(service(['@data:/data']), entry({ runMode: 'local', dockerContainer: 'c' })), null);
    assert.equal(recordedVolumeSet(service(['./data:/data']), entry({ runMode: 'local', dockerContainer: 'c' })), undefined);
    assert.equal(recordedVolumeSet(service(['@data:/data']), entry({ runMode: 'local' })), undefined);
    assert.equal(recordedVolumeSet(service(['@data:/data']), undefined), undefined);
  });

  it('restarts instead when a prerequisite still runs, and only when restart would accept it', () => {
    const docker = entry({ runMode: 'docker', dockerContainer: 'c-db', prod: true });
    const cache = entry({ runMode: 'docker', dockerContainer: 'c-cache', prod: true });
    assert.equal(
      recoveryCommand(['db'], [docker], 'local', 'deploy/portler.yml', ['branch'], [cache], undefined),
      "portler restart docker db --file deploy/portler.yml --prod --volume-set branch",
    );
    assert.equal(recoveryCommand(['db'], [entry({ runMode: 'local' })], 'local', undefined, [], [entry({ runMode: 'local' })], undefined), 'portler restart db');
    assert.equal(recoveryCommand(['db'], [docker], 'local', undefined, [''], [], undefined), 'portler up docker -d db --prod');
    assert.equal(recoveryCommand(['db'], [docker], 'local', undefined, [''], [entry({ runMode: 'docker' })], undefined), undefined);
    assert.equal(recoveryCommand(['db'], [docker], 'local', undefined, [''], [entry({ runMode: 'local', prod: true })], undefined), undefined);
    assert.equal(recoveryCommand(['db'], [docker], 'local', undefined, [''], [entry({ prod: true })], undefined), undefined);
    assert.equal(recoveryCommand(['db'], [undefined], 'k8s', undefined, [], [entry({ runMode: 'k8s' })], undefined), undefined);
  });

});

describe('down warns from what is running, not from an edited portler.yml', () => {
  it('suggests a restart when what the stopped service depends on is still running', async () => {
    const projectDir = await project(stack(['cache', 4110], ['db', 4111, 'cache'], ['api', 4112, 'db']), { 'server.js': server });
    const up = portler(projectDir, 'up', '-d');
    assert.equal(up.status, 0, up.stdout + up.stderr);

    const down = portler(projectDir, 'down', 'db');
    assert.equal(down.status, 0, down.stdout + down.stderr);
    assert.match(down.stderr, /depending on what was stopped: api \(on db\)\..*"portler restart db"/);
    assert.equal(portler(projectDir, 'up', '-d', 'db').status, 1, 'the up form is refused while cache runs');

    const restart = portler(projectDir, 'restart', 'db');
    assert.equal(restart.status, 0, restart.stdout + restart.stderr);
    assert.match(portler(projectDir, 'ps').stdout, /^db\s.*running/m);
  });

  it('uses the dependencies each running service recorded when it started', async () => {
    const projectDir = await project(stack(['db', 4300], ['api', 4301, 'db'], ['other', 4302]), { 'server.js': server });
    assert.equal(portler(projectDir, 'up', '-d').status, 0);

    // The file now says the opposite of what is running.
    await fs.writeFile(path.join(projectDir, 'portler.yml'), stack(['db', 4300], ['api', 4301], ['other', 4302, 'db']));
    const down = portler(projectDir, 'down', 'db');
    assert.equal(down.status, 0, down.stdout + down.stderr);
    assert.match(down.stderr, /depending on what was stopped: api \(on db\)\..*"portler up -d db"/);
    assert.doesNotMatch(down.stderr, /other/);

    const back = portler(projectDir, 'up', '-d', 'db');
    assert.equal(back.status, 0, back.stdout + back.stderr);
  });

  // api is deployed and port-forwarded (a stand-in process); db and worker have no port, so
  // no forward. `deleted` is what the fake kubectl reports deleting, `deployed` what it lists.
  async function k8sProject(t: { after: (fn: () => void) => void }, deleted: string[], deployed: string[] = []) {
    const projectDir = await project(
      [
        'services:',
        '  db:',
        '    image: postgres:16-alpine',
        '    k8s: true',
        '  api:',
        '    image: example/api:latest',
        '    port: 8080',
        '    k8s: true',
        '    depends_on: [db]',
        '  worker:',
        '    image: example/worker:latest',
        '    k8s: true',
        '    depends_on: [db]',
        '',
      ].join('\n'),
    );
    const bin = path.join(path.dirname(projectDir), 'bin');
    await fs.mkdir(bin);
    const labels = JSON.stringify({ metadata: { labels: { 'app.kubernetes.io/managed-by': 'portler', 'portler.dev/project': projectHash(projectDir) } } });
    await fs.writeFile(
      path.join(bin, 'kubectl'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  "config current-context") echo docker-desktop ;;',
        '  "config view"*) echo https://127.0.0.1:6443 ;;',
        `  *"get namespace"*) printf '%s\\n' '${labels}' ;;`,
        // Real kubectl prints "No resources found" on stdout when nothing matches.
        deleted.length > 0
          ? `  *" delete "*) printf '%s\\n' ${deleted.map((name) => `'${name}'`).join(' ')} ;;`
          : `  *" delete "*) echo 'No resources found' ;;`,
        ...(deployed.length > 0 ? [`  *" get deployment "*) printf '%s\\n' ${deployed.map((name) => `'${name}'`).join(' ')} ;;`] : []),
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const forward = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    t.after(() => {
      try {
        process.kill(forward.pid!, 'SIGKILL');
      } catch {}
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await writePids(projectDir, {
      version: 1,
      project: projectDir,
      startedAt: new Date().toISOString(),
      services: {
        api: {
          pid: forward.pid!,
          command: 'portler __k8s-forward (kubectl port-forward service/api 55001:8080)',
          cwd: projectDir,
          port: 55001,
          startToken: (await readProcessStartToken(forward.pid!)) ?? undefined,
          startedAt: new Date().toISOString(),
          runMode: 'k8s',
        },
      },
    });
    return { projectDir, env: { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` } };
  }

  it('warns about a dependent deployed without a port-forward, after deleting a service that has none', async (t) => {
    if (process.platform === 'win32') return t.skip('needs a POSIX shell script as kubectl');
    const { projectDir, env } = await k8sProject(t, ['deployment.apps/db'], ['deployment.apps/api', 'deployment.apps/worker']);

    // db and worker have no port, so no PID entry: only the cluster says they run.
    const down = portlerWith(projectDir, env, 'down', 'k8s', 'db');
    assert.equal(down.status, 0, down.stdout + down.stderr);
    assert.match(down.stdout, /deleted Kubernetes resources for: db/);
    assert.doesNotMatch(down.stdout, /no running services found/);
    assert.match(down.stderr, /depending on what was stopped: api \(on db\), worker \(on db\)\./);
    assert.doesNotMatch(down.stderr, /portler up|portler restart/);
  });

  it('takes nothing away when down k8s finds nothing deployed for the service', async (t) => {
    if (process.platform === 'win32') return t.skip('needs a POSIX shell script as kubectl');
    const { projectDir, env } = await k8sProject(t, []);

    // kubectl delete --ignore-not-found succeeds either way; only its output says nothing was there.
    const down = portlerWith(projectDir, env, 'down', 'k8s', 'db');
    assert.equal(down.status, 0, down.stdout + down.stderr);
    assert.match(down.stdout, /no Kubernetes resources found for: db/);
    assert.match(down.stdout, /no running services found/);
    assert.doesNotMatch(down.stderr, /depending on what was stopped/);
  });
});

describe('a command that times out on a lock a live command holds', () => {
  it('says the holder still runs and how to stop it, not to remove the lock by hand', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-messages-lock-')));
    const lockDir = path.join(dir, 'lifecycle.lock');
    const options = { staleMs: 30_000, waitMs: 200, description: 'project lifecycle (up/down/restart)', purpose: 'portler up is starting services' };
    try {
      await withDirLock(lockDir, options, async () => {
        await assert.rejects(withDirLock(lockDir, options, async () => {}), (error: Error) => {
          assert.match(error.message, new RegExp(`held by pid ${process.pid} on this host \\(since [^,]+, portler up is starting services\\), which is still running`));
          assert.match(error.message, new RegExp(`stop it \\(Ctrl-C where it runs, or "kill ${process.pid}"\\)`));
          assert.doesNotMatch(error.message, /by hand/);
          return true;
        });
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
