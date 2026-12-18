/** `portler run` through the real CLI against a temp project; nothing is started. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../src/config/loader.ts';

const CONFIG = `env:
  STRIPE_KEY: { required: true }
tasks:
  migrate: { run: 'echo "migrate $PORTLER_SERVICE_NAME $DATABASE_URL"', service: api, description: Run the migrations }
  where: pwd
services:
  db:
    use: postgres@18
  api:
    command: node server.js
    cwd: api
    port: 4000
    depends_on: [db]
    env:
      DATABASE_URL: \${db.database_url}
    docker:
      image: example/api
`;

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let projectDir: string;
let env: Record<string, string>;

beforeEach(async () => {
  projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-run-')));
  await fs.mkdir(path.join(projectDir, 'api'));
  await fs.writeFile(path.join(projectDir, 'portler.yml'), CONFIG, 'utf8');
  env = { ...(process.env as Record<string, string>), PORTLER_GLOBAL_DIR: path.join(projectDir, 'global'), STRIPE_KEY: 'sk' };
  delete env.DATABASE_URL;
  delete env.POSTGRES_PASSWORD;
});

afterEach(async () => {
  await fs.rm(projectDir, { recursive: true, force: true });
});

function run(...args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, 'run', ...args], { cwd: projectDir, env, encoding: 'utf8' });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('portler run', () => {
  it('without a terminal, stops the whole command tree on SIGTERM, background children too', async () => {
    const child = spawn(process.execPath, ['--experimental-strip-types', cli, 'run', 'api', '--', 'sh', '-c', 'sleep 300 & echo $! > sleeper.pid; wait'], {
      cwd: projectDir, env, stdio: ['pipe', 'ignore', 'pipe'],
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    const pidFile = path.join(projectDir, 'api', 'sleeper.pid');
    let sleeper = 0;
    for (let tries = 0; tries < 200 && !sleeper; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      sleeper = Number((await fs.readFile(pidFile, 'utf8').catch(() => '')).trim());
    }
    assert.ok(sleeper > 0, 'the command started');
    try {
      child.kill('SIGTERM');
      assert.equal(await exited, 143);
      for (let tries = 0; tries < 40 && alive(sleeper); tries++) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(alive(sleeper), false, 'the backgrounded sleep was stopped too');
    } finally {
      if (alive(sleeper)) process.kill(sleeper, 'SIGKILL');
    }
  });

  it('runs a task of a portler.yml without services, where up says the file has none', async () => {
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'env:\n  GREETING: hello\ntasks:\n  hi: echo "$GREETING from a task"\n', 'utf8');
    for (const command of ['ps', 'down']) {
      const fresh = spawnSync(process.execPath, ['--experimental-strip-types', cli, command], { cwd: projectDir, env, encoding: 'utf8' });
      assert.equal(fresh.status, 0, `${command} before anything ran: ${fresh.stderr}`);
      assert.doesNotMatch(fresh.stderr, /warning|error/);
    }
    await fs.rm(path.join(projectDir, '.portler'), { recursive: true, force: true });
    const result = run('hi');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'hello from a task\n');
    const up = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'up'], { cwd: projectDir, env, encoding: 'utf8' });
    assert.equal(up.status, 1);
    assert.equal(up.stderr, '[portler] error: portler.yml has no services, which this command needs. It only has "tasks:"; use portler run <task>\n');
    const ps = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'ps'], { cwd: projectDir, env, encoding: 'utf8' });
    assert.equal(ps.status, 0, ps.stderr);
    assert.match(ps.stderr, /^\[portler\] warning: portler\.yml has no services; "ps" goes by \.portler\/ alone$/m);
  });

  it('points ps and run to exec in a portler.yml with only a runtime, not to services it does not have', async () => {
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'runtime: node@24\n', 'utf8');
    const ps = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'ps'], { cwd: projectDir, env, encoding: 'utf8' });
    assert.equal(ps.status, 0, ps.stderr);
    assert.equal(ps.stdout, '[portler] no services are running: portler.yml has no services. It only has "runtime:"; use portler exec -- <command>.\n');
    const list = run();
    assert.equal(list.status, 0, list.stderr);
    assert.equal(list.stdout, '[portler] no tasks. Define them under "tasks:" in portler.yml, or run "portler exec -- <command>".\n');
  });

  it('in a subfolder of the checkout, names the portler.yml above and the folder to run it in', async () => {
    await fs.mkdir(path.join(projectDir, '.git'));
    const sub = path.join(projectDir, 'api');
    for (const args of [['run', 'where'], ['run'], ['env'], ['lock', '--check']]) {
      const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], { cwd: sub, env, encoding: 'utf8' });
      assert.equal(result.status, 1, args.join(' '));
      assert.equal(
        result.stderr,
        `[portler] error: could not find portler.yml in the current directory; ${projectDir}/portler.yml is in a folder above it: run this command in ${projectDir}\n`,
        args.join(' '),
      );
    }
    // A release manifest named relative to this folder would be another file in the folder above.
    await fs.writeFile(path.join(sub, 'deploy.json'), JSON.stringify({ schemaVersion: 1, name: 'app', images: {}, portler: {} }), 'utf8');
    const release = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'compose', 'render', '--release', 'deploy.json'], { cwd: sub, env, encoding: 'utf8' });
    assert.equal(release.stderr, '[portler] error: could not find portler.yml in the current directory\n', 'no hint with --release');
    // With its own .portler/, the subfolder is a project of its own: the portler.yml above is another one's.
    await fs.mkdir(path.join(sub, '.portler'));
    for (const command of ['ps', 'down']) {
      const own = spawnSync(process.execPath, ['--experimental-strip-types', cli, command], { cwd: sub, env, encoding: 'utf8' });
      assert.equal(own.status, 0, own.stderr);
      assert.match(own.stderr, new RegExp(`^\\[portler\\] warning: could not find portler\\.yml in the current directory; "${command}" goes by \\.portler/ alone$`, 'm'));
      assert.doesNotMatch(own.stderr, /folder above/, command);
    }
    await fs.rm(path.join(projectDir, '.git'), { recursive: true });
    const outside = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'run', 'where'], { cwd: sub, env, encoding: 'utf8' });
    assert.equal(outside.stderr, '[portler] error: could not find portler.yml in the current directory\n', 'outside git, as exec');
  });

  it('lists the tasks when no name is given', () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^migrate +Run the migrations \(api\)$/m);
    assert.match(result.stdout, /^where +pwd$/m);
  });

  it('runs a task with its service env, appending the words after --, flags among them', () => {
    const result = run('migrate', '--', '--to', 'two words', '--prod');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^migrate api postgres:\/\/postgres:postgres@localhost:\d+\/app --to two words --prod$/m, 'a --prod after -- belongs to the task, not to run');
    const where = run('where');
    assert.equal(where.stdout.trim(), projectDir, 'a task without a service runs in the project root');
  });

  it('runs a command with a service env in its cwd, seen from this machine, and passes on the exit status', () => {
    const result = run('api', '--', 'sh', '-c', 'pwd; echo "$DATABASE_URL"; exit 3');
    assert.equal(result.status, 3);
    const [cwd, url] = result.stdout.trim().split('\n');
    assert.equal(cwd, path.join(projectDir, 'api'));
    assert.match(url!, /^postgres:\/\/postgres:postgres@localhost:\d+\/app$/);
    const docker = run('docker', 'api', '--', 'sh', '-c', 'echo "$DATABASE_URL"');
    assert.equal(docker.status, 0, docker.stderr);
    assert.match(docker.stdout, /@localhost:\d+\/app$/m);
  });

  it('warns about a missing required value but still runs', () => {
    delete env.STRIPE_KEY;
    const result = run('api', '--', 'true');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /warning: required env is missing or empty \(required: true\):\n {2}STRIPE_KEY \(service api\)/);
  });

  it('names what is wrong with the request', () => {
    const service = run('api');
    assert.equal(service.status, 2, 'a missing argument');
    assert.match(service.stderr, /"api" is a service: put the command to run after "--"/);
    const image = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'up', '--image', 'ghost=alpine'], { cwd: projectDir, env, encoding: 'utf8' });
    assert.deepEqual([image.status, image.stderr], [2, '[portler] error: --image: unknown service "ghost". Available services: db, api.\n']);
    const render = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'compose', 'render', '--image', 'ghost=alpine'], { cwd: projectDir, env, encoding: 'utf8' });
    assert.deepEqual([render.status, render.stderr], [2, '[portler] error: --image: unknown service "ghost". Available services: db, api.\n']);
    const typo = run('migrat');
    assert.equal(typo.status, 2, 'a usage error');
    assert.match(typo.stderr, /unknown task or service "migrat" \(did you mean "migrate"\?\)\. Tasks: .*\. Available services: db, api\.$/m);
    const ghost = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'env', 'ghost'], { cwd: projectDir, env, encoding: 'utf8' });
    assert.deepEqual([ghost.status, ghost.stderr], [2, '[portler] error: unknown service "ghost". Available services: db, api.\n'], 'env lists them too');
    assert.match(run('api', 'ls').stderr, /put the command after "--": portler run api -- ls/);
  });

  it('validates tasks when the config loads', async () => {
    const write = (text: string) => fs.writeFile(path.join(projectDir, 'portler.yml'), text);
    await write('tasks: {api: echo}\nservices: {api: {command: x}}\n');
    await assert.rejects(loadConfig(projectDir), /tasks\.api has the same name as a service/);
    await write('tasks: {seed: {run: x, service: apx}}\nservices: {api: {command: x}}\n');
    await assert.rejects(loadConfig(projectDir), /tasks\.seed\.service names unknown service "apx"/);
    await write('tasks: {docker: x}\nservices: {api: {command: x}}\n');
    await assert.rejects(loadConfig(projectDir), /tasks\.docker: "docker" is reserved/);
    await write('tasks: {seed: {cmd: x}}\nservices: {api: {command: x}}\n');
    await assert.rejects(loadConfig(projectDir), /unknown key "tasks\.seed\.cmd"/);
  });
});
