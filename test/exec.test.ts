/** `portler exec` through the real CLI against temp folders, without `runtime:` entries; test/runtime.test.ts runs it
 * with downloaded tools. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadRuntimeConfig } from '../src/config/runtime-project.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const SERVICES = 'services:\n  api:\n    command: node server.js\n';
let root: string;
let env: Record<string, string>;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-exec-')));
  env = { ...(process.env as Record<string, string>), PORTLER_GLOBAL_DIR: path.join(root, 'global'), HOME: path.join(root, 'home') };
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function write(file: string, text = ''): Promise<string> {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text);
  return path.dirname(target);
}

async function folder(dir: string): Promise<string> {
  await fs.mkdir(path.join(root, dir), { recursive: true });
  return path.join(root, dir);
}

function exec(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], { cwd, env, encoding: 'utf8' });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('portler exec', () => {
  it('reads the runtime of a portler.yml that has no services', async () => {
    const dir = await write('repo/portler.yml', 'runtime: [node@24]\n');
    const project = await loadRuntimeConfig(path.join(dir, 'portler.yml'), dir);
    assert.deepEqual([project.runtime, project.serviceNames, Object.keys(project.services)], [['node@24'], [], []]);
    const empty = await write('other/portler.yml', 'env:\n  A: b\n');
    assert.match(exec(empty, 'exec', '--', 'true').stderr, /portler\.yml must contain a top-level "services:" mapping with at least one service, or "tasks:"/);
  });

  it('runs the command in the current folder, passes on its exit status, and keeps stdout the command\'s', async () => {
    const dir = await write('repo/portler.yml', `env:\n  KEY: { generate: true }\n${SERVICES}`);
    await write('repo/.git/HEAD', 'ref: refs/heads/main\n');
    const sub = await folder('repo/web/src');
    delete env.KEY;
    const result = exec(sub, 'exec', '--', 'sh', '-c', 'pwd; echo "[$KEY]"; exit 7');
    assert.equal(result.status, 7, result.stderr);
    assert.equal(result.stdout, `${sub}\n[]\n`, 'no project env is added');
    assert.equal(result.stderr, `[portler] the project has no "runtime:" entries in ${dir}/portler.yml; the command runs with this shell's PATH\n`);
    assert.equal(exec(sub, 'x', '--', 'true').status, 0, '"x" is short for "exec"');
    await assert.rejects(fs.access(path.join(dir, '.portler')), 'no project state');
    await assert.rejects(fs.access(path.join(root, 'global', 'secrets')), 'no generated secret');
  });

  it('reads only the runtime entries, so another part of portler.yml that is wrong does not stop it', async () => {
    const dir = await write('p/portler.yml', `tasks: 5\nproxy: nonsense\n${SERVICES}  db:\n    use: postgres@18\n    env: 42\n`);
    const result0 = exec(dir, 'exec', '--', 'true');
    assert.equal(result0.status, 0, result0.stderr);
    // Preset files are read from portler.yml's folder, also with --file; another service's broken one only loses its hint.
    const presets = await write('presets/portler.yml', `${SERVICES}  db:\n    use: ./db.yml\n  gone:\n    use: ./missing.yml\n  draft:\n  odd:\n    cwd: 123\n`);
    await write('presets/db.yml', 'image: postgres:18\n');
    const sub = await folder('presets/web');
    const viaFile = exec(sub, 'exec', '--file', '../portler.yml', '--service', 'db', '--', 'true');
    assert.equal(viaFile.status, 0, viaFile.stderr);
    assert.match(exec(sub, 'exec', '--file', '../portler.yml', '--service', 'gone', '--', 'true').stderr, /services\.gone\.use: .*missing\.yml/);
    assert.match(exec(sub, 'exec', '--file', '../portler.yml', '--service', 'gon', '--', 'true').stderr, /unknown service "gon".*Available services: api, db, gone, draft, odd\./);
    const bad = await write('bad/portler.yml', `runtime: node\n${SERVICES}`);
    const result = exec(bad, 'exec', '--', 'true');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /error: .*node/);
  });

  it('looks for portler.yml up to the git checkout root, never above it, and outside a checkout only in the current folder', async () => {
    await write('outer/portler.yml', SERVICES);
    await write('outer/repo/.git/HEAD');
    const sub = await folder('outer/repo/sub');
    const missing = exec(sub, 'exec', '--', 'true');
    assert.equal(missing.status, 1);
    assert.equal(missing.stderr, `[portler] error: could not find portler.yml in ${sub} or a folder above it up to the git checkout root ${root}/outer/repo; name one with --file <path>\n`);

    const plain = await folder('outer/plain/a');
    assert.match(exec(plain, 'exec', '--', 'true').stderr, new RegExp(`could not find portler\\.yml in ${plain}; name one with --file`), 'not the portler.yml two folders up');
    assert.equal(exec(plain, 'exec', '--file', '../../portler.yml', '--', 'true').status, 0);

    await write('outer/repo/portler.yml', SERVICES);
    const found = exec(sub, 'exec', '--', 'true');
    assert.equal(found.status, 0, found.stderr);
    assert.match(found.stderr, new RegExp(`entries in ${root}/outer/repo/portler\\.yml`));

    // A git worktree inside the checkout has a `.git` file: it is a checkout of its own.
    await write('outer/repo/.worktrees/wt/.git', 'gitdir: ../../.git/worktrees/wt\n');
    const worktree = await folder('outer/repo/.worktrees/wt/pkg');
    assert.match(exec(worktree, 'exec', '--', 'true').stderr, /could not find portler\.yml in .*\/wt\/pkg or a folder above it up to the git checkout root .*\/wt;/);

    // A dotfiles repository in the home folder makes no checkout of the folders below it.
    // A folder whose name starts with ".." is inside, not above.
    await write('dots/..home/x');
    env.HOME = path.join(root, 'dots', '..home');
    await write('dots/portler.yml', SERVICES);
    assert.match(exec(path.join(root, 'dots'), 'exec', '--', 'true').stderr, /could not find portler\.yml in .*\/dots; name one/, 'the folder above HOME');
    env.HOME = path.join(root, 'home');

    await write('home/.git/HEAD');
    await write('home/portler.yml', SERVICES);
    const project = await folder('home/project/x');
    assert.match(exec(project, 'exec', '--', 'true').stderr, new RegExp(`could not find portler\\.yml in ${project}; name one`));
    assert.match(exec(path.join(root, 'home'), 'exec', '--', 'true').stderr, /could not find portler\.yml in .*\/home; name one/, 'not in the home folder itself');
    await fs.symlink(path.join(root, 'home'), path.join(root, 'home-link'));
    env.HOME = path.join(root, 'home-link');
    assert.match(exec(path.join(root, 'home'), 'exec', '--', 'true').stderr, /could not find portler\.yml/, 'also when HOME is a link to it');
  });

  it('runs the program from PATH, not a shell builtin or keyword of that name', async () => {
    const dir = await write('p/portler.yml', SERVICES);
    const bin = await write('bin/printf', '#!/bin/sh\necho "own printf $*"\n');
    await write('bin/if', '#!/bin/sh\necho "own if $*"\n');
    await fs.chmod(path.join(bin, 'printf'), 0o755);
    await fs.chmod(path.join(bin, 'if'), 0o755);
    env.PATH = `${bin}${path.delimiter}${env.PATH}`;
    assert.equal(exec(dir, 'exec', '--', 'printf', 'x').stdout, 'own printf x\n');
    assert.equal(exec(dir, 'exec', '--', 'if', 'y').stdout, 'own if y\n');
  });

  it('names what is wrong with the request', async () => {
    const dir = await write('p/portler.yml', SERVICES);
    const named = exec(dir, 'exec', 'api', '--', 'true');
    assert.equal(named.status, 2);
    assert.match(named.stderr, /exec takes its command after "--": for a service's runtime: portler exec --service api -- \.\.\./);
    assert.match(exec(dir, 'x', 'node', '-v').stderr, /error: exec takes its command after "--": portler exec -- node -v\n/);
    assert.match(exec(dir, 'x', '--service', 'api', 'node', '-v').stderr, /portler exec --service api -- node -v\n/);
    assert.match(exec(dir, 'x', 'sh', '-c', 'echo a b').stderr, /portler exec -- sh -c 'echo a b'\n/);
    assert.match(exec(dir, 'x', 'api', '--bad', '--', 'true').stderr, /unknown flag "--bad"/);
    assert.match(exec(dir, 'x', 'node', 'app.js').stderr, /exec takes its command after "--": portler exec -- node app\.js\n/);
    assert.match(exec(dir, 'x', 'node@24', '--', 'node').stderr, /after "--": usage: portler exec \[--service <name>\] -- <command>\.\.\.\n/);
    assert.equal(exec(dir, 'exec', '--').status, 2);
    assert.equal(exec(dir, 'exec').status, 2);
    const unknown = exec(dir, 'exec', '--service', 'ap', '--', 'true');
    assert.equal(unknown.status, 2, 'a usage error');
    assert.match(unknown.stderr, /unknown service "ap".*Available services: api\./);
    assert.match(exec(dir, 'exec', '--prod', '--', 'true').stderr, /--prod does not apply to "portler exec"/);
    assert.match(exec(dir, 'run', '--service', 'api', '--', 'true').stderr, /--service does not apply to "portler run"/);
  });

  it('without a terminal, stops the whole command tree on SIGTERM, background children too', async () => {
    const dir = await write('p/portler.yml', SERVICES);
    const child = spawn(process.execPath, ['--experimental-strip-types', cli, 'exec', '--', 'sh', '-c', 'sleep 300 & echo $! > sleeper.pid; wait'], {
      cwd: dir, env, stdio: ['pipe', 'ignore', 'pipe'],
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    let sleeper = 0;
    for (let tries = 0; tries < 200 && !sleeper; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      sleeper = Number((await fs.readFile(path.join(dir, 'sleeper.pid'), 'utf8').catch(() => '')).trim());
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
});
