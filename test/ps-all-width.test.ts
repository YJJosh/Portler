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
  assert.equal(displayWidth('한글'.normalize('NFD')), 4, 'decomposed Hangul, as macOS keeps folder names');
  assert.equal(displayWidth('👩\u200d💻'), 2, 'an emoji sequence');
  assert.equal(displayWidth('👍🏽'), 2);
  assert.equal(displayWidth('❤\ufe0f'), 2, 'the emoji form of a symbol');
  assert.equal(displayWidth('🆕🆗🇨🇭'), 6, 'squared letters and a flag');
  assert.equal(displayWidth('ﾊﾟﾊﾟ'), 4, 'half-width kana with a spacing voiced mark');
  assert.equal(displayWidth('e\u0301'), 1);
  assert.equal(displayWidth('1\ufe0f\u20e3#\ufe0f\u20e3'), 4, 'keycaps');
  assert.equal(displayWidth('☝🏽✌🏿'), 4, 'skin tones on narrow symbols');
  assert.equal(displayWidth('☝'), 1);
  assert.equal(fitMiddle('0123456e\u03018901', 6), '0…8901', 'a mark stays with its letter');
  assert.equal(fitEnd('a👩\u200d💻bc', 4), 'a👩\u200d💻…');
  assert.equal(fitEnd('abc', 0), '');
});

it('lines up wide names, and cuts a long name and folder so they do not widen every row', async () => {
  const global = path.join(root, 'global');
  process.env.PORTLER_GLOBAL_DIR = global;
  // Two long folders that differ only in the part a cut drops: shown whole.
  const deep = (part: string) => path.join('p'.repeat(30), `part-${part}`, 'q'.repeat(60), 'api-server');
  const names = ['日本語', 'plain', 'x'.repeat(240), 'tab\tname', deep('a'), deep('b')];
  for (const name of names) {
    const dir = path.join(root, name);
    await fs.mkdir(dir, { recursive: true });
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
  assert.equal(rows.length, 6, run.stdout);
  // Where LAST UP starts, in columns.
  const starts = rows.map((row) => displayWidth(row.slice(0, row.search(/\d{4}-\d{2}-\d{2} /))));
  assert.deepEqual(new Set(starts).size, 1, run.stdout);
  assert.ok(Math.max(...rows.filter((line) => !line.includes('part-')).map(displayWidth)) <= 140, run.stdout);
  assert.match(run.stdout, /^x{39}… /m);
  assert.match(run.stdout, /^tab name /m, 'a tab shows as a space');
  assert.ok(run.stdout.includes(path.join(root, deep('a'))) && run.stdout.includes(path.join(root, deep('b'))), run.stdout);
  // --json keeps them whole.
  const json = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, 'ps', '--all', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PORTLER_GLOBAL_DIR: global, PORTLER_NO_UPDATE_CHECK: '1' },
  });
  assert.ok(json.stdout.includes(path.join(root, 'x'.repeat(240))));
});
