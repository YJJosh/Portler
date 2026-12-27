/**
 * `portler env <service>` for a running service prints the env of the launch pids.json
 * records. Drives the real CLI with a hand-written pids.json; nothing is started.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { K8S_FORWARD_COMMAND } from '../src/k8s/kubectl.ts';
import { writePids } from '../src/process/pids.ts';
import type { PidServiceInfo } from '../src/types/index.ts';
import './own-global-dir.ts';

const CONFIG = `services:
  postgres:
    image: postgres:16-alpine
    port: 5432
  backend:
    command: node server.js
    port: 4000
    port_env: PORT
    depends_on: [postgres]
    env:
      DATABASE_URL: "postgres://app:app@localhost:\${postgres.port}/app"
      MODE: local
    docker:
      image: example/backend
      env:
        DATABASE_URL: "postgres://app:app@postgres:5432/app"
        MODE: docker
    prod:
      env: {MODE: prod, API_TOKEN: secret-value}
`;

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let projectDir: string;
let env: Record<string, string>;

beforeEach(async () => {
  projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-env-cmd-')));
  await fs.writeFile(path.join(projectDir, 'portler.yml'), CONFIG, 'utf8');
  env = { ...(process.env as Record<string, string>), PORTLER_GLOBAL_DIR: path.join(projectDir, 'global') };
  delete env.DATABASE_URL;
  delete env.MODE;
  delete env.PORT;
  delete env.API_TOKEN;
});

afterEach(async () => {
  await fs.rm(projectDir, { recursive: true, force: true });
});

function portler(...args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], { cwd: projectDir, env, encoding: 'utf8' });
}
const run = (...args: string[]) => portler('env', ...args);

function deadPid(): number {
  return Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
}

async function record(backend: Partial<PidServiceInfo>): Promise<void> {
  const startedAt = new Date().toISOString();
  await writePids(projectDir, {
    version: 1,
    project: projectDir,
    startedAt,
    services: { backend: { pid: process.pid, command: 'x', cwd: projectDir, startedAt, ...backend } },
  });
}

function value(stdout: string, key: string): string | undefined {
  const match = new RegExp(`^${key}="?([^"\\n]*)"?$`, 'm').exec(stdout);
  return match?.[1];
}

describe('env without --reveal', () => {
  it('hides a password in a URL that comes from the shell or a use_env file', async () => {
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'use_env: .env\nenv:\n  DATABASE_URL: { required: true }\n  SENTRY_DSN: { required: true }\nservices:\n  web: { command: x }\n', 'utf8');
    await fs.writeFile(path.join(projectDir, '.env'), 'DATABASE_URL=postgres://app:dotenv-pw@db:5432/app\nSENTRY_DSN=https://dsn-key@o1.sentry.invalid/2\n', 'utf8');
    const result = run('web');
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes('dotenv-pw'), result.stdout);
    assert.ok(!result.stdout.includes('dsn-key'), result.stdout);
    assert.match(run('web', '--reveal').stdout, /dotenv-pw/);
  });

  it('also when another service reads that URL through an export', async () => {
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'use_env: .env\nservices:\n  db:\n    command: x\n    env:\n      RAW_URL: { required: true }\n    exports:\n      conn: ${env.RAW_URL}\n  web:\n    command: x\n    env:\n      FROM_EXPORT: ${db.conn}\n', 'utf8');
    await fs.writeFile(path.join(projectDir, '.env'), 'RAW_URL=postgres://app:exported-pw@db:5432/app\n', 'utf8');
    const result = run('web');
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes('exported-pw'), result.stdout);
  });
});

describe('run in a typed mode', () => {
  it('refuses a mode the service cannot be started in, as env does', async () => {
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  local-only: {command: node server.js, port: 4000}\ntasks:\n  check: {run: echo ran, service: local-only}\n  plain: {run: echo ran}\n');
    for (const mode of ['docker', 'k8s']) {
      const shown = portler('env', mode, 'local-only');
      assert.notEqual(shown.status, 0);
      for (const args of [['local-only', '--', 'echo', 'ran'], ['check']]) {
        const result = portler('run', mode, ...args);
        assert.notEqual(result.status, 0, `run ${mode} ${args.join(' ')} printed ${result.stdout}`);
        assert.equal(result.stderr, shown.stderr);
      }
      assert.equal(portler('run', mode, 'plain').stdout.trim(), 'ran');
    }
  });
});

describe('env for a running service', () => {
  it('prints the Docker-mode environment, with its --image pin, for a service started with "up docker"', async () => {
    await record({ runMode: 'docker', dockerContainer: 'c-backend', image: 'example/backend@sha256:pinned' });
    const result = run('backend');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(value(result.stdout, 'DATABASE_URL'), 'postgres://app:app@postgres:5432/app');
    assert.equal(value(result.stdout, 'MODE'), 'docker');
    assert.equal(value(result.stdout, 'PORT'), '4000', 'port_env is the container port inside the container');
    assert.equal(value(result.stdout, 'PORTLER_BACKEND_IMAGE'), 'example/backend@sha256:pinned');
    assert.match(result.stderr, /backend was started with "portler up docker"; this shows the environment it got/);
  });

  it('rebuilds missing state with the --image pin a running Kubernetes service was started from, and refuses --prod for it', async () => {
    // up k8s records a ported service through its port-forward entry, which carries the pin.
    await record({ runMode: 'k8s', command: `${K8S_FORWARD_COMMAND} (kubectl port-forward service/backend 4000:4000)`, image: 'example/backend@sha256:k8s-pin' });
    const result = run('backend');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(value(result.stdout, 'PORTLER_BACKEND_IMAGE'), 'example/backend@sha256:k8s-pin');
    assert.match(result.stderr, /backend was started with "portler up k8s"; this shows the environment it got/);
    const prod = run('backend', '--prod');
    assert.equal(prod.status, 1);
    assert.match(prod.stderr, /--prod does not apply to k8s mode, and backend was started with "portler up k8s"/);
  });

  it('replays a running container\'s pin over a cached image a later partial up reverted', async () => {
    await record({ runMode: 'docker', dockerContainer: 'c-backend', image: 'example/backend@sha256:pinned' });
    assert.equal(run('backend').status, 0);
    // A later `up` of another service rewrites state.json with only its own pins.
    const stateFile = path.join(projectDir, '.portler', 'state.json');
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    state.services.backend.image = 'example/backend';
    await fs.writeFile(stateFile, JSON.stringify(state), 'utf8');
    const result = run('backend');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(value(result.stdout, 'PORTLER_BACKEND_IMAGE'), 'example/backend@sha256:pinned');
  });

  it('keeps the --image pin of a stopped launch it shows as the last one', async () => {
    // A fake docker reports the containers gone. backend's entry is the launch env shows;
    // postgres's is not, so its image comes from portler.yml.
    const bin = path.join(projectDir, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'docker'), '#!/bin/sh\necho "Error: No such object: $3" >&2\nexit 1\n', { mode: 0o755 });
    env = { ...env, PATH: `${bin}${path.delimiter}${env.PATH ?? ''}` };
    const dead = deadPid();
    const startedAt = new Date().toISOString();
    const entry = { pid: dead, command: 'x', cwd: projectDir, startedAt, runMode: 'docker' as const };
    await writePids(projectDir, {
      version: 1,
      project: projectDir,
      startedAt,
      services: {
        backend: { ...entry, dockerContainer: 'c-backend', image: 'example/backend@sha256:stopped-pin' },
        postgres: { ...entry, dockerContainer: 'c-postgres', image: 'postgres@sha256:other-pin' },
      },
    });
    const result = run('backend');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(value(result.stdout, 'PORTLER_BACKEND_IMAGE'), 'example/backend@sha256:stopped-pin');
    assert.equal(value(result.stdout, 'PORTLER_POSTGRES_IMAGE'), 'postgres:16-alpine');
    assert.match(result.stderr, /backend was started with "portler up docker"; this shows the environment it got/);
  });

  it('prints the production view for a service started with --prod, and lets --reveal show it', async () => {
    await record({ runMode: 'docker', dockerContainer: 'c-backend', prod: true });
    const result = run('backend');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(value(result.stdout, 'MODE'), 'prod');
    assert.equal(value(result.stdout, 'DATABASE_URL'), 'postgres://app:***@postgres:5432/app');
    assert.equal(value(result.stdout, 'API_TOKEN'), '***');
    assert.match(result.stderr, /started with "portler up docker --prod"; this shows the environment it got/);
    assert.equal(value(run('backend', '--reveal').stdout, 'API_TOKEN'), 'secret-value');
  });

  it('lets a typed mode token or --prod override the record, and says so', async () => {
    await record({ runMode: 'docker', dockerContainer: 'c-backend' });
    const prod = run('backend', '--prod');
    assert.equal(prod.status, 0, prod.stderr);
    assert.equal(value(prod.stdout, 'MODE'), 'prod');
    assert.equal(value(prod.stdout, 'DATABASE_URL'), 'postgres://app:***@postgres:5432/app', 'still the recorded Docker mode');
    assert.match(prod.stderr, /started with "portler up docker"; this shows what "portler up docker --prod" would give it instead/);

    await record({ runMode: 'local' });
    const docker = run('docker', 'backend');
    assert.equal(docker.status, 0, docker.stderr);
    assert.equal(value(docker.stdout, 'MODE'), 'docker');
    assert.match(docker.stderr, /started with "portler up"; this shows what "portler up docker" would give it instead/);
  });

  it('keeps the local development view, without a notice, for a local or stopped service', async () => {
    const stopped = run('backend');
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(value(stopped.stdout, 'MODE'), 'local');
    assert.match(value(stopped.stdout, 'DATABASE_URL') ?? '', /^postgres:\/\/app:app@localhost:\d+\/app$/);
    assert.notEqual(value(stopped.stdout, 'PORT'), '4000');
    assert.equal(stopped.stderr, '');

    await record({ runMode: 'local' });
    const local = run('backend');
    assert.equal(local.status, 0, local.stderr);
    assert.equal(value(local.stdout, 'MODE'), 'local');
    assert.equal(local.stderr, '');
    assert.equal(run('backend', '--reveal').status, 0, 'the development view takes --reveal too');
  });

  it('caches each view\'s own container name and image, so the plain view never shows the Docker one', async () => {
    // Both views name api's container alike, so the cached state passes the container-name check.
    await fs.writeFile(path.join(projectDir, 'portler.yml'), `${CONFIG}  api:
    image: example/api-base
    port: 5000
    docker:
      image: example/api-docker
`, 'utf8');
    const docker = run('docker', 'backend');
    assert.equal(docker.status, 0, docker.stderr);
    assert.ok(value(docker.stdout, 'PORTLER_BACKEND_CONTAINER'), 'the Docker view names the container');
    assert.equal(value(docker.stdout, 'PORTLER_BACKEND_IMAGE'), 'example/backend');
    assert.equal(value(docker.stdout, 'PORTLER_API_IMAGE'), 'example/api-docker');
    const local = run('backend');
    assert.equal(local.status, 0, local.stderr);
    assert.equal(value(local.stdout, 'PORTLER_BACKEND_CONTAINER'), undefined);
    assert.equal(value(local.stdout, 'PORTLER_BACKEND_IMAGE'), undefined);
    assert.ok(value(local.stdout, 'PORTLER_POSTGRES_CONTAINER'), 'a service that is a container in the plain view keeps its name');
    assert.equal(value(local.stdout, 'PORTLER_API_IMAGE'), 'example/api-base');
    assert.equal(value(local.stdout, 'PORTLER_API_CONTAINER'), value(docker.stdout, 'PORTLER_API_CONTAINER'));
  });

  describe('setup and k8s render after another view cached the image', () => {
    // api keeps one container name in every view, so state.json passes the cache check
    // with whichever image the last allocation stored.
    const IMAGES = `services:
  api:
    image: example/api-base
    port: 5000
    docker:
      image: example/api-docker
  app:
    command: node app.js
    env: {API_IMAGE: "\${api.image}"}
    docker: {image: example/app}
    setup:
      - echo "$PORTLER_API_IMAGE $API_IMAGE" > seen
`;
    beforeEach(async () => {
      await fs.writeFile(path.join(projectDir, 'portler.yml'), IMAGES, 'utf8');
    });

    it('setup local resolves the local image after env docker cached the other one', async () => {
      const cached = portler('env', 'docker', 'api');
      assert.equal(value(cached.stdout, 'PORTLER_API_IMAGE'), 'example/api-docker', cached.stderr);
      const setup = portler('setup', 'app');
      assert.equal(setup.status, 0, setup.stderr);
      assert.equal(await fs.readFile(path.join(projectDir, 'seen'), 'utf8'), 'example/api-base example/api-base\n');
    });

    it('k8s render resolves the k8s image after env cached the plain one', async () => {
      const cached = portler('env', 'api');
      assert.equal(value(cached.stdout, 'PORTLER_API_IMAGE'), 'example/api-base');
      const render = portler('k8s', 'render', 'app');
      assert.equal(render.status, 0, render.stderr);
      assert.match(render.stdout, /name: API_IMAGE\n\s+value: example\/api-docker\n/);
      assert.match(render.stdout, /name: PORTLER_API_IMAGE\n\s+value: example\/api-docker\n/);
      assert.doesNotMatch(render.stdout, /api-base/);
    });
  });

  it('refuses a typed mode for a service, a dependency, or with no service named, every one up would refuse', async () => {
    const refused = (args: string[], error: RegExp) => {
      const result = run(...args);
      assert.equal(result.status, 1, args.join(' '));
      assert.match(result.stderr, error, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
    };
    await fs.writeFile(path.join(projectDir, 'portler.yml'), `${CONFIG}  api:
    command: node api.js
    port: 5000
`, 'utf8');
    refused(['k8s', 'api'], /service "api" has no container config for Kubernetes/);
    assert.equal(value(run('k8s', 'backend').stdout, 'MODE'), 'docker');
    refused(['docker'], /service "api" has no Docker config/);
    refused(['k8s'], /service "api" has no container config for Kubernetes/);
    assert.equal(run().status, 0);

    // backend has container config, but it now depends on cache, which has none.
    await fs.writeFile(path.join(projectDir, 'portler.yml'), CONFIG.replace('depends_on: [postgres]', 'depends_on: [postgres, cache]') + `  cache:
    command: redis-server
    port: 6379
`, 'utf8');
    refused(['docker', 'backend'], /service "cache" has no Docker config/);
    refused(['k8s', 'backend'], /service "cache" has no container config for Kubernetes/);
    assert.equal(run('backend').status, 0);
  });

});

describe('env for a Kubernetes service without a port', () => {
  // `up k8s` records a service only through its port-forward, so one without a port has
  // no pids.json entry: env asks the cluster, but only when this checkout rendered manifests.
  const K8S_CONFIG = `services:
  worker:
    command: node worker.js
    env: {MODE: local}
    docker:
      image: example/worker
      env: {MODE: docker}
`;
  let calls: string;

  async function fakeKubectl(script: string[]): Promise<void> {
    const bin = path.join(projectDir, 'bin');
    calls = path.join(projectDir, 'kubectl-calls');
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(
      path.join(bin, 'kubectl'),
      ['#!/bin/sh', `echo "$*" >> '${calls}'`, 'case "$*" in', ...script, 'esac', 'exit 0', ''].join('\n'),
      { mode: 0o755 },
    );
    env.PATH = `${bin}${path.delimiter}${env.PATH ?? ''}`;
  }

  /** What `up k8s` leaves in .portler/k8s/: the namespace file plus one file per service it rendered. */
  async function renderedManifest(services: string[] = ['worker']): Promise<void> {
    const dir = path.join(projectDir, '.portler', 'k8s');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, '00-namespace.yml'), 'kind: Namespace\n', 'utf8');
    for (const name of services) await fs.writeFile(path.join(dir, `${name}.yml`), 'kind: Deployment\n', 'utf8');
  }

  async function workerRecord(info: Partial<PidServiceInfo> & { pid: number }): Promise<void> {
    const startedAt = new Date().toISOString();
    await writePids(projectDir, { version: 1, project: projectDir, startedAt, services: { worker: { command: 'x', cwd: projectDir, startedAt, ...info } } });
  }

  const cluster = ['  "config current-context") echo docker-desktop ;;', '  "config view"*) echo https://127.0.0.1:6443 ;;'];

  beforeEach(async () => {
    await fs.writeFile(path.join(projectDir, 'portler.yml'), K8S_CONFIG, 'utf8');
  });

  it('shows the k8s environment when the cluster runs its Deployment, also after a stopped local launch and a later render of another service', async () => {
    await workerRecord({ pid: deadPid(), runMode: 'local' });
    // Every render replaces .portler/k8s/, so `up k8s other` drops worker.yml while worker runs on.
    await renderedManifest(['other']);
    await fakeKubectl([...cluster, `  *" get deployment "*) echo deployment.apps/worker ;;`]);
    const result = run('worker');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(value(result.stdout, 'MODE'), 'docker');
    assert.match(result.stderr, /worker was started with "portler up k8s"; this shows the environment it got/);
  });

  it('keeps the development view, or a stopped entry\'s launch, when the cluster has no Deployment for it', async () => {
    await renderedManifest();
    await fakeKubectl([...cluster, `  *" get deployment "*) echo 'No resources found' ;;`]);
    const result = run('worker');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(value(result.stdout, 'MODE'), 'local');
    assert.equal(result.stderr, '');

    await workerRecord({ pid: deadPid(), runMode: 'local', prod: true });
    const stopped = run('worker');
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.match(stopped.stderr, /worker was started with "portler up --prod"/);
  });

  it('never asks kubectl when this checkout rendered no Kubernetes manifests, or the service\'s entry still runs', async () => {
    await fakeKubectl([...cluster, `  *" get deployment "*) echo deployment.apps/worker ;;`]);
    const result = run('worker');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(value(result.stdout, 'MODE'), 'local');

    await workerRecord({ pid: process.pid, runMode: 'local' });
    await renderedManifest();
    const running = run('worker');
    assert.equal(running.status, 0, running.stderr);
    assert.equal(value(running.stdout, 'MODE'), 'local');
    await assert.rejects(fs.access(calls));
  });

  it('says so when the cluster cannot be asked, and shows the development view', async () => {
    await renderedManifest();
    await fakeKubectl(['  "config current-context") echo "no context" >&2; exit 1 ;;']);
    const result = run('worker');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(value(result.stdout, 'MODE'), 'local');
    assert.match(result.stderr, /could not ask the cluster whether worker runs there/);
  });
});

describe('env development view and env entries', () => {
  it('hides what the config marks secret, shows what the shell gives a default, and warns about a missing required value', async () => {
    await fs.writeFile(
      path.join(projectDir, 'portler.yml'),
      `services:
  api:
    command: node server.js
    env:
      SESSION: { value: dev-session, secret: true }
      LEVEL: { default: info }
      STRIPE_KEY: { required: true, description: From the Stripe dashboard }
`,
      'utf8',
    );
    delete env.LEVEL;
    delete env.STRIPE_KEY;
    const plain = run('api');
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(value(plain.stdout, 'SESSION'), '***');
    assert.equal(value(plain.stdout, 'LEVEL'), 'info');
    assert.equal(value(plain.stdout, 'STRIPE_KEY'), undefined);
    assert.match(plain.stderr, /STRIPE_KEY \(service api\): From the Stripe dashboard/);
    env.LEVEL = 'debug';
    env.STRIPE_KEY = 'sk_test';
    const supplied = run('api', '--reveal');
    assert.equal(supplied.stderr, '');
    assert.equal(value(supplied.stdout, 'SESSION'), 'dev-session');
    assert.equal(value(supplied.stdout, 'LEVEL'), 'debug', 'the shell wins over a default, and the view says so');
    assert.equal(value(supplied.stdout, 'STRIPE_KEY'), 'sk_test');
    assert.equal(value(run('api').stdout, 'STRIPE_KEY'), '***', 'a secret-looking value from the shell is hidden');
  });
});

describe('env after an edit', () => {
  it('shows an edited port, protocol and bind host of a stopped service', async () => {
    assert.equal(run('backend').status, 0);
    await fs.writeFile(path.join(projectDir, 'portler.yml'), CONFIG.replace('port: 4000', 'port: 4443\n    protocol: https\n    host: 0.0.0.0'));
    const { stdout, stderr } = run('backend');
    assert.equal(value(stdout, 'PORTLER_BACKEND_DESIRED_PORT'), '4443', stderr);
    assert.equal(value(stdout, 'PORTLER_BACKEND_HOST'), '0.0.0.0');
    assert.match(value(stdout, 'PORTLER_BACKEND_URL')!, /^https:/);
  });

  it('keeps the address a running service was started with when another one gets a port', async () => {
    const before = run('backend').stdout;
    await record({ port: Number(value(before, 'PORTLER_BACKEND_PORT')) });
    const edited = CONFIG.replace('port: 4000', 'port: 4443\n    protocol: https\n    host: 0.0.0.0\n    transport: tcp+udp');
    const withWorker = `${edited}  worker: {command: x, port: 5000}\n`;
    const state = path.join(projectDir, '.portler', 'state.json');
    const keptIn = (stdout: string) => {
      for (const key of ['PORTLER_BACKEND_URL', 'PORTLER_BACKEND_HOST', 'PORTLER_BACKEND_DESIRED_PORT']) assert.equal(value(stdout, key), value(before, key));
    };
    await fs.writeFile(path.join(projectDir, 'portler.yml'), withWorker);
    const { stdout } = run('worker');
    assert.match(value(stdout, 'PORTLER_WORKER_PORT')!, /^\d+$/);
    keptIn(stdout);
    const saved = await fs.readFile(state, 'utf8');
    keptIn(run('worker').stdout);
    assert.equal(await fs.readFile(state, 'utf8'), saved, 'not written again');

    // A production view without the running service must not forget its address.
    await fs.writeFile(path.join(projectDir, 'portler.yml'), `${withWorker.replace('port: 5000', 'port: 5001')}prod: {services: [worker]}\n`);
    assert.equal(run('worker', '--prod').status, 0);
    keptIn(run('worker').stdout);
  });
});
