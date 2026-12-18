import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJson, readSnapshot, runnerFromEnv, type Runner } from '../src/portler.ts';

const bin = fileURLToPath(new URL('../bin/portler-interactive.ts', import.meta.url));
let dir: string;

function app(args: string[], input = ''): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, ['--experimental-strip-types', bin, ...args], { encoding: 'utf8', input, timeout: 10_000 });
}

// A `portler` that answers `ps --all --json` and `volumes --all --json` as FAKE_PS and FAKE_VOLUMES say: "<code>:<stdout>",
// "<code>:error <message>" for an error line, or "<code>:stderr <text>" for stderr as given.
const FAKE = `#!/usr/bin/env node
const [code, ...out] = (process.argv[2] === 'ps' ? process.env.FAKE_PS : process.env.FAKE_VOLUMES).split(':');
const text = out.join(':');
if (text.startsWith('error ')) console.error('[portler] error: ' + text.slice(6));
else if (text.startsWith('stderr ')) process.stderr.write(text.slice(7));
else process.stdout.write(text);
process.exit(Number(code));
`;

function fake(ps: string, volumes: string): Runner {
  process.env.FAKE_PS = ps;
  process.env.FAKE_VOLUMES = volumes;
  return { file: path.join(dir, 'portler'), args: [] };
}

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-interactive-cli-'));
  await fs.writeFile(path.join(dir, 'portler'), FAKE, { mode: 0o755 });
});

after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('portler-interactive without a terminal', () => {
  it('refuses at once, with exit 2 and a line that says what to use instead', () => {
    for (const args of [[], ['up']]) {
      const result = app(args, 'y\n');
      assert.equal(result.status, 2, String(result.stderr));
      assert.match(String(result.stderr), /needs a terminal.*portler ps --all --json/);
      assert.equal(result.stdout, '');
    }
  });

  it('prints help and its version, and refuses unknown arguments', () => {
    assert.match(String(app(['--help']).stdout), /portler-interactive up/);
    const version = JSON.parse(spawnSync('cat', [fileURLToPath(new URL('../package.json', import.meta.url))], { encoding: 'utf8' }).stdout).version;
    assert.equal(String(app(['--version']).stdout).trim(), version);
    assert.equal(app(['down']).status, 2);
    assert.equal(app(['up', 'db']).status, 2);
  });
});

describe('running portler', () => {
  it('runs the Portler that portler -i names, a command, or portler on PATH', () => {
    assert.deepEqual(runnerFromEnv({ PORTLER_INTERACTIVE_PORTLER: '["/usr/bin/node","/x/portler.js"]' }), { file: '/usr/bin/node', args: ['/x/portler.js'] });
    assert.deepEqual(runnerFromEnv({ PORTLER_INTERACTIVE_PORTLER: 'devportler' }), { file: 'devportler', args: [] });
    assert.deepEqual(runnerFromEnv({ PORTLER_INTERACTIVE_PORTLER: '[1]' }), { file: 'portler', args: [] });
    assert.deepEqual(runnerFromEnv({}), { file: 'portler', args: [] });
  });

  it('reads JSON on exit 0, and on exit 3 as a partial list', async () => {
    const runner = fake('3:{"projects":[],"problems":[]}', '0:{}');
    assert.deepEqual(await readJson(runner, ['ps', '--all', '--json'], dir), { value: { projects: [], problems: [] }, partial: true });
  });

  it('says a Portler without --all is too old', async () => {
    const runner = fake('2:error unknown flag "--all" (did you mean "--tail"?).', '0:{}');
    await assert.rejects(readJson(runner, ['ps', '--all', '--json'], dir), /this Portler has no "ps --all"; the app needs a newer Portler/);
  });

  it('shows the error, not the advice Portler prints under it or a line after it', async () => {
    const shown = (stderr: string) => readJson(fake(`1:stderr ${stderr}`, '0:{}'), ['ps', '--all', '--json'], dir).then(() => assert.fail('read'), (error: Error) => error.message);
    assert.equal(await shown('[portler] error: unknown key "proxi"\n  If that is not a typo, update.\n  Or open an issue.\n'), 'portler ps --all --json: unknown key "proxi"');
    assert.equal(await shown('[portler] warning: a\n[portler] error: b\n  advice\n[portler] c\n'), 'portler ps --all --json: b');
    // Without an error line: the last line at the margin, also when the first line is indented.
    assert.equal(await shown('  advice of nothing\nnode: bad option\n  more\n'), 'portler ps --all --json: node: bad option');
  });

  it('works without the volume list, and says why it is missing', async () => {
    const runner = fake('0:{"projects":[],"problems":["ports.json cannot be read"]}', '1:error Docker is not running');
    const snapshot = await readSnapshot(runner, dir);
    assert.equal(snapshot.volumes, undefined);
    assert.deepEqual(snapshot.warnings, ['ports.json cannot be read', 'portler volumes --all --json: Docker is not running']);
  });

  it('says when Docker does not answer, from the engine field', async () => {
    const runner = fake('0:{"projects":[]}', '3:{"engine":{"name":"docker","reachable":false,"error":"no answer in 15 s"},"volumes":[],"problems":[]}');
    const snapshot = await readSnapshot(runner, dir);
    assert.deepEqual(snapshot.warnings, ['docker: no answer in 15 s']);
  });

  it('refuses output it does not know', async () => {
    await assert.rejects(readSnapshot(fake('0:{"services":[]}', '0:{}'), dir), /printed something this app does not know/);
  });
});

describe('loading', () => {
  it('hands over the project list before the volume list is read', async () => {
    const runner = fake('0:{"projects":[]}', '0:{"engine":{"name":"docker","reachable":true,"error":null},"volumes":[],"problems":[]}');
    const early: unknown[] = [];
    const snapshot = await readSnapshot(runner, dir, (projects) => early.push(projects));
    assert.deepEqual(early, [{ ps: { projects: [], problems: [] }, volumes: undefined, warnings: [], volumesLoading: true }]);
    assert.deepEqual(snapshot.volumes?.volumes, []);
  });
});
