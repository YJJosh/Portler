import './own-global-dir.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { parseYaml } from '../src/parse/yaml.ts';
import type { UnknownMap } from '../src/types/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let dir: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-container-command-')));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function portler(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args], {
    cwd: dir,
    env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const commands = [
  ['node w.js', 'exec node w.js'],
  ['  ./app --name "my app"  ', 'exec ./app --name "my app"'],
  ['exec node w.js', 'exec node w.js'],
  ['npm ci && node w.js', 'npm ci && node w.js'],
  ['node w.js | tee out.log', 'node w.js | tee out.log'],
  ['cd api; node w.js', 'cd api; node w.js'],
  ['cd api', 'cd api'],
  ['NODE_ENV=production node w.js', 'NODE_ENV=production node w.js'],
  ['node a.js\nnode b.js', 'node a.js\nnode b.js'],
  ['>/tmp/w.log exec node w.js', '>/tmp/w.log exec node w.js'],
  ['2>/tmp/err.log NODE_ENV=production node w.js', '2>/tmp/err.log NODE_ENV=production node w.js'],
  ['node w.js >/tmp/w.log', 'exec node w.js >/tmp/w.log'],
  ['node w.js 2>&1', 'exec node w.js 2>&1'],
  ['node w.js --url "a&b" --sep \'x;y\'', 'exec node w.js --url "a&b" --sep \'x;y\''],
  ['node w.js --args $(cat args; echo)', 'exec node w.js --args $$(cat args; echo)'], // Compose and Kubernetes both write $ as $$
  ['"exec" /bin/true', '"exec" /bin/true'],
  ['$(printf exit) 0', '$$(printf exit) 0'],
  ['declare -x A=1', 'declare -x A=1'],
  ['exec>/tmp/w.log', 'exec>/tmp/w.log'],
  ['node w.js & node v.js', 'node w.js & node v.js'],
] as const;

describe('a container command', () => {
  for (const [command, runs] of commands) {
    it(`runs ${JSON.stringify(command)} as ${JSON.stringify(runs)} in every render`, async () => {
      await fs.writeFile(path.join(dir, 'portler.yml'), `name: cc\nruntime: node@24\nservices:\n  w:\n    command: ${JSON.stringify(command)}\n    healthcheck: none\n`);
      const compose = portler('compose', 'render', '--prod', '--image', 'w=example/w:1');
      assert.equal(compose.status, 0, compose.stderr);
      const service = (parseYaml(compose.stdout, 'compose.yaml').services as Record<string, UnknownMap>).w!;
      assert.deepEqual(service.command, ['sh', '-lc', runs]);
      const k8s = portler('k8s', 'render', '--prod', '--image', 'w=example/w:1');
      assert.equal(k8s.status, 0, k8s.stderr);
      const deployment = k8s.stdout.split(/^---$/m).map((doc) => parseYaml(doc, 'k8s.yaml')).find((doc) => doc?.kind === 'Deployment')!;
      const container = ((((deployment.spec as UnknownMap).template as UnknownMap).spec as UnknownMap).containers as UnknownMap[])[0]!;
      assert.deepEqual(container.args, ['sh', '-lc', runs]);
    });
  }
});

describe('a command healthcheck of an image built from runtime:', () => {
  it('runs in a login shell, which puts the tools on PATH, in both renders', async () => {
    await fs.writeFile(path.join(dir, 'portler.yml'), 'name: hc\nruntime: go@1.27\nservices:\n  api:\n    command: ./app\n    port: 8080\n    healthcheck:\n      command: go version\n');
    const compose = portler('compose', 'render', '--prod', '--image', 'api=example/api:1');
    assert.equal(compose.status, 0, compose.stderr);
    const service = (parseYaml(compose.stdout, 'compose.yaml').services as Record<string, UnknownMap>).api!;
    assert.deepEqual((service.healthcheck as UnknownMap).test, ['CMD', 'sh', '-lc', 'go version']);
    const k8s = portler('k8s', 'render', '--prod', '--image', 'api=example/api:1');
    assert.equal(k8s.status, 0, k8s.stderr);
    const deployment = k8s.stdout.split(/^---$/m).map((doc) => parseYaml(doc, 'k8s.yaml')).find((doc) => doc?.kind === 'Deployment')!;
    const container = ((((deployment.spec as UnknownMap).template as UnknownMap).spec as UnknownMap).containers as UnknownMap[])[0]!;
    assert.deepEqual(((container.readinessProbe as UnknownMap).exec as UnknownMap).command, ['sh', '-lc', 'go version']);
  });

  it('stays a plain shell for an image Portler does not build', async () => {
    await fs.writeFile(path.join(dir, 'portler.yml'), 'name: hc\nservices:\n  api:\n    image: example/api:1\n    command: ./app\n    port: 8080\n    healthcheck:\n      command: curl -f localhost:8080\n');
    const compose = portler('compose', 'render');
    assert.equal(compose.status, 0, compose.stderr);
    const service = (parseYaml(compose.stdout, 'compose.yaml').services as Record<string, UnknownMap>).api!;
    assert.deepEqual((service.healthcheck as UnknownMap).test, ['CMD-SHELL', 'curl -f localhost:8080']);
  });
});
