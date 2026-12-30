import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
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

const start = (...args: string[]) =>
  spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args], { cwd: projectDir, env, stdio: 'ignore' });

const server = `exec node -e "require('http').createServer((q,s)=>s.end()).listen(process.env.PORT,'127.0.0.1')"`;

/** Waits until a step of `command` made `file`. */
async function until(file: string, command: ReturnType<typeof start>): Promise<void> {
  for (let attempt = 0; !(await fs.access(path.join(projectDir, file)).then(() => true, () => false)); attempt += 1) {
    assert.ok(attempt < 200 && command.exitCode === null, `the command did not make ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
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
    // With a port that changes, setup runs after the stop.
    await config('port_range: {start: 24821, end: 24821}\nservices:\n  api:\n    command: exec sleep 30\n    port: 24821\n    healthcheck: none\n    setup: [{run: "true", always: true}]\n');
    assert.equal(portler('up', '-d').status, 0);
    await config('port_range: {start: 24822, end: 24822}\nservices:\n  api:\n    command: exec sleep 30\n    port: 24822\n    healthcheck: none\n    setup: [{run: "exit 7", always: true}]\n');
    const restart = portler('restart', 'api');
    assert.equal(restart.status, 1);
    assert.match(restart.stdout, /stopped: api/);
    assert.match(restart.stderr, /startup failed after restart stopped api — releasing allocated ports\n/);
    assert.doesNotMatch(restart.stderr, /before any service started/);
    assert.match(restart.stderr, /error: .*Restart had stopped api before this; "portler ps" shows what runs now\.\n/);
    assert.doesNotMatch(portler('ps').stdout, /api\s+local\s+\d+\s+running/);
  });

  it('restart says when a port moved, and which running services still use the old address', async () => {
    await config(`port_range: {start: 28100, end: 28149}
services:
  api: {command: ${JSON.stringify(server)}, port: 4000, port_env: PORT}
  web: {command: "exec sleep 60", env: {API_URL: "\${api.url}"}}
  worker: {command: "exec sleep 60", depends_on: api}
  other: {command: "exec sleep 60"}
`);
    const up = portler('up', '-d');
    assert.equal(up.status, 0, up.stderr);
    assert.doesNotMatch(up.stderr, /moved/);
    const { pid, port } = JSON.parse(portler('ps', '--json').stdout).services.find((service: { name: string }) => service.name === 'api');
    process.kill(-pid, 'SIGKILL');
    const stranger = net.createServer();
    for (let attempt = 1; ; attempt += 1) {
      try {
        await new Promise<void>((resolve, reject) => stranger.once('error', reject).listen(port, '127.0.0.1', resolve));
        break;
      } catch (error) {
        if (attempt === 50) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    try {
      const restart = portler('restart', 'api');
      assert.equal(restart.status, 0, restart.stderr);
      assert.match(
        restart.stderr,
        new RegExp(`warning: api moved from port ${port}, which another program uses now, to (\\d+)\n.*warning: web, worker still use the old port of api \\(${port}, now \\1\\): run "portler restart web worker"\n`),
      );
      // Still true at a later start of something else, and with another file the command names it.
      await fs.copyFile(path.join(projectDir, 'portler.yml'), path.join(projectDir, 'it is.yml'));
      const later = portler('restart', 'other', '--file', 'it is.yml');
      assert.equal(later.status, 0, later.stderr);
      assert.doesNotMatch(later.stderr, /moved/);
      assert.match(later.stderr, /web, worker still use the old port of api .*: run "portler restart web worker --file 'it is\.yml'"\n/);
      const again = portler('restart', 'web', 'worker');
      assert.equal(again.status, 0, again.stderr);
      assert.doesNotMatch(again.stderr, /old port|moved/);
    } finally {
      stranger.close();
    }
  });

  it('a restart that fails keeps the services it stopped in ps, and the next one starts them as they ran', async () => {
    const service = 'services:\n  api:\n    command: "test ! -e broken && exec sleep 60"\n    healthcheck: {type: command, command: "true", interval_ms: 300}\n    prod: {command: "test ! -e broken && exec sleep 61"}\n';
    await config(`${service}  other: {command: "exec sleep 60"}\n`);
    assert.equal(portler('up', '--prod', '-d').status, 0);
    await fs.writeFile(path.join(projectDir, 'broken'), '');
    const restart = portler('restart', 'api');
    assert.equal(restart.status, 1, restart.stdout);
    assert.match(restart.stderr, /Restart had stopped api before this/);
    const listed = JSON.parse(portler('ps', '--json').stdout).services.map((entry: Record<string, unknown>) => [entry.name, entry.status, entry.prod, entry.starting]);
    assert.deepEqual(listed.sort(), [['api', 'dead', true, false], ['other', 'running', true, false]]);
    assert.match(portler('ps', 'api').stdout, /api\s+local \(prod\)\s+-\s+stopped by restart/);
    assert.match(portler('ps', 'other').stdout, /^(?!.*stopped by restart)/s);
    // pids.json, which lets commands stop what it lists, does not have it.
    assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(path.join(projectDir, '.portler', 'pids.json'), 'utf8')).services), ['other']);

    await fs.rm(path.join(projectDir, 'broken'));
    const again = portler('restart', 'api');
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /restart keeps the recorded launch: --prod\n/);
    assert.match(portler('ps').stdout, /api\s+local \(prod\)\s+\d+\s+running/);
    await assert.rejects(fs.access(path.join(projectDir, '.portler', 'stopped.json')));

    // A service that left portler.yml meanwhile is not listed again.
    await fs.writeFile(path.join(projectDir, 'broken'), '');
    await config(service);
    assert.equal(portler('restart').status, 1);
    assert.deepEqual(JSON.parse(portler('ps', '--json').stdout).services.map((entry: { name: string }) => entry.name), ['api']);
    // Another start does not hide it.
    await config(`${service}  other: {command: "exec sleep 60", setup: [{run: "touch in-setup; exec sleep 3", always: true}]}\n`);
    const up = start('up', 'other', '-d');
    await until('in-setup', up);
    assert.match(portler('ps').stdout, /api\s+local \(prod\)\s+-\s+stopped by restart/);
    await new Promise((resolve) => up.once('exit', resolve));
    assert.equal(portler('down').status, 0);
    assert.match(portler('ps').stdout, /no services are running/);
  });

  it('a restart --prod that fails keeps the services prod.services leaves out; one that works forgets them', async () => {
    const sleep = 'command: "exec sleep 60"';
    const yml = (db: string) => `services:
  api: {${sleep}, healthcheck: {type: command, command: "true", interval_ms: 300}, prod: {command: "test ! -e broken && exec sleep 61"}}
${db}prod: {services: [api]}
`;
    await config(yml(`  db: {${sleep}}\n`));
    assert.equal(portler('up', '-d', '--no-setup').status, 0);
    await fs.writeFile(path.join(projectDir, 'broken'), '');
    assert.equal(portler('restart', '--prod').status, 1);
    assert.match(portler('ps').stdout, /api\s+local\s+-\s+stopped by restart/);
    assert.match(portler('ps').stdout, /db\s+local\s+-\s+stopped by restart/);

    await fs.rm(path.join(projectDir, 'broken'));
    assert.equal(portler('restart', '--prod').status, 0);
    assert.doesNotMatch(portler('ps').stdout, /db/);
    // Nor does db have a say in the next one.
    const again = portler('restart');
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /restart keeps the recorded launch: --prod, --no-setup\n/);
  });

  it('names one restart per launch for services with an old port, and none that portler.yml no longer has', async () => {
    const yml = (start: number, gone: string) => `port_range: {start: ${start}, end: ${start + 24}}
services:
  api: {command: ${JSON.stringify(server)}, port: 4000, port_env: PORT}
  web: {command: "exec sleep 60", env: {API_URL: "\${api.url}"}}
  task: {command: "exec sleep 60 # $PORTLER_API_PORT"}
${gone}`;
    await config(yml(28150, '  old: {command: "exec sleep 60", env: {API_URL: "${api.url}"}}\n'));
    assert.equal(portler('up', '-d', 'api', 'web', 'old').status, 0);
    assert.equal(portler('up', '-d', 'task', '--no-setup').status, 0);
    assert.equal(portler('down', 'api').status, 0);
    // A port range without its old port.
    await config(yml(28175, ''));
    const up = portler('up', '-d', 'api');
    assert.equal(up.status, 0, up.stderr);
    const moved = 'the old port of api \\(281\\d\\d, now 281\\d\\d\\)';
    // The one that left portler.yml cannot be restarted by name.
    for (const [name, then] of [['web', 'run "portler restart web"'], ['task', 'run "portler restart task"'], ['old', 'start it again']]) {
      assert.match(up.stderr, new RegExp(`warning: ${name} still uses ${moved}: ${then}\\n`));
    }
    assert.equal(portler('restart', 'web').status, 0);
    const restart = portler('restart', 'task');
    assert.equal(restart.status, 0, restart.stderr);
    assert.doesNotMatch(restart.stderr, /web|task/);
    // A restart of a development service next to a production one is refused, so none is suggested.
    await config(yml(28150, ''));
    const prod = portler('restart', 'api', '--prod');
    assert.equal(prod.status, 0, prod.stderr);
    assert.match(prod.stderr, /warning: web, task(, old)? still use the old port of api .*: start them again\n/);
  });

  it('a restart killed after its stop leaves what it stopped in ps, until up starts it', async () => {
    // Its setup runs after the stop, as its dependency starts too: the kill hits it there.
    const service = (setup: string) => `services:
  db: {command: "exec sleep 60"}
  api: {command: "exec sleep 60", depends_on: db, setup: [{run: ${JSON.stringify(setup)}, always: true}], prod: {command: "exec sleep 61"}}
`;
    await config(service('true'));
    assert.equal(portler('up', '--prod', '-d').status, 0);
    await config(service('touch in-setup; exec sleep 30'));
    const restart = start('restart');
    const ended = new Promise((resolve) => restart.once('exit', resolve));
    await until('in-setup', restart);
    // While it runs, ps does not call them stopped.
    assert.doesNotMatch(portler('ps').stdout, /stopped by restart/);
    restart.kill('SIGKILL');
    await ended;
    assert.match(portler('ps').stdout, /db\s+local \(prod\)\s+\d+\s+running/);
    assert.match(portler('ps').stdout, /api\s+local \(prod\)\s+-\s+stopped by restart/);

    await config(service('true'));
    assert.equal(portler('down', 'db').status, 0);
    assert.match(portler('ps').stdout, /api\s+local \(prod\)\s+-\s+stopped by restart/);
    // up starts it as asked, not as it ran.
    const up = portler('up', '-d');
    assert.equal(up.status, 0, up.stderr);
    assert.doesNotMatch(portler('ps').stdout, /prod|stopped/);
    assert.equal(portler('down').status, 0);
    assert.match(portler('ps').stdout, /no services are running/);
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

describe('restart runs setup before it stops', () => {
  const pidOf = (name: string): string | undefined => portler('ps', name, '--json').stdout.match(/"pid":\s*(\d+)/)?.[1];
  const count = (text: string, pattern: RegExp): number => text.match(new RegExp(pattern, 'g'))?.length ?? 0;

  it('keeps a service running when one of its setup steps fails, and runs a passing one only once', async () => {
    await config('name: setupfail\nservices:\n  w:\n    command: exec sleep 300\n    healthcheck: none\n    setup:\n      - run: test ! -e broken\n        always: true\n');
    assert.equal(portler('up', '-d').status, 0);
    const before = pidOf('w');
    await fs.writeFile(path.join(projectDir, 'broken'), '');
    const failed = portler('restart', 'w');
    assert.equal(failed.status, 1);
    assert.doesNotMatch(failed.stdout, /stopped/);
    assert.match(failed.stderr, /error: setup service:w: command "test ! -e broken" failed \(exit code 1\)\. Restart stopped nothing\. w is still running\. .*run "portler down w", then "portler up -d w"\.\n$/);
    assert.doesNotMatch(failed.stderr, /before any service started|releasing/);
    assert.equal(pidOf('w'), before, 'the same w still runs');

    await fs.rm(path.join(projectDir, 'broken'));
    const restarted = portler('restart', 'w');
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.equal(count(restarted.stdout, /setup service:w: test ! -e broken/), 1, restarted.stdout);
    assert.ok(restarted.stdout.indexOf('setup service:w') < restarted.stdout.indexOf('stopped: w'), 'setup runs before the stop');
    assert.notEqual(pidOf('w'), before);
  });

  it('runs top-level setup before the stop too, with the ports the services have', async () => {
    const yml = (step: string) => `setup: [{run: '${step}', always: true}]\nservices:\n  api:\n    command: exec sleep 300\n    port: 4000\n    healthcheck: none\n`;
    await config(yml('echo "port=${api.port}" >> seen'));
    assert.equal(portler('up', '-d').status, 0);
    const port = JSON.parse(portler('ps', '--json').stdout).services[0].port as number;
    const restarted = portler('restart');
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.equal(count(restarted.stdout, /setup project:/), 1, restarted.stdout);
    assert.ok(restarted.stdout.indexOf('setup project:') < restarted.stdout.indexOf('stopped: api'));
    assert.deepEqual((await fs.readFile(path.join(projectDir, 'seen'), 'utf8')).trim().split('\n'), [`port=${port}`, `port=${port}`]);

    await config(yml('exit 4'));
    const failed = portler('restart', 'api');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /setup project: command "exit 4" failed \(exit code 4\)\. Restart stopped nothing\. api is still running\./);
    assert.match(portler('ps').stdout, /api\s+local\s+\d+\s+running/);
  });

  it('runs the setup of a service whose dependency is down after the stop, once that dependency started', async () => {
    const yml = 'services:\n  db:\n    command: exec sleep 300\n    healthcheck: none\n  api:\n    command: exec sleep 300\n    depends_on: [db]\n    healthcheck: none\n    setup: [{run: "echo api-setup", always: true}]\n';
    await config(yml);
    assert.equal(portler('up', '-d').status, 0);
    // db keeps running: api's setup runs before api stops.
    const withDb = portler('restart', 'api');
    assert.equal(withDb.status, 0, withDb.stderr);
    assert.ok(withDb.stdout.indexOf('setup service:api') < withDb.stdout.indexOf('stopped: api'), withDb.stdout);
    assert.equal(portler('down', 'db').status, 0);
    const withoutDb = portler('restart', 'api');
    assert.equal(withoutDb.status, 0, withoutDb.stderr);
    assert.equal(count(withoutDb.stdout, /setup service:api/), 1, withoutDb.stdout);
    assert.ok(withoutDb.stdout.indexOf('db: started') < withoutDb.stdout.indexOf('setup service:api'), withoutDb.stdout);
  });

  it('runs setup after the stop when the port of a service changes, and stops a service gone from the config', async () => {
    const api = 'services:\n  api:\n    command: exec sleep 300\n    port: 24811\n    healthcheck: none\n    setup: [{run: "echo api-setup", always: true}]\n';
    await config(`port_range: {start: 24811, end: 24811}\n${api}  old:\n    command: exec sleep 300\n    healthcheck: none\n`);
    assert.equal(portler('up', '-d').status, 0);
    await config(`port_range: {start: 24812, end: 24812}\n${api}`);
    const restarted = portler('restart');
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.match(restarted.stdout, /setup runs after the stop: the port of api changes from 24811 to 24812\n/);
    assert.equal(count(restarted.stdout, /setup service:api/), 1, restarted.stdout);
    assert.ok(restarted.stdout.indexOf('stopped: ') < restarted.stdout.indexOf('setup service:api'));
    assert.match(restarted.stdout, /stopped: .*old/);
    assert.equal(JSON.parse(portler('ps', '--json').stdout).services.map((row: { name: string; port: number }) => `${row.name}:${row.port}`).join(), 'api:24812');
  });

  it('stops nothing when Ctrl-C ends a setup step before the stop', async () => {
    await config('services:\n  w:\n    command: exec sleep 300\n    healthcheck: none\n    setup: [{run: "[ ! -e slow ] || { touch began; sleep 30; }", always: true}]\n');
    assert.equal(portler('up', '-d').status, 0);
    const before = pidOf('w');
    await fs.writeFile(path.join(projectDir, 'slow'), '');
    const { spawn } = await import('node:child_process');
    const restart = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, 'restart', 'w'], { cwd: projectDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    restart.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    restart.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => restart.once('exit', (code) => resolve(code)));
    for (let waited = 0; !(await fs.access(path.join(projectDir, 'began')).then(() => true, () => false)); waited += 50) {
      assert.ok(waited < 20_000, output);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    restart.kill('SIGINT');
    assert.equal(await exited, 130, output);
    assert.match(output, /restart stopped by SIGINT before it stopped anything\. w is still running\./);
    assert.doesNotMatch(output, /stopped: w/);
    assert.equal(pidOf('w'), before);
  });

  it('runs the setup of a service after the stop when this restart also restarts its dependency', async () => {
    await config('services:\n  api:\n    command: exec sleep 300\n    healthcheck: none\n    setup: [{run: "echo api-setup", always: true}]\n  web:\n    command: exec sleep 300\n    depends_on: [api]\n    healthcheck: none\n    setup: [{run: "echo web-setup", always: true}]\n');
    assert.equal(portler('up', '-d').status, 0);
    const restarted = portler('restart');
    assert.equal(restarted.status, 0, restarted.stderr);
    const at = (text: string) => restarted.stdout.indexOf(text);
    assert.ok(at('setup service:api') < at('stopped: ') && at('stopped: ') < at('api: started') && at('api: started') < at('setup service:web'), restarted.stdout);
    assert.equal(count(restarted.stdout, /setup service:(api|web)/), 2, restarted.stdout);
  });

  it('gives setup before the stop the port a service that is not running yet then gets', async () => {
    await config('services:\n  api:\n    command: exec sleep 300\n    healthcheck: none\n');
    assert.equal(portler('up', '-d').status, 0);
    await config('services:\n  api:\n    command: exec sleep 300\n    healthcheck: none\n    setup: [{run: "echo admin=${admin.port} > cfg"}]\n  admin:\n    command: exec sleep 300\n    port: 4555\n    healthcheck: none\n');
    const restarted = portler('restart', 'api');
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.ok(restarted.stdout.indexOf('setup service:api') < restarted.stdout.indexOf('stopped: api'), restarted.stdout);
    assert.doesNotMatch(restarted.stdout, /run again/);
    const state = JSON.parse(await fs.readFile(path.join(projectDir, '.portler', 'state.json'), 'utf8')) as { services: Record<string, { port: number }> };
    assert.equal((await fs.readFile(path.join(projectDir, 'cfg'), 'utf8')).trim(), `admin=${state.services.admin!.port}`);
  });

  it('gives setup before the stop the port allocation gives, not a declared one another service holds', async () => {
    const db = 'port_range: {start: 24944, end: 24946}\nservices:\n  db:\n    command: exec sleep 300\n    port: 24944\n    prefer_declared_port: true\n    healthcheck: none\n';
    const api = '  api:\n    command: exec sleep 300\n    healthcheck: none\n    setup: [{run: "echo ${admin.port} > cfg", if_missing: cfg}]\n';
    await config(`${db}  api:\n    command: exec sleep 300\n    healthcheck: none\n`);
    assert.equal(portler('up', '-d').status, 0);
    await config(`${db}${api}  admin:\n    command: exec sleep 300\n    port: 24944\n    prefer_declared_port: true\n    healthcheck: none\n`);
    const restarted = portler('restart', 'api');
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.ok(restarted.stdout.indexOf('setup service:api') < restarted.stdout.indexOf('stopped: api'), restarted.stdout);
    const state = JSON.parse(await fs.readFile(path.join(projectDir, '.portler', 'state.json'), 'utf8')) as { services: Record<string, { port: number }> };
    assert.notEqual(state.services.admin!.port, 24944);
    assert.equal((await fs.readFile(path.join(projectDir, 'cfg'), 'utf8')).trim(), String(state.services.admin!.port));
  });

  it('gives setup before the stop the port a service gone from the config frees', async () => {
    await config('port_range: {start: 24991, end: 24991}\nservices:\n  old:\n    command: exec sleep 300\n    port: 24991\n    healthcheck: none\n');
    assert.equal(portler('up', '-d').status, 0);
    await config('port_range: {start: 24991, end: 24991}\nservices:\n  web:\n    command: exec sleep 300\n    port: 24991\n    healthcheck: none\n    setup: [{run: "echo ${web.port} > cfg"}]\n');
    const restarted = portler('restart');
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.ok(restarted.stdout.indexOf('setup service:web') < restarted.stdout.indexOf('stopped: old'), restarted.stdout);
    assert.equal((await fs.readFile(path.join(projectDir, 'cfg'), 'utf8')).trim(), '24991');
    assert.match(portler('ps').stdout, /web\s+local\s+\S+\s+running/);
  });

  it('stops nothing and keeps no receipt when no port is free for the start', async () => {
    const yml = (end: number) => `port_range: {start: 24947, end: ${end}}\nservices:\n  db:\n    command: exec sleep 300\n    port: 24947\n    prefer_declared_port: true\n    healthcheck: none\n  api:\n    command: exec sleep 300\n    healthcheck: none\n    setup: [{run: "echo \${admin.port} >> cfg"}]\n`;
    await config(`port_range: {start: 24947, end: 24947}\nservices:\n  db:\n    command: exec sleep 300\n    port: 24947\n    prefer_declared_port: true\n    healthcheck: none\n  api:\n    command: exec sleep 300\n    healthcheck: none\n`);
    assert.equal(portler('up', '-d').status, 0);
    const admin = '  admin:\n    command: exec sleep 300\n    port: 24947\n    healthcheck: none\n';
    await config(`${yml(24947)}${admin}`);
    const failed = portler('restart', 'api');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /make the range larger\. Restart stopped nothing\. api is still running\./);
    assert.match(portler('ps').stdout, /api\s+local\s+\S+\s+running/);
    await config(`${yml(24948)}${admin}`);
    const restarted = portler('restart', 'api');
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.equal((await fs.readFile(path.join(projectDir, 'cfg'), 'utf8')).trim(), '24948');
  });

  it('gives setup before the stop the port a dependency that keeps running has', async () => {
    const yml = (port: number) => `port_range: {start: 24960, end: 24969}\nservices:\n  db:\n    command: exec sleep 300\n    port: ${port}\n    prefer_declared_port: true\n    healthcheck: none\n  api:\n    command: exec sleep 300\n    depends_on: [db]\n    healthcheck: none\n    setup: [{run: 'test "\${db.port}" = 24955', always: true}]\n`;
    await config(yml(24955));
    const up = portler('up', '-d');
    assert.equal(up.status, 0, up.stderr);
    await config(yml(24956));
    const restarted = portler('restart', 'api');
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.ok(restarted.stdout.indexOf('setup service:api') < restarted.stdout.indexOf('stopped: api'), restarted.stdout);
  });

  it('runs setup as up does when restart has nothing running to stop', async () => {
    await config('services:\n  w:\n    command: exec sleep 300\n    healthcheck: none\n    setup: [{run: "test ! -e broken", always: true}]\n');
    assert.equal(portler('up', '-d').status, 0);
    assert.equal(portler('down').status, 0);
    await fs.writeFile(path.join(projectDir, 'broken'), '');
    const failed = portler('restart', 'w');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /startup failed before any service started/);
    assert.doesNotMatch(failed.stderr, /Restart stopped nothing|old copy/);
  });

  it('runs a step again after the stop when the dependency it ran beside before the stop exited in between', async () => {
    // The step stops db the first time, as a dependency can exit while restart runs.
    await config('services:\n  db:\n    command: echo $$ > dbpid; exec sleep 300\n    healthcheck: none\n  api:\n    command: exec sleep 300\n    depends_on: [db]\n    healthcheck: none\n    setup: [{run: "[ ! -e arm ] || [ -e killed ] || { touch killed; kill $(cat dbpid); }; echo ran >> api-step"}]\n');
    assert.equal(portler('up', '-d').status, 0);
    await fs.writeFile(path.join(projectDir, 'arm'), '');
    await config('services:\n  db:\n    command: echo $$ > dbpid; exec sleep 300\n    healthcheck: none\n  api:\n    command: exec sleep 300\n    depends_on: [db]\n    healthcheck: none\n    setup: [{run: "[ ! -e arm ] || [ -e killed ] || { touch killed; kill $(cat dbpid); }; echo ran >> api-step  "}]\n');
    const restarted = portler('restart', 'api');
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.ok(await fs.access(path.join(projectDir, 'killed')).then(() => true, () => false), restarted.stdout);
    // Once beside the old db, once after db started again.
    assert.deepEqual((await fs.readFile(path.join(projectDir, 'api-step'), 'utf8')).trim().split('\n'), ['ran', 'ran', 'ran'], restarted.stdout);
    assert.ok(restarted.stdout.lastIndexOf('db: started') < restarted.stdout.lastIndexOf('setup service:api'), restarted.stdout);
    assert.match(restarted.stdout, /the plan changed after the stop: setup steps and image builds run again/);
  });

  it('builds a plain image with no setup steps before the stop, also when its dependency restarts', async () => {
    const bin = path.join(projectDir, 'bin');
    await fs.mkdir(bin);
    const calls = path.join(projectDir, 'docker-calls');
    await fs.writeFile(path.join(bin, 'docker'), `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\n[ "$1" = build ] && [ -e ${JSON.stringify(path.join(projectDir, 'broken'))} ] && { echo "COMPILE ERROR" >&2; exit 1; }\nexit 0\n`, { mode: 0o755 });
    await config('services:\n  api:\n    command: exec sleep 300\n    healthcheck: none\n  web:\n    image: portler-test-web\n    build: {context: .}\n    command: sleep 30\n    depends_on: [api]\n    healthcheck: none\n');
    const { loadConfig } = await import('../src/config/loader.ts');
    const { setupBeforeStop } = await import('../src/cli/commands/up.ts');
    const oldPath = process.env.PATH;
    const oldGlobal = process.env.PORTLER_GLOBAL_DIR;
    process.env.PATH = `${bin}${path.delimiter}${env.PATH}`;
    process.env.PORTLER_GLOBAL_DIR = env.PORTLER_GLOBAL_DIR;
    try {
      const loaded = await loadConfig(projectDir);
      const entry = { pid: 1, command: 'x', cwd: projectDir, startedAt: '', runMode: 'local' as const };
      const running = new Map([['api', entry], ['web', entry]]);
      const early = await setupBeforeStop(loaded, 'local', ['api', 'web'], new Set(['api', 'web']), running, [], {});
      assert.ok('done' in early && early.done.plainBuilds.has('web'), JSON.stringify(early));
      await fs.writeFile(path.join(projectDir, 'broken'), '');
      await assert.rejects(setupBeforeStop(loaded, 'local', ['api', 'web'], new Set(['api', 'web']), running, [], {}), /exit 1/);
      await fs.rm(path.join(projectDir, 'broken'));
      // A dependency whose setup waits for the stop (its own dependency restarts) may write what the build copies.
      await config('services:\n  db:\n    command: exec sleep 300\n    healthcheck: none\n  api:\n    command: exec sleep 300\n    depends_on: [db]\n    healthcheck: none\n    setup: [{run: "echo out > artifact", always: true}]\n  web:\n    image: portler-test-web\n    build: {context: .}\n    command: sleep 30\n    depends_on: [api]\n    healthcheck: none\n');
      const chained = await loadConfig(projectDir);
      const all = new Map([['db', entry], ['api', entry], ['web', entry]]);
      const waiting = await setupBeforeStop(chained, 'local', ['db', 'api', 'web'], new Set(['db', 'api', 'web']), all, [], {});
      assert.ok('done' in waiting && !waiting.done.services.has('api') && !waiting.done.plainBuilds.has('web'), JSON.stringify(waiting));
      // Two builds into one tag: built before the stop, both services would run the last one.
      await config('services:\n  api:\n    image: portler-test-app\n    build: {context: ., target: api}\n    command: sleep 30\n    healthcheck: none\n  worker:\n    image: portler-test-app\n    build: {context: ., target: worker}\n    command: sleep 30\n    depends_on: [api]\n    healthcheck: none\n');
      const shared = await loadConfig(projectDir);
      const pair = new Map([['api', entry], ['worker', entry]]);
      const sharing = await setupBeforeStop(shared, 'local', ['api', 'worker'], new Set(['api', 'worker']), pair, [], {});
      assert.ok('done' in sharing && sharing.done.plainBuilds.size === 0, JSON.stringify(sharing));
    } finally {
      process.env.PATH = oldPath;
      process.env.PORTLER_GLOBAL_DIR = oldGlobal;
    }
  });

  it('runs a step again on the next up when restart refuses the plan after a dependency exited', async () => {
    const yml = 'services:\n  db:\n    command: echo $$ > dbpid; exec sleep 300\n    healthcheck: none\n  api:\n    command: exec sleep 300\n    depends_on: [db]\n    healthcheck: none\n    setup: [{run: "[ ! -e arm ] || [ -e killed ] || { touch killed; kill $(cat dbpid); }; echo ran >> api-step"}]\n';
    await config(yml);
    // db without setup, api with: a db that comes back cannot share one setup choice with api.
    assert.equal(portler('up', '-d').status, 0);
    assert.equal(portler('restart', '--no-setup', 'db').status, 0);
    await fs.writeFile(path.join(projectDir, 'arm'), '');
    await config(yml.replace('api-step"', 'api-step "'));
    const restarted = portler('restart', 'api');
    assert.equal(restarted.status, 1, restarted.stdout);
    assert.match(restarted.stderr, /starting again is refused/);
    const again = portler('up', '-d');
    assert.equal(again.status, 0, again.stderr);
    // Once at the first up, once beside the old db, once more now: the early receipt was put back.
    assert.deepEqual((await fs.readFile(path.join(projectDir, 'api-step'), 'utf8')).trim().split('\n'), ['ran', 'ran', 'ran']);
  });

  it('names the file and the flags of the restart in its down/up hint', async () => {
    await fs.writeFile(path.join(projectDir, 'other.yml'), 'services:\n  w:\n    command: exec sleep 300\n    healthcheck: none\n    setup: [{run: "test ! -e broken"}]\n');
    await fs.rm(path.join(projectDir, 'portler.yml'), { force: true });
    assert.equal(portler('up', '-d', '--file', 'other.yml').status, 0);
    await fs.writeFile(path.join(projectDir, 'broken'), '');
    const failed = portler('restart', 'w', '--file', 'other.yml', '--setup');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /run "portler down --file other\.yml w", then "portler up -d --file other\.yml --setup w"\.\n$/);
    assert.equal(portler('down', '--file', 'other.yml').status, 0);
  });

  it('decides on what a service started by an older Portler ran in, as restart does', async () => {
    await config('services:\n  api:\n    command: exec sleep 300\n    docker: {image: alpine:3}\n    healthcheck: none\n    setup: [{run: "exit 3", always: true}]\n  db:\n    image: postgres\n    volumes: ["@data:/var/lib/data"]\n    healthcheck: none\n');
    const { loadConfig } = await import('../src/config/loader.ts');
    const { setupBeforeStop } = await import('../src/cli/commands/up.ts');
    const oldGlobal = process.env.PORTLER_GLOBAL_DIR;
    process.env.PORTLER_GLOBAL_DIR = env.PORTLER_GLOBAL_DIR;
    try {
      const loaded = await loadConfig(projectDir);
      // No runMode: a container of a service with a local command ran in Docker mode.
      const api = { pid: 1, command: 'docker run', cwd: projectDir, startedAt: '', dockerContainer: 'c-api' };
      await assert.rejects(setupBeforeStop(loaded, 'docker', ['api'], new Set(['api']), new Map([['api', api]]), [], {}), /exit code 3/);
      // No volumeSet: which set its volume comes from is not known.
      const db = { pid: 2, command: 'docker run', cwd: projectDir, startedAt: '', runMode: 'docker' as const, dockerContainer: 'c-db' };
      const early = await setupBeforeStop({ ...loaded, setup: [{ run: 'exit 4', always: true }] } as typeof loaded, 'docker', ['db'], new Set(['db']), new Map([['db', db]]), [], {});
      assert.deepEqual(early, { skipped: 'setup runs after the stop: the volume set db runs on is not recorded' });
    } finally {
      process.env.PORTLER_GLOBAL_DIR = oldGlobal;
    }
  });

  it('builds a plain image after its setup steps and before the stop, so a failed build stops nothing', async () => {
    const bin = path.join(projectDir, 'bin');
    await fs.mkdir(bin);
    const calls = path.join(projectDir, 'docker-calls');
    // The build needs what setup writes, as a Dockerfile COPY would.
    await fs.writeFile(path.join(bin, 'docker'), `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\n[ "$1" = build ] && echo "DOCKER_CONFIG=$DOCKER_CONFIG" >> ${JSON.stringify(calls)}\n[ "$1" = build ] && { [ -f ${JSON.stringify(path.join(projectDir, 'dist.txt'))} ] && [ ! -e ${JSON.stringify(path.join(projectDir, 'broken'))} ] || { echo "COMPILE ERROR" >&2; exit 1; }; }\nexit 0\n`, { mode: 0o755 });
    // A registry login in a use_env file, as the service shell would build with it.
    await fs.writeFile(path.join(projectDir, '.env'), 'DOCKER_CONFIG=/from/env-file\n');
    await config('use_env: [.env]\nservices:\n  web:\n    image: portler-test-web\n    build: {context: .}\n    command: sleep 30\n    healthcheck: none\n    setup: [{run: "echo built > dist.txt", always: true}]\n');
    const { loadConfig } = await import('../src/config/loader.ts');
    const { setupBeforeStop } = await import('../src/cli/commands/up.ts');
    const oldPath = process.env.PATH;
    const oldGlobal = process.env.PORTLER_GLOBAL_DIR;
    process.env.PATH = `${bin}${path.delimiter}${env.PATH}`;
    process.env.PORTLER_GLOBAL_DIR = env.PORTLER_GLOBAL_DIR;
    try {
      const loaded = await loadConfig(projectDir);
      const running = new Map([['web', { pid: 1, command: 'web', cwd: projectDir, startedAt: '', runMode: 'local' as const }]]);
      const early = await setupBeforeStop(loaded, 'local', ['web'], new Set(['web']), running, [], {});
      assert.ok('done' in early && early.done.plainBuilds.has('web') && early.done.services.has('web'), JSON.stringify(early));
      await fs.writeFile(path.join(projectDir, 'broken'), '');
      await assert.rejects(setupBeforeStop(loaded, 'local', ['web'], new Set(['web']), running, [], {}), /exit 1/);
    } finally {
      process.env.PATH = oldPath;
      process.env.PORTLER_GLOBAL_DIR = oldGlobal;
    }
    assert.equal((await fs.readFile(calls, 'utf8')).match(/^build -t portler-test-web /gm)?.length, 2);
    assert.equal((await fs.readFile(calls, 'utf8')).match(/^DOCKER_CONFIG=\/from\/env-file$/gm)?.length, 2);
  });
});
