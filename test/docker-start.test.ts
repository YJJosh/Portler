import './own-global-dir.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { checkLaunch, launchConfig, startPhase } from '../src/cli/commands/up.ts';
import { validateK8sMode } from '../src/cli/commands/up-k8s.ts';
import { validateImages } from '../src/cli/services.ts';
import { configForRunMode } from '../src/config/index.ts';
import { loadConfig } from '../src/config/loader.ts';

let dir: string;
let savedPath: string | undefined;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-docker-start-')));
  savedPath = process.env.PATH;
});

afterEach(async () => {
  process.env.PATH = savedPath;
  await fs.rm(dir, { recursive: true, force: true });
});

// A `docker` that owns the project network and runs the container as `run` says. `inspect` reports the container
// `new` running once `run` has made it, or `old`, of an earlier run, until the `docker run` script removes it.
async function fakeDocker(run: string, { stale = false } = {}): Promise<void> {
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin, { recursive: true });
  // Portler's own inspects ask for JSON; the `docker run` script's for "<id> <owner>".
  const running = (id: string) =>
    `case "$*" in *'{"id"'*) printf '{"id":"${id}","labels":{"portler.project":"%s","portler.service":"db"},"running":true}\\n' '${dir}' ;; *) echo '${id} ${dir}' ;; esac`;
  await fs.writeFile(
    path.join(bin, 'docker'),
    [
      '#!/bin/sh',
      'case "$1" in',
      `  network) case "$*" in *'{"id"'*) printf '{"id":"n","labels":{"portler.project":"%s"}}\\n' '${dir}' ;; *) echo '${dir}' ;; esac ;;`,
      `  run) ${run} ;;`,
      '  build) sleep 1.5 ;;',
      `  inspect) if [ -e '${dir}/new' ]; then ${running('new')}; elif [ -e '${dir}/stale' ]; then ${running('old')}; else echo 'Error: No such object' >&2; exit 1; fi ;;`,
      `  stop|rm) rm -f '${dir}/new' '${dir}/stale' ;;`,
      '  ps) ;;',
      // The `docker run` script finds its volume labelled as this project's; Portler's own checks find none yet.
      `  volume) case "$*" in *'index .Labels'*) echo '${dir}' ;; *) echo 'Error: No such volume' >&2; exit 1 ;; esac ;;`,
      "  *) echo 'Error: No such object' >&2; exit 1 ;;",
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  if (stale) await fs.writeFile(path.join(dir, 'stale'), '');
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
}

async function project(extra = ''): Promise<Awaited<ReturnType<typeof loadConfig>>> {
  await fs.writeFile(path.join(dir, 'portler.yml'), `services:\n  db:\n    image: example/db\n${extra}`);
  return loadConfig(dir);
}

describe('a Docker service counts as started once its container runs', () => {
  it('fails with the exit code and the last log lines when the container exits at once, even with a check that passes', async () => {
    await fakeDocker("echo 'FATAL: data directory has wrong ownership' >&2; exit 3");
    const config = await project('    healthcheck: {command: "true"}\n');
    await assert.rejects(
      startPhase(config, 'docker', ['db'], { detach: true }),
      /^Error: service "db" exited during startup \(exit code 3\)\. The last lines of its log:\n {2}FATAL: data directory has wrong ownership\nThe full output is in .*db\.log/,
    );
  });

  it('waits for the container a slow image pull delays, then reports it started', async () => {
    await fakeDocker(`sleep 1; touch '${dir}/new'; exec sleep 30`);
    const config = await project();
    const startedAt = Date.now();
    const stack = await startPhase(config, 'docker', ['db'], { detach: true });
    try {
      assert.ok(Date.now() - startedAt >= 1_000, 'startup waited for the container');
      await fs.access(path.join(dir, 'new'));
    } finally {
      await stack.teardown({ keepAdopted: false });
    }
  });

  it('does not count an image pull against the healthcheck timeout, which starts once the container runs', async () => {
    await fakeDocker(`sleep 1.5; touch '${dir}/new'; exec sleep 30`);
    const config = await project('    healthcheck: {command: "true", timeout_ms: 500}\n');
    const stack = await startPhase(config, 'docker', ['db'], { detach: true });
    try {
      await fs.access(path.join(dir, 'new'));
    } finally {
      await stack.teardown({ keepAdopted: false });
    }
  });

  it('does not count a slow image build against the healthcheck timeout', async () => {
    await fakeDocker(`touch '${dir}/new'; exec sleep 30`);
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM scratch\n');
    await fs.writeFile(path.join(dir, 'portler.yml'), 'services:\n  db:\n    build: .\n    healthcheck: {command: "true", timeout_ms: 500}\n');
    const startedAt = Date.now();
    const stack = await startPhase(await loadConfig(dir), 'docker', ['db'], { detach: true });
    try {
      assert.ok(Date.now() - startedAt >= 1_500, 'startup waited for the build');
      await fs.access(path.join(dir, 'new'));
    } finally {
      await stack.teardown({ keepAdopted: false });
    }
  });

  it('does not take a container of an earlier run, still running under the name, for the new one', async () => {
    await fakeDocker("sleep 1; echo 'boom' >&2; exit 4", { stale: true });
    const config = await project();
    await assert.rejects(startPhase(config, 'docker', ['db'], { detach: true }), /service "db" exited during startup \(exit code 4\)/);
  });
});

describe('a service in a container with no image', () => {
  const noImage = /^service "web" runs in a container \(it has volumes: or type: docker\) but names no image\. Add image: or build: to services\.web, or a runtime: so Portler builds the image\. Or pass --image web=<image>\.$/;
  const blockWithoutImage = /^service "web": its docker: block names no image\. Give it image: or build: \(or write "docker: <image>"\), or give services\.web a runtime: so Portler builds the image\.( Or pass --image web=<image>\.)?$/;

  async function web(keys: string): Promise<Awaited<ReturnType<typeof loadConfig>>> {
    await fs.writeFile(path.join(dir, 'portler.yml'), `services:\n  web:\n    command: node server.js\n    port: 3000\n${keys.split('\n').map((line) => `    ${line}`).join('\n')}\n`);
    return loadConfig(dir);
  }

  it('is refused before any docker call but the engine probe, so no volume is made', async () => {
    const bin = path.join(dir, 'bin');
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, 'docker'), `#!/bin/sh\necho "$1" >> '${dir}/docker-calls'\n[ "$1" = version ] && echo 29.0.0\n`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
    for (const [mode, keys, message] of [
      ['local', 'volumes: ["@data:/data"]', noImage],
      ['local', 'volumes: "@data:/data"', noImage],
      ['local', 'type: docker', noImage],
      ['docker', 'docker: { volumes: ["@data:/data"] }', blockWithoutImage],
      ['docker', 'docker: true', blockWithoutImage],
    ] as const) {
      await assert.rejects(startPhase(await web(keys), mode, ['web'], { detach: true }), (error: Error) => message.test(error.message), `${mode}: ${keys}`);
    }
    const calls = await fs.readFile(path.join(dir, 'docker-calls'), 'utf8').catch(() => '');
    assert.deepEqual([...new Set(calls.split('\n').filter(Boolean))], ['version']);
  });

  it('is refused in up k8s and k8s render too, and a run with an image, a build, a runtime or a pinned image passes', async () => {
    const k8s = configForRunMode(await web('docker: { volumes: ["@data:/data"] }'), 'k8s');
    assert.throws(() => validateImages(k8s, ['web'], { fromBlock: true, imageFlag: false }), (error: Error) => blockWithoutImage.test(error.message));
    validateK8sMode(configForRunMode(await web('volumes: ["@data:/data"]'), 'k8s'), ['web']);

    for (const [mode, keys] of [
      ['local', 'image: example/web\nvolumes: ["@data:/data"]'],
      ['local', 'build: .\nvolumes: ["@data:/data"]'],
      ['local', 'runtime: node@24\nvolumes: ["@data:/data"]'],
      ['docker', 'image: example/web\ndocker: { volumes: ["@data:/data"] }'],
      ['docker', 'build: .\ndocker: true'],
      ['docker', 'docker: example/web'],
    ] as const) {
      const { config } = launchConfig(await web(keys), mode, {});
      checkLaunch(config, mode, ['web']);
    }
    const pinned = launchConfig(await web('volumes: ["@data:/data"]'), 'local', { images: { web: 'example/web:1' } });
    checkLaunch(pinned.config, 'local', ['web']);
  });
});
