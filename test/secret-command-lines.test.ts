import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { resolveShellCommand } from '../src/env/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let projectDir: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-secret-lines-')));
  const home = path.join(projectDir, 'home');
  await fs.mkdir(home);
  env = { ...process.env, HOME: home, PORTLER_GLOBAL_DIR: path.join(projectDir, 'global'), PORTLER_NO_UPDATE_CHECK: '1' };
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

const read = (name: string) => fs.readFile(path.join(projectDir, name), 'utf8');
// What `ps` shows every local user for this shell, and what the shell expanded.
const probe = (name: string) => `ps -o args= -p $$ > ${name}-args.txt; echo "\${db.dsn} \${db.port}" > ${name}-value.txt`;

describe('a secret read by a reference in a shell command', () => {
  it('stays off the command line of setup steps, tasks and command healthchecks, and still reaches the command', async () => {
    await fs.writeFile(path.join(projectDir, 'portler.yml'), [
      'setup:',
      `  - {run: '${probe('setup')}', always: true}`,
      'tasks:',
      `  task: '${probe('task')}'`,
      `  quoted: "echo '[\${db.dsn}]' > quoted.txt"`,
      'services:',
      '  db:',
      '    command: exec sleep 30',
      '    port: 5432',
      '    healthcheck: none',
      '    env: {DB_PASSWORD: {default: hunter2pw, secret: true}}',
      '    exports: {dsn: "postgres://u:${env.DB_PASSWORD}@${self.address}/app"}',
      '  api:',
      '    command: exec sleep 30',
      '    depends_on: [db]',
      `    healthcheck: {type: command, command: '${probe('health')}'}`,
      '',
    ].join('\n'));
    const up = portler('up', '-d');
    assert.equal(up.status, 0, up.stderr);
    assert.equal(portler('run', 'task').status, 0);
    assert.equal(portler('run', 'quoted').status, 0);
    assert.match(await read('quoted.txt'), /^\[postgres:\/\/u:hunter2pw@[^ ]+\/app\]\n$/, 'inside single quotes too');

    for (const name of ['setup', 'task', 'health']) {
      const args = await read(`${name}-args.txt`);
      assert.doesNotMatch(args, /hunter2pw/, `${name}: ${args}`);
      assert.match(args, /\$\{PORTLER_REF_1\} \d+/, `${name}: a reference without a secret stays as text`);
      assert.match(await read(`${name}-value.txt`), /^postgres:\/\/u:hunter2pw@[^ ]+\/app \d+\n$/, name);
    }
  });

  it('leaves the text of a command alone when no reference reads a secret', () => {
    const assignments = { db: { name: 'db', port: 5432, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', url: 'http://localhost:5432' } };
    assert.deepEqual(resolveShellCommand('psql -p ${db.port}', assignments), { command: 'psql -p 5432', env: {} });
  });
});

describe('secret: false', () => {
  it('unmasks only a value portler.yml gives, not one from the shell or a use_env file', async () => {
    await fs.writeFile(path.join(projectDir, '.env'), 'API_TOKEN=fromfile\n');
    await fs.writeFile(path.join(projectDir, 'portler.yml'), [
      'use_env: .env',
      'services:',
      '  api:',
      '    command: x',
      '    env:',
      '      DB_PASSWORD: {secret: false}',
      '      API_TOKEN: {default: devtoken, secret: false}',
      '      PUBLIC_TOKEN: {value: shown, secret: false}',
      '      URL: {secret: false}',
      '    exports: {pub: "${env.PUBLIC_TOKEN}"}',
      '  web:',
      '    command: x',
      '    env: {PUB: "${api.pub}"}',
      '',
    ].join('\n'));
    env.DB_PASSWORD = 'fromshell';
    env.PUBLIC_TOKEN = 'shadowed';
    env.URL = 'postgres://u:pw@db/app';
    const shown = portler('env', 'api');
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /^DB_PASSWORD="\*\*\*"$/m);
    assert.match(shown.stdout, /^API_TOKEN="\*\*\*"$/m);
    assert.match(shown.stdout, /^PUBLIC_TOKEN=shown$/m, "portler.yml's value wins in development, and so does its secret: false");
    assert.doesNotMatch(shown.stdout, /fromshell|fromfile|u:pw@/);
    assert.match(portler('env', 'web').stdout, /^PUB=shown$/m, 'also read through an export');
  });
});
