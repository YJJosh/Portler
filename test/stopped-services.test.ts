import './own-global-dir.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';
import { forgetStopped, rememberStopped, stoppedServices } from '../src/process/index.ts';
import type { PidServiceInfo } from '../src/types/index.ts';

let root: string;
let dir: string;
const entry = (command: string): PidServiceInfo => ({ pid: 4242, command, cwd: dir, startedAt: '' });
const names = async (projectDir = dir) => Object.keys(await stoppedServices(projectDir, null, null));

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-stopped-')));
  dir = path.join(root, 'project');
  await fs.mkdir(path.join(dir, '.portler'), { recursive: true });
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

it('keeps what several restarts stopped, until each service runs again', async () => {
  await rememberStopped(dir, { api: entry('old') });
  await rememberStopped(dir, { api: entry('new'), db: entry('db') });
  assert.deepEqual(Object.entries(await stoppedServices(dir, null, null)).map(([name, info]) => [name, info.command]), [['api', 'new'], ['db', 'db']]);
  // pids.json knows better what it has an entry of.
  assert.deepEqual(Object.keys(await stoppedServices(dir, { version: 1, project: dir, startedAt: '', services: { api: entry('live') } }, null)), ['db']);
  await forgetStopped(dir, ['api', 'proxy']);
  assert.deepEqual(await names(), ['db']);
  await forgetStopped(dir);
  assert.deepEqual(await fs.readdir(path.join(dir, '.portler')), []);
  await forgetStopped(dir, ['api']);
});

it('does not use the record of another folder, or a broken one', async () => {
  await rememberStopped(dir, { api: entry('api') });
  const copy = path.join(root, 'copy');
  await fs.cp(dir, copy, { recursive: true });
  assert.deepEqual(await names(copy), []);
  await fs.writeFile(path.join(dir, '.portler', 'stopped.json'), '{');
  assert.deepEqual(await names(), []);
  await rememberStopped(dir, { api: entry('api') });
  assert.deepEqual(await names(), ['api']);
});

it('writes only into the project\'s own .portler', async (context) => {
  const said: string[] = [];
  context.mock.method(process.stderr, 'write', (text: string) => said.push(text) > 0);
  const elsewhere = path.join(root, 'elsewhere');
  await fs.mkdir(elsewhere);
  await fs.rmdir(path.join(dir, '.portler'));
  await rememberStopped(dir, { api: entry('api') });
  await forgetStopped(dir, ['api']);
  assert.deepEqual(await fs.readdir(dir), []);
  await fs.symlink(elsewhere, path.join(dir, '.portler'));
  await rememberStopped(dir, { api: entry('api') });
  assert.deepEqual(await fs.readdir(elsewhere), []);
  assert.match(said[1]!, /could not record what restart stops: .*symbolic link/);
  await fs.writeFile(path.join(elsewhere, 'stopped.json'), JSON.stringify({ version: 1, project: dir, startedAt: '', services: { api: entry('api'), db: entry('db') } }));
  await forgetStopped(dir);
  await forgetStopped(dir, ['api']);
  assert.match(await fs.readFile(path.join(elsewhere, 'stopped.json'), 'utf8'), /"api".*"db"/);
  assert.equal(said.length, 4, said.join(''));
});
