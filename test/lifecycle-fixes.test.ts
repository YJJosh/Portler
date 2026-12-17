import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createLinePrinter } from '../src/process/logs.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let projectDir: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-lifecycle-')));
  const kubeconfig = path.join(projectDir, 'kubeconfig');
  await fs.writeFile(kubeconfig, 'apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\nusers: []\n');
  env = { ...process.env, PORTLER_GLOBAL_DIR: path.join(projectDir, 'global'), PORTLER_NO_UPDATE_CHECK: '1', KUBECONFIG: kubeconfig };
});

afterEach(async () => {
  portler('down', '--force');
  await fs.rm(projectDir, { recursive: true, force: true });
});

function portler(...args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args], {
    cwd: projectDir, env, encoding: 'utf8',
  });
}

const config = (text: string) => fs.writeFile(path.join(projectDir, 'portler.yml'), text, 'utf8');

describe('lifecycle fixes', () => {
  it('restart refuses an elixir entry without Erlang before it stops anything', async () => {
    // A PATH with the shell tools and node, and no erl (skipped on a machine whose system folders have one).
    const searchPath = [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);
    if (searchPath.split(path.delimiter).some((dir) => spawnSync('test', ['-x', path.join(dir, 'erl')]).status === 0)) return;
    env.PATH = searchPath;
    // A use_env file without PATH leaves the commands Portler's PATH.
    await fs.writeFile(path.join(projectDir, '.env'), 'GREETING=hi\n');
    await config('use_env: [.env]\nservices:\n  api:\n    command: exec sleep 30\n');
    assert.equal(portler('up', '-d').status, 0);
    await config('use_env: [.env]\nservices:\n  api:\n    command: exec sleep 30\n    runtime: elixir@1.18\n');
    const restart = portler('restart', 'api');
    assert.notEqual(restart.status, 0);
    assert.match(restart.stderr, /elixir@1\.18 runs on Erlang, and this machine has no erl on PATH/);
    assert.doesNotMatch(restart.stdout, /stopped/);
    assert.match(portler('ps').stdout, /api\s+local\s+\d+\s+running/);
  });

  it('restart checks erl on the PATH that env: gives the command, before it stops anything', async () => {
    const searchPath = [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);
    if (searchPath.split(path.delimiter).some((dir) => spawnSync('test', ['-x', path.join(dir, 'erl')]).status === 0)) return;
    const withErl = path.join(projectDir, 'fake-bin');
    await fs.mkdir(withErl, { recursive: true });
    await fs.writeFile(path.join(withErl, 'erl'), '#!/bin/sh\n', { mode: 0o755 });
    // The shell has erl; the command's own PATH from env: does not.
    env.PATH = [withErl, searchPath].join(path.delimiter);
    const api = `services:\n  api:\n    command: exec sleep 30\n    env: {PATH: "${searchPath}"}\n`;
    await config(api);
    assert.equal(portler('up', '-d').status, 0);
    await config(`${api}    runtime: elixir@1.18\n`);
    const restart = portler('restart', 'api');
    assert.notEqual(restart.status, 0);
    assert.match(restart.stderr, /elixir@1\.18 runs on Erlang, and this machine has no erl on PATH/);
    assert.doesNotMatch(restart.stdout, /stopped/);
    assert.match(portler('ps').stdout, /api\s+local\s+\d+\s+running/);
  });

  it('restart checks references before it stops anything', async () => {
    await config('services:\n  api:\n    command: exec sleep 30\n');
    const up = portler('up', '-d');
    assert.equal(up.status, 0, up.stderr);
    assert.equal(up.stdout.match(/services started in background/g)?.length, 1, up.stdout);
    await config('services:\n  api:\n    command: exec sleep 30\n    env: {TARGET: "${missing.url}"}\n');
    const restart = portler('restart', 'api');
    assert.notEqual(restart.status, 0);
    assert.match(restart.stderr, /missing\.url/);
    assert.doesNotMatch(restart.stdout, /stopped/);
    assert.match(portler('ps').stdout, /api\s+local\s+\d+\s+running/);
  });

  it('restart says the services it stopped are down when starting them fails after the stop', async () => {
    await config('services:\n  api:\n    command: exec sleep 30\n    setup: [{run: "true", always: true}]\n');
    assert.equal(portler('up', '-d').status, 0);
    await config('services:\n  api:\n    command: exec sleep 30\n    setup: [{run: "exit 7", always: true}]\n');
    const restart = portler('restart', 'api');
    assert.equal(restart.status, 1);
    assert.match(restart.stdout, /stopped: api/);
    assert.match(restart.stderr, /startup failed after restart stopped api — releasing allocated ports\n/);
    assert.doesNotMatch(restart.stderr, /before any service started/);
    assert.match(restart.stderr, /error: .*Restart had stopped api before this; "portler ps" shows what runs now\.\n/);
    assert.doesNotMatch(portler('ps').stdout, /api\s+local\s+\d+\s+running/);
  });

  it('restart accepts proxy.url with an automatic proxy port, and checks the env of top-level setup before it stops', async () => {
    await config('proxy:\n  port: auto\n  routes: {/: api}\nservices:\n  api:\n    command: exec node -e "require(\'http\').createServer((q,s)=>s.end()).listen(process.env.PORT)"\n    port: 4000\n    port_env: PORT\n    env: {PUBLIC_ORIGIN: proxy.url}\n');
    assert.equal(portler('up', '-d').status, 0);
    const restarted = portler('restart', 'api');
    assert.equal(restarted.status, 0, restarted.stderr);

    await config('setup: [{run: "true", always: true}]\nenv: {ORIGIN: "${missing.url}"}\nproxy:\n  port: auto\n  routes: {/: api}\nservices:\n  api:\n    command: exec node -e "require(\'http\').createServer((q,s)=>s.end()).listen(process.env.PORT)"\n    port: 4000\n    port_env: PORT\n    env: {ORIGIN: local, PUBLIC_ORIGIN: proxy.url}\n');
    const refused = portler('restart', 'api');
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /missing\.url/);
    assert.doesNotMatch(refused.stdout, /stopped/);
  });

  it('a copy made while the project runs starts with its own ports, and never touches the services of the original', async () => {
    await config('services:\n  api: {command: "exec sleep 30", port: 4000, healthcheck: none}\n');
    assert.equal(portler('up', '-d').status, 0);
    const copy = `${projectDir}-copy`;
    await fs.cp(projectDir, copy, { recursive: true });
    try {
      const inCopy = (...args: string[]) =>
        spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args], { cwd: copy, env, encoding: 'utf8' });
      const original = JSON.parse(await fs.readFile(path.join(projectDir, '.portler', 'pids.json'), 'utf8')).services.api.pid as number;

      // While the original runs: the copy ignores what it lists, once noted, and its down signals nothing.
      const ports = inCopy('ports');
      assert.equal(ports.status, 0, ports.stderr);
      assert.match(ports.stdout, /no state yet/);
      assert.equal(ports.stderr.match(/was copied from/g)?.length, 1, ports.stderr);
      assert.match(ports.stderr, new RegExp(`copied from ${projectDir}; the services it lists \\(api \\(pid ${original}\\)\\) belong to that folder`));
      const down = inCopy('down');
      assert.equal(down.status, 0, down.stderr);
      assert.doesNotThrow(() => process.kill(original, 0), 'the original\'s service must not be signalled from the copy');

      // After the original stopped: up, ps and down in the copy work without clean --force.
      assert.equal(portler('down').status, 0);
      const up = inCopy('up', '-d');
      assert.equal(up.status, 0, up.stderr);
      const ps = inCopy('ps');
      assert.match(ps.stdout, /api\s+local\s+\d+\s+running/);
      assert.doesNotMatch(ps.stderr, /copied from/, 'up wrote the copy\'s own pids.json');
      assert.equal(inCopy('down').status, 0);

      // Plain clean resets a copy too.
      assert.equal(portler('up', '-d').status, 0);
      await fs.rm(copy, { recursive: true, force: true });
      await fs.cp(projectDir, copy, { recursive: true });
      const clean = inCopy('clean');
      assert.equal(clean.status, 0, clean.stderr);
      assert.equal(await fs.stat(path.join(copy, '.portler', 'pids.json')).catch(() => null), null);
      assert.match(portler('ps').stdout, /api\s+local\s+\d+\s+running/, 'clean in the copy left the original running');
      assert.equal(portler('down').status, 0);
    } finally {
      await fs.rm(copy, { recursive: true, force: true });
    }
  });

  it('a startup that fails on a missing use_env file reserves no port', async () => {
    await config('use_env: .env\nservices:\n  web: {command: "exec sleep 30", port: 4000, healthcheck: none}\n');
    assert.notEqual(portler('up', '-d').status, 0);
    const registry = JSON.parse(await fs.readFile(path.join(projectDir, 'global', 'ports.json'), 'utf8').catch(() => '{"ports":{}}'));
    assert.deepEqual(Object.values(registry.ports).filter((entry) => (entry as { project: string }).project === projectDir), []);
  });

  it('a startup that fails before anything runs releases the ports it reserved', async () => {
    await config('services:\n  db:\n    image: postgres:18-alpine\n    port: 5432\n    volumes: ["@data:/var/lib/postgresql"]\n');
    // No docker CLI anywhere on PATH (CI runners have one in /usr/bin).
    env.PATH = path.join(projectDir, 'empty-bin');
    await fs.mkdir(env.PATH);
    const up = portler('up', 'docker', '-d');
    assert.notEqual(up.status, 0);
    assert.match(up.stderr, /docker/i);
    const registry = JSON.parse(await fs.readFile(path.join(projectDir, 'global', 'ports.json'), 'utf8').catch(() => '{"ports":{}}'));
    assert.deepEqual(Object.values(registry.ports).filter((entry) => (entry as { project: string }).project === projectDir), []);
  });

  it('down k8s says which local services it stopped before the cluster step failed', async () => {
    await config('services:\n  worker: {command: "exec sleep 30"}\n');
    assert.equal(portler('up', '-d').status, 0);
    const down = portler('down', 'k8s', 'worker');
    assert.notEqual(down.status, 0);
    assert.match(down.stdout, /stopped: worker/);
  });

  it('run gives a service the --prod env it was started with, and names a missing cwd', async () => {
    await config('services:\n  api:\n    command: exec sleep 30\n    env: {FLAVOUR: dev}\n    prod: {env: {FLAVOUR: prod}}\n  gone:\n    command: x\n    cwd: missing-folder\n');
    assert.equal(portler('up', '--prod', '-d', 'api').status, 0);
    assert.equal(portler('run', 'api', '--', 'printenv', 'FLAVOUR').stdout.trim(), 'prod');
    const missing = portler('run', 'gone', '--', 'true');
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /missing-folder/);
  });

  it('logs keep a character whose bytes arrive in two chunks', () => {
    let printed = '';
    const printer = createLinePrinter('text', { write: (chunk: string) => ((printed += chunk), true) } as NodeJS.WritableStream);
    const euro = Buffer.from('€\n');
    printer.write(euro.subarray(0, 1));
    printer.write(euro.subarray(1));
    printer.flush();
    assert.equal(printed, '[text] €\n');
  });
});
