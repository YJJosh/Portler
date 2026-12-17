import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findInteractive, interactiveArgs, INTERACTIVE_PORTLER_ENV, runInteractive } from '../src/cli/interactive.ts';
import { UsageError } from '../src/cli/args.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let root: string;

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-interactive-')));
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

// runInteractive checks for a terminal; these tests pretend to have one.
async function withTerminal<T>(pathValue: string, run: () => Promise<T>): Promise<T> {
  const saved = { path: process.env.PATH, stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
  process.env.PATH = pathValue;
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try {
    return await run();
  } finally {
    process.env.PATH = saved.path;
    Object.defineProperty(process.stdin, 'isTTY', { value: saved.stdin, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: saved.stdout, configurable: true });
  }
}

describe('-i', () => {
  it('asks for the app only as "portler -i" and "portler up -i", and leaves every other command line alone', () => {
    assert.deepEqual(interactiveArgs(['-i']), []);
    assert.deepEqual(interactiveArgs(['--interactive']), []);
    assert.deepEqual(interactiveArgs(['up', '-i']), ['up']);
    assert.deepEqual(interactiveArgs(['up', '--interactive']), ['up']);
    for (const args of [['up', '-d'], ['ps', '-a'], ['run', 'web', '--', 'grep', '-i', 'x'], ['up', '-i', '--help'], ['-i', '-h'], []]) {
      assert.equal(interactiveArgs(args), undefined, args.join(' '));
    }
    assert.throws(() => interactiveArgs(['-i', 'up']), UsageError);
    assert.throws(() => interactiveArgs(['up', '-i', 'db']), UsageError);
    assert.throws(() => interactiveArgs(['up', '-d', '-i']), UsageError);
  });

  it('refuses without a terminal, exits 2 and reads no input', () => {
    for (const args of [['-i'], ['up', '-i']]) {
      const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], { cwd: root, encoding: 'utf8', input: 'y\n', timeout: 10_000 });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /-i needs a terminal/);
      assert.equal(result.stdout, '');
    }
  });

  it('prints the help of up for "portler up -i --help"', () => {
    const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    const help = run('up', '-i', '--help');
    assert.equal(help.status, 0, help.stderr);
    assert.equal(help.stdout, run('up', '--help').stdout);
    assert.equal(run('-i', '--help').status, 0);
  });

  it('keeps "-i" an unknown flag for other commands', () => {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'ps', '-i'], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /unknown flag "-i"/);
  });

  it('finds portler-interactive only as an executable file in an absolute PATH folder', async () => {
    const [relative, plain, app] = ['relative', 'plain', 'app'].map((name) => path.join(root, name));
    for (const dir of [relative!, plain!, app!]) await fs.mkdir(dir);
    await fs.writeFile(path.join(relative!, 'portler-interactive'), '#!/bin/sh\n', { mode: 0o755 });
    await fs.writeFile(path.join(plain!, 'portler-interactive'), '#!/bin/sh\n', { mode: 0o644 });
    await fs.writeFile(path.join(app!, 'portler-interactive'), '#!/bin/sh\n', { mode: 0o755 });
    const relativeEntry = path.relative(process.cwd(), relative!);
    assert.equal(findInteractive([relativeEntry, plain, app].join(path.delimiter)), path.join(app!, 'portler-interactive'));
    assert.equal(findInteractive([relativeEntry, plain].join(path.delimiter)), undefined);
  });

  it('runs the app with its arguments and this Portler, and returns its exit code', async () => {
    const dir = path.join(root, 'run');
    const out = path.join(root, 'run.txt');
    await fs.mkdir(dir);
    await fs.writeFile(
      path.join(dir, 'portler-interactive'),
      `#!/bin/sh\nprintf '%s\\n%s\\n' "$*" "$${INTERACTIVE_PORTLER_ENV}" > ${JSON.stringify(out)}\nexit 7\n`,
      { mode: 0o755 },
    );
    assert.equal(await withTerminal(`${dir}${path.delimiter}${process.env.PATH}`, () => runInteractive(['up'])), 7);
    const [args, portler] = (await fs.readFile(out, 'utf8')).split('\n');
    assert.equal(args, 'up');
    const command = JSON.parse(portler!) as string[];
    assert.equal(command[0], process.execPath);
    assert.ok(command.includes(cli), portler);
  });

  it('says how to install the app when it is not on PATH', async () => {
    await assert.rejects(
      withTerminal(path.join(root, 'empty'), () => runInteractive([])),
      /needs the portler-interactive package.*npm install -g portler-interactive/,
    );
  });
});
