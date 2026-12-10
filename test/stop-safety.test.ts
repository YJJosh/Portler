import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { globalPortlerDir } from '../src/ports/locations.ts';
import { readPids } from '../src/process/pids.ts';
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
    // Only read, and removed at once: never let a `down` see this file, also not on a Portler without the check,
    // where `down --force` would send kill(-1).
    const file = projectStatePath(projectDir, 'pids.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const startedAt = new Date().toISOString();
    try {
      await fs.writeFile(file, JSON.stringify({ version: 1, project: projectDir, startedAt, services: { api: { pid: 1, command: 'x', cwd: projectDir, startedAt } } }));
      await assert.rejects(readPids(projectDir), /PID file/);
    } finally {
      await fs.rm(file, { force: true });
    }
  });

  it('gives a local service 10 s after SIGTERM to shut down cleanly, as a container gets', async () => {
    // Takes 2 s to shut down: more than the 1.5 s it used to get before SIGKILL.
    await fs.writeFile(path.join(projectDir, 'portler.yml'), [
      'services:',
      '  db:',
      `    command: "trap 'sleep 2; echo clean > shutdown.txt; exit 0' TERM; while :; do sleep 0.1; done"`,
      '',
    ].join('\n'));
    assert.equal(portler('up', '-d').status, 0);
    const down = portler('down');
    assert.equal(down.status, 0, down.stderr);
    assert.equal(await fs.readFile(path.join(projectDir, 'shutdown.txt'), 'utf8'), 'clean\n');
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
