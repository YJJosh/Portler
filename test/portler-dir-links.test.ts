/** A cloned repository can ship `.portler`, or entries in it, as symbolic links. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { main } from '../src/cli/index.ts';
import { assertUsablePortlerDir, portlerDir, runtimeEnvPath, writeRuntimeEnv } from '../src/state/index.ts';
import { withDirLock } from '../src/util/lock.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const CONFIG = ['services:', '  web:', '    image: nginx:alpine', '    port: 80'].join('\n');

let root: string;
let projectDir: string;
let previousCwd: string;
let previousGlobalDir: string | undefined;

beforeEach(async () => {
  previousCwd = process.cwd();
  previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-links-')));
  projectDir = path.join(root, 'project');
  await fs.mkdir(projectDir);
  await fs.writeFile(path.join(projectDir, 'portler.yml'), CONFIG, 'utf8');
  // Not under root: a test links .portler to root itself.
  process.env.PORTLER_GLOBAL_DIR = path.join(await fs.realpath(os.tmpdir()), `portler-test-links-global-${path.basename(root)}`);
  process.chdir(projectDir);
});

afterEach(async () => {
  process.chdir(previousCwd);
  if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(path.join(await fs.realpath(os.tmpdir()), `portler-test-links-global-${path.basename(root)}`), { recursive: true, force: true });
});

async function silenced<T>(fn: () => Promise<T>): Promise<T> {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    return await fn();
  } finally {
    process.stdout.write = write;
  }
}

describe('symbolic links in .portler/', () => {
  it('k8s render refuses a linked .portler instead of replacing ../k8s', async () => {
    const userFile = path.join(root, 'k8s', 'overlays', 'kustomization.yml');
    await fs.mkdir(path.dirname(userFile), { recursive: true });
    await fs.writeFile(userFile, 'kind: Kustomization\n');
    await fs.symlink('..', portlerDir(projectDir));

    await assert.rejects(silenced(() => main(['k8s', 'render'])), /\.portler" is a symbolic link[\s\S]*replace the link with that folder/);
    assert.equal(await fs.readFile(userFile, 'utf8'), 'kind: Kustomization\n');
    await assert.rejects(fs.access(path.join(root, 'state.json')));
  });

  it('env refuses a linked runtime.env and leaves its target as it was', async () => {
    const target = path.join(root, 'zshrc');
    await fs.writeFile(target, 'export PATH=$HOME/bin:$PATH\n', { mode: 0o644 });
    await fs.mkdir(portlerDir(projectDir));
    await fs.symlink(target, runtimeEnvPath(projectDir));

    await assert.rejects(silenced(() => main(['env'])), /runtime\.env" is a symbolic link/);
    assert.equal(await fs.readFile(target, 'utf8'), 'export PATH=$HOME/bin:$PATH\n');
    assert.equal((await fs.stat(target)).mode & 0o777, 0o644);
  });

  it('finds links in nested folders, and accepts a plain or missing .portler', async () => {
    await assertUsablePortlerDir(projectDir);
    await fs.mkdir(path.join(portlerDir(projectDir), 'logs'), { recursive: true });
    await fs.writeFile(path.join(portlerDir(projectDir), 'logs', 'web.log'), '');
    await assertUsablePortlerDir(projectDir);

    await fs.symlink(root, path.join(portlerDir(projectDir), 'logs', 'other'));
    await assert.rejects(assertUsablePortlerDir(projectDir), /logs\/other" is a symbolic link/);
  });

  it('writeRuntimeEnv replaces a link at runtime.env, never writing its target', async () => {
    const target = path.join(root, 'decoy');
    await fs.writeFile(target, 'keep\n');
    await fs.mkdir(portlerDir(projectDir));
    await fs.symlink(target, runtimeEnvPath(projectDir));

    await writeRuntimeEnv(projectDir, { TOKEN: 'x' });
    assert.equal(await fs.readFile(target, 'utf8'), 'keep\n');
    assert.equal((await fs.lstat(runtimeEnvPath(projectDir))).isFile(), true);
  });

  it('a dangling link at a lock path fails fast instead of spinning', async () => {
    const lockDir = path.join(root, 'held.lock');
    await fs.symlink('does-not-exist', lockDir);
    const started = Date.now();
    await assert.rejects(
      withDirLock(lockDir, { staleMs: 30_000, waitMs: 60_000, description: 'test', signal: AbortSignal.timeout(5_000) }, async () => {}),
      /is a symbolic link, not a Portler lock/,
    );
    assert.ok(Date.now() - started < 5_000);

    await fs.rm(lockDir);
    await fs.symlink('held.lock', lockDir);
    await assert.rejects(
      withDirLock(lockDir, { staleMs: 30_000, waitMs: 60_000, description: 'test', signal: AbortSignal.timeout(5_000) }, async () => {}),
      /is a symbolic link, not a Portler lock/,
      'a link to itself, which stat cannot follow',
    );
  });

  it('a lock taken and released meanwhile is not an error', async () => {
    const lock = path.join(portlerDir(projectDir), 'project.lock');
    let running = true;
    const churn = (async () => {
      while (running) {
        await withDirLock(lock, { staleMs: 30_000, waitMs: 5_000, description: 'test' }, async () => {});
      }
    })();
    try {
      for (let i = 0; i < 300; i += 1) await assertUsablePortlerDir(projectDir);
    } finally {
      running = false;
      await churn;
    }
  });

  it('leaves alone commands that do not use .portler', async () => {
    await fs.mkdir(path.join(portlerDir(projectDir), 'build', 'bin'), { recursive: true });
    await fs.symlink('../lib/npm.js', path.join(portlerDir(projectDir), 'build', 'bin', 'npm'));
    await assert.rejects(silenced(() => main(['ports'])), /npm" is a symbolic link/);
    await silenced(() => main(['clean', '--global']));
    await silenced(() => main(['check']));
    await silenced(() => main(['compose', 'render']));
    await silenced(() => main(['k8s', 'render', '--prod']));
  });
});

describe('a folder whose .portler is the global folder', () => {
  function portlerCli(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) {
    return spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args], { cwd, env, encoding: 'utf8' });
  }

  it('is no project: clean in the home folder leaves ~/.portler alone, with or without portler.yml', async () => {
    const home = path.join(root, 'home');
    const secret = path.join(home, '.portler', 'secrets', 'shop-abc', 'DB_PASSWORD');
    await fs.mkdir(path.dirname(secret), { recursive: true });
    await fs.writeFile(secret, 'keep\n');
    await fs.writeFile(path.join(home, '.portler', 'ports.json'), '{"version":1,"ports":{}}\n');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PORTLER_NO_UPDATE_CHECK: '1' };
    delete env.PORTLER_GLOBAL_DIR;

    for (const withConfig of [false, true]) {
      if (withConfig) await fs.writeFile(path.join(home, 'portler.yml'), CONFIG);
      for (const args of [['clean'], ['clean', '--force'], ['up', '-d'], ['env'], ['k8s', 'render'], ['init']]) {
        const result = portlerCli(home, env, ...args);
        assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.stdout}`);
        assert.match(result.stderr, /is, or holds, Portler's global folder/, args.join(' '));
      }
      assert.equal(await fs.readFile(secret, 'utf8'), 'keep\n');
    }
    assert.equal(portlerCli(home, env, 'clean', '--global').status, 0, 'the global registry can still be pruned from there');
    assert.equal(portlerCli(home, env, 'ps').status, 0, 'ps and down stay usable, to stop what an older Portler started there');
    assert.equal(portlerCli(home, env, 'down').status, 0);
    assert.equal(await fs.readFile(secret, 'utf8'), 'keep\n');

    // PORTLER_GLOBAL_DIR elsewhere does not make the default ~/.portler fair game.
    const other: NodeJS.ProcessEnv = { ...env, PORTLER_GLOBAL_DIR: path.join(root, 'elsewhere') };
    const result = portlerCli(home, other, 'clean', '--force');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /is, or holds, Portler's global folder/);
    assert.equal(await fs.readFile(secret, 'utf8'), 'keep\n');

    // Somebody's global folder, not the one this run uses: `sudo` (HOME=/root), or PORTLER_GLOBAL_DIR set elsewhere.
    await fs.writeFile(path.join(home, 'app.yml'), CONFIG);
    const sudo: NodeJS.ProcessEnv = { ...env, HOME: path.join(root, 'root-home') };
    for (const [runEnv, args] of [[sudo, ['clean', '--force']], [sudo, ['up', '-d']], [env, ['clean', '-f', 'app.yml']], [other, ['clean', '-f', 'app.yml']]] as const) {
      const refused = portlerCli(home, runEnv, ...args);
      assert.notEqual(refused.status, 0, `${args.join(' ')}: ${refused.stdout}`);
      assert.match(refused.stderr, /is, or holds, Portler's global folder/, args.join(' '));
    }
    // `down` and `ps` there leave only their `.gitignore` of `*`.
    assert.deepEqual((await fs.readdir(path.join(home, '.portler'))).sort(), ['.gitignore', 'ports.json', 'secrets']);
    assert.equal(await fs.readFile(secret, 'utf8'), 'keep\n');

    // A cloned repository can plant a global name to get past the link check of `down`, `ps` and `logs`.
    const planted = path.join(root, 'planted');
    await fs.mkdir(path.join(planted, '.portler', 'logs'), { recursive: true });
    await fs.writeFile(path.join(planted, 'portler.yml'), CONFIG);
    await fs.writeFile(path.join(planted, '.portler', 'config.yml'), '');
    await fs.symlink(secret, path.join(planted, '.portler', 'logs', 'web.log'));
    for (const args of [['logs', 'web'], ['down'], ['ps']]) {
      const linked = portlerCli(planted, env, ...args);
      assert.notEqual(linked.status, 0, args.join(' '));
      assert.match(linked.stderr, /web\.log" is a symbolic link/, args.join(' '));
      assert.doesNotMatch(linked.stdout, /keep/);
    }

    const typo = portlerCli(home, env, 'stauts');
    assert.equal(typo.status, 2, 'a typo is a usage error there too');
    assert.match(typo.stderr, /unknown command "stauts"/);

    // A cloned project whose .portler links to ~/.portler: the link is what to remove.
    const project = path.join(root, 'cloned');
    await fs.mkdir(project);
    await fs.writeFile(path.join(project, 'portler.yml'), CONFIG);
    await fs.symlink(path.join(home, '.portler'), path.join(project, '.portler'));
    for (const args of [['clean'], ['down']]) {
      const linked = portlerCli(project, env, ...args);
      assert.notEqual(linked.status, 0);
      assert.match(linked.stderr, /\.portler" is a symbolic link/, args.join(' '));
    }
    assert.equal(await fs.readFile(secret, 'utf8'), 'keep\n');
  });

  it('is refused also when PORTLER_GLOBAL_DIR names it, by its own spelling or through a link', async () => {
    process.env.PORTLER_GLOBAL_DIR = portlerDir(projectDir);
    await assert.rejects(assertUsablePortlerDir(projectDir), /is, or holds, Portler's global folder/, 'before the folder exists');
    await fs.mkdir(portlerDir(projectDir));
    await assert.rejects(assertUsablePortlerDir(projectDir), /is, or holds, Portler's global folder/);
    await fs.symlink(projectDir, path.join(root, 'linked'));
    process.env.PORTLER_GLOBAL_DIR = path.join(root, 'linked', '.portler');
    await assert.rejects(assertUsablePortlerDir(projectDir), /is, or holds, Portler's global folder/);
    process.env.PORTLER_GLOBAL_DIR = path.join(portlerDir(projectDir), 'nested', 'global');
    await assert.rejects(assertUsablePortlerDir(projectDir), /holds, Portler's global folder/, 'inside it: clean removes all of .portler');
    process.env.PORTLER_GLOBAL_DIR = path.join(root, 'dangling');
    await fs.symlink(portlerDir(projectDir), process.env.PORTLER_GLOBAL_DIR);
    await fs.rm(portlerDir(projectDir), { recursive: true });
    await assert.rejects(assertUsablePortlerDir(projectDir), /is, or holds, Portler's global folder/, 'a dangling link to where it will be');
    if (process.platform === 'darwin') {
      process.env.PORTLER_GLOBAL_DIR = path.join(projectDir, '.PORTLER');
      await assert.rejects(assertUsablePortlerDir(projectDir), /is, or holds, Portler's global folder/, 'another case, before it exists');
    }
    process.env.PORTLER_GLOBAL_DIR = path.join(root, 'global');
    await assertUsablePortlerDir(projectDir);
  });
});

describe('portler clean', () => {
  it("removes only Portler's own entries from .portler, and keeps the folder for anything else in it", async () => {
    const dir = portlerDir(projectDir);
    for (const folder of ['logs', 'k8s', 'build', 'project.lock', 'lifecycle.lock.takeover', 'notes']) await fs.mkdir(path.join(dir, folder), { recursive: true });
    for (const file of ['state.json', 'runtime.env', 'setup.json', '.state.json.123.abc.tmp', 'notes/todo.txt', 'mine.txt', 'state.json.bak']) await fs.writeFile(path.join(dir, file), 'x');
    await silenced(() => main(['clean']));
    assert.deepEqual((await fs.readdir(dir)).sort(), ['mine.txt', 'notes', 'state.json.bak']);
    assert.equal(await fs.readFile(path.join(dir, 'notes', 'todo.txt'), 'utf8'), 'x');

    await fs.rm(path.join(dir, 'mine.txt'));
    await fs.rm(path.join(dir, 'state.json.bak'));
    await fs.rm(path.join(dir, 'notes'), { recursive: true });
    await fs.writeFile(path.join(dir, 'pids.json'), '{"version":1,"project":"x","services":{}}');
    await silenced(() => main(['clean', '--force']));
    await assert.rejects(fs.access(dir), 'with only its own entries in it, .portler goes too');
  });
});

describe('portler init', () => {
  it('refuses when portler.yaml exists', async () => {
    await fs.rm(path.join(projectDir, 'portler.yml'));
    await fs.writeFile(path.join(projectDir, 'portler.yaml'), CONFIG);
    await assert.rejects(main(['init']), /portler\.yaml already exists/);
    await assert.rejects(fs.access(path.join(projectDir, 'portler.yml')));
  });

  it('refuses a dangling portler.yaml link', async () => {
    await fs.rm(path.join(projectDir, 'portler.yml'));
    await fs.symlink(path.join(root, 'later.yaml'), path.join(projectDir, 'portler.yaml'));
    await assert.rejects(main(['init']), /portler\.yaml already exists \(as a link\)/);
    await assert.rejects(fs.access(path.join(projectDir, 'portler.yml')));
  });

  it('does not create a file through a dangling portler.yml link', async () => {
    await fs.rm(path.join(projectDir, 'portler.yml'));
    const target = path.join(root, 'created-by-init');
    await fs.symlink(target, path.join(projectDir, 'portler.yml'));
    await assert.rejects(silenced(() => main(['init'])), /portler\.yml already exists/);
    await assert.rejects(fs.access(target));
  });
});
