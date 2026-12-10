import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { darwinPsArgs, identityVerdict, maySignal, parseDarwinStartToken, readProcessStartToken, recordedIdentity, startIdentity } from '../src/process/identity.ts';

describe('identityVerdict', () => {
  const rows: Array<{ name: string; recorded: string | undefined; current: string | null; alive: boolean; verdict: string; signal: boolean }> = [
    { name: 'permits signalling a pid whose start token still matches', recorded: '12345', current: '12345', alive: true, verdict: 'match', signal: true },
    { name: 'refuses a pid that the OS recycled onto another process', recorded: '12345', current: '99999', alive: true, verdict: 'reused', signal: false },
    { name: 'reports a vanished process as gone', recorded: '12345', current: null, alive: false, verdict: 'gone', signal: false },
    // A legacy pids.json entry, or one whose token could not be read at spawn, has only a pid.
    { name: 'FAILS CLOSED on an entry with no recorded token', recorded: undefined, current: '12345', alive: true, verdict: 'unverifiable', signal: false },
    // For example another user's process, or an OS without a readable start time.
    { name: 'FAILS CLOSED when the current token cannot be read for a live pid', recorded: '12345', current: null, alive: true, verdict: 'unverifiable', signal: false },
    { name: 'treats a dead pid as gone even when no token was ever recorded', recorded: undefined, current: null, alive: false, verdict: 'gone', signal: false },
  ];
  for (const row of rows) {
    it(row.name, () => {
      const verdict = identityVerdict(row.recorded, row.current, row.alive);
      assert.equal(verdict, row.verdict);
      assert.equal(maySignal(verdict), row.signal);
    });
  }
});

describe('readProcessStartToken', () => {
  it('returns a stable token for a live process that differs from another process', async () => {
    // Detached, like a service: the macOS token is lstart (whole seconds) + pgid, so a
    // non-detached child started in the same second can share its parent's token.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], { stdio: 'ignore', detached: true });
    try {
      await new Promise((resolve) => child.once('spawn', resolve));
      const first = await readProcessStartToken(process.pid);
      const second = await readProcessStartToken(process.pid);
      const childToken = await readProcessStartToken(child.pid!);

      assert.ok(first, 'expected a start token for our own pid');
      assert.equal(first, second, 'the token must not change between reads');
      assert.ok(childToken, 'expected a start token for the child');
      assert.notEqual(childToken, first, 'two processes must not share a token');
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('returns null for an invalid pid and for a process that has exited', async () => {
    assert.equal(await readProcessStartToken(0), null);
    assert.equal(await readProcessStartToken(-1), null);

    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const pid = await new Promise<number>((resolve) => child.once('spawn', () => resolve(child.pid!)));
    await new Promise((resolve) => child.once('exit', resolve));
    // The pid is reaped by the time 'exit' fires, so no token remains.
    assert.equal(await readProcessStartToken(pid), null, 'exited process');
  });
});

describe('macOS start token (parsed off-Mac, so the policy is covered everywhere)', () => {
  it('asks ps for start time and pgid, normalizes padding, and refuses missing or ambiguous rows', () => {
    // lstart has one-second resolution. A service leads its own group, and a later
    // process on the same pid has that pgid only if it is a group leader too.
    assert.deepEqual(darwinPsArgs(4321), ['-o', 'lstart=,pgid=', '-p', '4321']);
    assert.equal(parseDarwinStartToken(0, 'Mon Jul  7 09:15:01 2025   1234\n'), 'Mon Jul 7 09:15:01 2025 1234', 'column padding');
    assert.equal(parseDarwinStartToken(1, ''), null, 'dead pid: ps exits non-zero with no rows');
    assert.equal(parseDarwinStartToken(0, 'Mon Jul 7 09:15:01 2025 1\nTue Jul 8 10:00:00 2025 2\n'), null, 'two rows');
    assert.equal(parseDarwinStartToken(0, '   \n'), null, 'blank output');
    assert.equal(identityVerdict('token', parseDarwinStartToken(0, ''), true), 'unverifiable', 'no row for a live pid');
  });
});

describe('start tokens on macOS', () => {
  it('record a start time that reads the same in any time zone or language, and keep reading older tokens their way', async (t) => {
    if (process.platform !== 'darwin') return t.skip('macOS reads the start time from ps');
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    const saved = { TZ: process.env.TZ, LC_ALL: process.env.LC_ALL, PATH: process.env.PATH };
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const recorded = await startIdentity(child.pid!);
      assert.equal(recorded.startToken, undefined, 'an older Portler sees no token and never signals the entry');
      assert.ok(recorded.startTime);
      process.env.TZ = 'Asia/Tokyo';
      process.env.LC_ALL = 'de_DE.UTF-8';
      process.env.PATH = '/bin';
      assert.equal(await recordedIdentity(recorded).read(child.pid!), recorded.startTime);
      process.env.PATH = saved.PATH;

      const legacy = parseDarwinStartToken(0, spawnSync('ps', darwinPsArgs(child.pid!), { encoding: 'utf8' }).stdout);
      assert.ok(legacy);
      assert.equal(await recordedIdentity({ startToken: legacy! }).read(child.pid!), legacy);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      child.kill();
    }
  });
});

describe('a macOS start time read on another OS', () => {
  it('never matches, so the entry reads as reused and is never signalled', async (t) => {
    if (process.platform === 'darwin') return t.skip('the other OS case');
    const recorded = { startTime: 'Thu Dec 10 12:00:47 2026 12345' };
    const identity = recordedIdentity(recorded);
    assert.equal(identityVerdict(identity.token, await identity.read(process.pid), true), 'reused');
  });
});
