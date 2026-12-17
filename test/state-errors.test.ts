import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { describeStateError } from '../src/util/state-errors.ts';

const cli = path.resolve(import.meta.dirname, '../bin/portler.ts');
const fsError = (code: string, file: string, syscall = 'mkdir'): NodeJS.ErrnoException => Object.assign(new Error(`${code}: x, ${syscall} '${file}'`), { code, path: file, syscall });
const root = process.getuid?.() === 0;

describe('errors on the folders Portler keeps its state in', () => {
  let dir: string;
  let global: string;
  const saved = process.env.PORTLER_GLOBAL_DIR;
  before(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-state-errors-')));
    global = path.join(dir, 'global');
    process.env.PORTLER_GLOBAL_DIR = global;
  });
  after(async () => {
    process.env.PORTLER_GLOBAL_DIR = saved;
    await fs.chmod(dir, 0o755).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('says which folder could not be written and what to do', () => {
    assert.equal(
      describeStateError(fsError('EACCES', '/srv/app/.portler')),
      'cannot write the project state folder /srv/app/.portler (permission denied): Portler keeps its state there, so the project folder must be writable',
    );
    assert.equal(
      describeStateError(fsError('EROFS', '/srv/app/.portler/lifecycle.lock')),
      'cannot write the project state folder /srv/app/.portler (read-only file system for lifecycle.lock): Portler keeps its state there, so it must be writable',
    );
    assert.equal(
      describeStateError(fsError('EACCES', path.join(global, 'ports.lock'))),
      `cannot write Portler's global folder ${global} (PORTLER_GLOBAL_DIR) (permission denied for ports.lock): Portler keeps its port registry and locks there, so it must be writable; make it writable or set PORTLER_GLOBAL_DIR to a folder you can write`,
    );
    assert.equal(
      describeStateError(fsError('EACCES', '/srv/app/.portler/pids.json', 'open')),
      'cannot use the project state folder /srv/app/.portler (permission denied for pids.json): Portler reads and writes its files there; check who owns them and their permissions',
      'an open may only have read',
    );
    assert.equal(describeStateError(fsError('EACCES', path.join(global, 'runtimes', 'x', 'bin', 'tool'), 'spawn')), undefined, 'a program that could not start');
    assert.match(describeStateError(fsError('EACCES', path.join(global, 'work', 'app', '.portler', 'pids.json'), 'rename'))!, /^cannot write the project state folder .*work\/app\/\.portler /, 'a project inside the global folder');
    assert.equal(describeStateError(fsError('EACCES', '/srv/app/data.txt')), undefined, 'not a folder Portler keeps state in');
    assert.equal(describeStateError(fsError('ENOENT', '/srv/app/.portler/state.json')), undefined);
    assert.equal(describeStateError(new Error('plain')), undefined);
  });

  it('says that a path is too long, and by how much, in bytes', () => {
    assert.match(describeStateError(fsError('ENAMETOOLONG', `/srv/${'é'.repeat(150)}/.portler`))!, /a name in it has 300 bytes/);
    const long = `/srv${`/${'a'.repeat(203)}`.repeat(20)}`;
    assert.match(
      describeStateError(fsError('ENAMETOOLONG', `${long}/.portler/lifecycle.lock`))!,
      /^the project path \/srv\/a+…a+ is too long: Portler's file \.portler\/lifecycle\.lock in it would have a path of 4108 bytes, and (Linux allows 4095|macOS allows 1023); move the project to a shorter path$/,
    );
    assert.match(describeStateError(fsError('ENAMETOOLONG', `/srv/${'n'.repeat(300)}/.portler`))!, /a name in it has 300 bytes, and \w+ allows 255/);
    assert.match(describeStateError(fsError('ENAMETOOLONG', path.join(global, 'runs', 'x')))!, /^the path of Portler's global folder .* \(PORTLER_GLOBAL_DIR\) is too long: .*; set PORTLER_GLOBAL_DIR to a shorter path$/);
  });

  it('lists no project in ps --all whose up failed on its state folder', { skip: root && 'root may write a read-only folder' }, async () => {
    const project = path.join(dir, 'app');
    await fs.mkdir(project);
    await fs.writeFile(path.join(project, 'portler.yml'), 'services:\n  w:\n    command: exec sleep 300\n    healthcheck: none\n');
    await fs.chmod(project, 0o555);
    const env = { ...process.env, PORTLER_GLOBAL_DIR: global, PORTLER_NO_UPDATE_CHECK: '1' };
    const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args], { cwd: project, env, encoding: 'utf8' });
    try {
      const up = run('up', '-d');
      assert.equal(up.status, 1, up.stderr);
      assert.equal(up.stderr, `[portler] error: cannot write the project state folder ${path.join(project, '.portler')} (permission denied): Portler keeps its state there, so the project folder must be writable\n`);
      assert.match(run('ps', '--all').stdout + run('ps', '--all').stderr, /no projects known on this machine yet/);
    } finally {
      await fs.chmod(project, 0o755);
    }
    // The project folder is fine now, but the global folder takes no port lock; only its projects/ could be written.
    await fs.mkdir(path.join(global, 'projects'), { recursive: true });
    await fs.chmod(global, 0o555);
    try {
      const up = run('up', '-d');
      assert.equal(up.status, 1, up.stderr);
      assert.match(up.stderr, /^\[portler\] error: cannot write Portler's global folder .* \(permission denied for ports\.lock\)/);
      assert.deepEqual(await fs.readdir(path.join(global, 'projects')), []);
    } finally {
      await fs.chmod(global, 0o755);
    }
  });
});
