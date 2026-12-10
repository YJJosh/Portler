import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { globalPortlerDir } from '../src/ports/locations.ts';
import { isPidAlive, readPids } from '../src/process/pids.ts';
import { projectStatePath } from '../src/state/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let projectDir: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-stop-safety-')));
  await fs.mkdir(path.join(projectDir, 'home'));
  env = { ...process.env, HOME: path.join(projectDir, 'home'), PORTLER_GLOBAL_DIR: path.join(projectDir, 'global'), PORTLER_NO_UPDATE_CHECK: '1' };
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

describe('stopping safely', () => {
  it('never takes pid 1 from pids.json, which would signal every process the user owns', async () => {
    // Only read, in a folder of its own that no `down` (this file's afterEach included) ever runs in: on a Portler
    // without the check, `down --force` would send kill(-1).
    const unused = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-pid1-')));
    const file = projectStatePath(unused, 'pids.json');
    const startedAt = new Date().toISOString();
    try {
      await fs.mkdir(path.dirname(file));
      await fs.writeFile(file, JSON.stringify({ version: 1, project: unused, startedAt, services: { api: { pid: 1, command: 'x', cwd: unused, startedAt } } }));
      await assert.rejects(readPids(unused), /PID file/);
    } finally {
      await fs.rm(unused, { recursive: true, force: true });
    }
  });

  it('gives a local service 10 s after SIGTERM to shut down cleanly, as a container gets', async () => {
    // Takes 2 s to shut down: more than the 1.5 s it used to get before SIGKILL.
    await fs.writeFile(path.join(projectDir, 'portler.yml'), [
      'services:',
      '  db:',
      `    command: "trap 'sleep 2; echo clean > shutdown.txt; exit 0' TERM; : > trapped.txt; while :; do sleep 0.1; done"`,
      '',
    ].join('\n'));
    assert.equal(portler('up', '-d').status, 0);
    for (let i = 0; i < 100 && !existsSync(path.join(projectDir, 'trapped.txt')); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    const down = portler('down');
    assert.equal(down.status, 0, down.stderr);
    assert.equal(await fs.readFile(path.join(projectDir, 'shutdown.txt'), 'utf8'), 'clean\n');
  });
});

describe('up -d', () => {
  it('keeps its services when the process group of the shell that started it is killed, as an agent turn ends', async () => {
    await fs.writeFile(path.join(projectDir, 'portler.yml'), ['services:', '  api:', '    command: "while :; do sleep 0.1; done"', ''].join('\n'));
    // Its own group, which only this test started: the signal below reaches nothing else.
    const shell = spawn('/bin/sh', ['-c', '"$0" --experimental-strip-types --disable-warning=ExperimentalWarning "$1" up -d && echo hunt-up-done && sleep 30', process.execPath, cli], {
      cwd: projectDir, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exited = new Promise((resolve) => shell.once('exit', resolve));
    assert.ok(shell.pid !== undefined && shell.pid > 1);
    await new Promise<void>((resolve, reject) => {
      let output = '';
      shell.stdout!.on('data', (chunk: Buffer) => { output += String(chunk); if (output.includes('hunt-up-done')) resolve(); });
      shell.once('exit', () => reject(new Error('up -d failed')));
    });
    process.kill(-shell.pid, 'SIGTERM');
    await exited;

    const service = (await readPids(projectDir))?.services.api;
    assert.ok(service && isPidAlive(service.pid), 'the service outlives the group kill');
    const ps = portler('ps', '--json');
    assert.equal(ps.status, 0, ps.stderr);
    assert.match(ps.stdout, /"api"/);
    assert.equal(portler('down').status, 0);
    assert.equal(isPidAlive(service.pid), false);
  });
});

describe('PORTLER_GLOBAL_DIR', () => {
  it('must be absolute: relative, every project would get a registry of its own', () => {
    const previous = process.env.PORTLER_GLOBAL_DIR;
    try {
      process.env.PORTLER_GLOBAL_DIR = 'pglobal';
      assert.throws(() => globalPortlerDir(), /PORTLER_GLOBAL_DIR must be an absolute path/);
      process.env.PORTLER_GLOBAL_DIR = path.join(projectDir, 'global');
      assert.equal(globalPortlerDir(), path.join(projectDir, 'global'));
    } finally {
      if (previous === undefined) delete process.env.PORTLER_GLOBAL_DIR;
      else process.env.PORTLER_GLOBAL_DIR = previous;
    }
  });
});
