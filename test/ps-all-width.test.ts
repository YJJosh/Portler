/** `ps --all` with names and folders that are long, or that a terminal shows two columns wide. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';
import { recordKnownProject } from '../src/cli/known-projects.ts';
import { displayWidth, fitEnd, fitMiddle, padToWidth } from '../src/util/text-width.ts';

const cli = path.resolve(import.meta.dirname, '../bin/portler.ts');
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-width-')));
const previous = process.env.PORTLER_GLOBAL_DIR;
after(async () => {
  process.env.PORTLER_GLOBAL_DIR = previous;
  await fs.rm(root, { recursive: true, force: true });
});

it('measures, pads and cuts text by the columns a terminal gives it', () => {
  assert.equal(displayWidth('日本語'), 6);
  assert.equal(displayWidth('ｱ'), 1, 'half-width katakana');
  assert.equal(displayWidth('e\u0301'), 1, 'a combining mark takes no column');
  assert.equal(displayWidth('🚀x'), 3);
  assert.equal(padToWidth('日本', 6), '日本  ');
  assert.equal(fitEnd('abcdefgh', 5), 'abcd…');
  assert.equal(fitEnd('日本語です', 7), '日本語…');
  assert.equal(fitEnd('short', 10), 'short');
  assert.equal(fitMiddle('/home/me/a/very/long/path/app', 16), '/home…g/path/app');
  assert.ok(displayWidth(fitMiddle('/x/日本語/日本語/日本語/end', 15)) <= 15);
});

it('lines up wide names, and cuts a long name and folder so they do not widen every row', async () => {
  const global = path.join(root, 'global');
  process.env.PORTLER_GLOBAL_DIR = global;
  const names = ['日本語', 'plain', 'x'.repeat(240)];
  for (const name of names) {
    const dir = path.join(root, name);
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'portler.yml'), 'services:\n  w:\n    command: exec sleep 300\n');
    await recordKnownProject(dir, path.join(dir, 'portler.yml'));
  }
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, 'ps', '--all'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PORTLER_GLOBAL_DIR: global, PORTLER_NO_UPDATE_CHECK: '1', TZ: 'UTC' },
  });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trimEnd().split('\n');
  const rows = lines.filter((line) => /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(line));
  assert.equal(rows.length, 3, run.stdout);
  // Where LAST UP starts, in columns.
  const starts = rows.map((row) => displayWidth(row.slice(0, row.search(/\d{4}-\d{2}-\d{2} /))));
  assert.deepEqual(new Set(starts).size, 1, run.stdout);
  assert.ok(Math.max(...lines.map(displayWidth)) <= 140, run.stdout);
  assert.match(run.stdout, /^x{39}… /m);
  // --json keeps them whole.
  const json = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, 'ps', '--all', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PORTLER_GLOBAL_DIR: global, PORTLER_NO_UPDATE_CHECK: '1' },
  });
  assert.ok(json.stdout.includes(path.join(root, 'x'.repeat(240))));
});
