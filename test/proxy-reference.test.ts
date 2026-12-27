/** `proxy.url` where no Portler proxy runs: the renders and `start`. */
import './own-global-dir.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const example = fileURLToPath(new URL('../docs/reference/configuration.md', import.meta.url));
let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-proxy-ref-'));
});

afterEach(() => fs.rm(dir, { recursive: true, force: true }));

function portler(...args: string[]) {
  const { PUBLIC_ORIGIN: _, ...env } = process.env;
  return spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args], { cwd: dir, env, encoding: 'utf8' });
}

const write = (service: string, origin: string, prod = '') =>
  fs.writeFile(
    path.join(dir, 'portler.yml'),
    `proxy: { routes: { /: web } }\nservices:\n  web:\n    ${service}\n    port: 3000\n    env: { PUBLIC_ORIGIN: ${origin} }\n${prod}`,
  );

const RENDERS = [['compose', 'render', '--prod'], ['k8s', 'render', '--prod']];

describe('a reference to the proxy where none runs', () => {
  it('fails with the env key and where to give the address', async () => {
    const advice = /services\.web\.env\.PUBLIC_ORIGIN: cannot resolve "proxy\.url": only "portler up" starts the proxy.*prod\.env.*--prod.*required: prod/;
    for (const origin of ['proxy.url', '{ default: "${proxy.url}/x" }']) {
      await write('image: nginx:1', origin);
      for (const args of [['compose', 'render'], ...RENDERS]) {
        const result = portler(...args);
        assert.equal(result.status, 1, args.join(' '));
        assert.match(result.stderr, advice);
      }
    }
    await write('command: "true"', 'proxy.url');
    assert.match(portler('start', 'web').stderr, advice);
  });

  it('takes the address from prod.env, or leaves it to the deployment with required: prod', async () => {
    await write('image: nginx:1', 'proxy.url', '    prod: { env: { PUBLIC_ORIGIN: https://app.example.com } }\n');
    for (const args of RENDERS) assert.match(portler(...args).stdout, /https:\/\/app\.example\.com/);
    assert.match(portler('env', 'web').stdout, /PUBLIC_ORIGIN=http:\/\/localhost:\d+/, 'development still gets the proxy');

    await write('image: nginx:1', '{ value: proxy.url, required: prod }');
    assert.match(portler(...RENDERS[0]!).stdout, /PUBLIC_ORIGIN: '\$\{PUBLIC_ORIGIN:\?required\}'/);
    assert.match(portler(...RENDERS[1]!, '--secret', 'app').stdout, /secretKeyRef/);
  });

  it('renders the complete example of the docs once its images are named', async () => {
    const yaml = /## Complete example\s+```yaml\n([\s\S]*?)```/.exec(await fs.readFile(example, 'utf8'))![1]!;
    await fs.writeFile(path.join(dir, 'portler.yml'), yaml);
    const images = ['--image', 'backend=example/backend:1', '--image', 'frontend=example/frontend:1'];
    for (const args of [RENDERS[0]!, [...RENDERS[1]!, '--secret', 'app', '--pvc-size', 'postgres-data=1Gi']]) {
      const result = portler(...args, ...images);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /https:\/\/app\.example\.com/);
    }
  });
});
