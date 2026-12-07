import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { formatDotEnv, parseDotEnv } from '../src/parse/dotenv.ts';

describe('parseDotEnv', () => {
  it('parses KEY=value lines: comments, quotes, export, BOM, CRLF and duplicates', () => {
    const cases: Array<[string, Record<string, string>]> = [
      ['FOO=bar\nBAZ=qux', { FOO: 'bar', BAZ: 'qux' }],
      ['\n# a comment\n   \nFOO=bar\n  # indented comment\n', { FOO: 'bar' }],
      ['export FOO=bar', { FOO: 'bar' }],
      ['FOO=bar # comment', { FOO: 'bar' }],
      ['FOO="bar # not a comment"', { FOO: 'bar # not a comment' }],
      ['FOO=bar#baz', { FOO: 'bar#baz' }],
      ['FOO="line1\\nline2 \\"quoted\\""', { FOO: 'line1\nline2 "quoted"' }],
      ["FOO='a \\n literal'", { FOO: 'a \\n literal' }],
      ['FOO=a=b=c', { FOO: 'a=b=c' }],
      ['  FOO  =  bar  ', { FOO: 'bar' }],
      ['﻿FOO=bar\r\nBAZ=qux\r\n', { FOO: 'bar', BAZ: 'qux' }],
      ['FOO=', { FOO: '' }],
      ['FOO=first\nFOO=second', { FOO: 'second' }],
      ['A="\nB=\'\n', { A: '"', B: "'" }],
      ["MSG=it's fine # a comment\nNEXT=2\n", { MSG: "it's fine", NEXT: '2' }],
      [`Q="it's quoted" # comment\nS='a # b' # comment`, { Q: "it's quoted", S: 'a # b' }],
    ];
    for (const [text, expected] of cases) assert.deepEqual(parseDotEnv(text), expected, JSON.stringify(text));
  });

  it('throws with file:line for a malformed line or key, without repeating the line', () => {
    assert.throws(() => parseDotEnv('FOO=bar\nnot a pair', 'custom.env'), /custom\.env:2: expected KEY=value/);
    assert.throws(
      () => parseDotEnv('API_TOKEN: sk-live-abc=def'),
      (error: Error) => /invalid env key \(/.test(error.message) && !error.message.includes('sk-live'),
    );
    assert.throws(() => parseDotEnv('1BAD=x'), /^Error: \.env:1: invalid env key \(expected KEY=value/);
    assert.throws(() => parseDotEnv('A=1\nQUJD/RA+=x'), (error: Error) => /\.env:2: invalid env key/.test(error.message) && !error.message.includes('QUJD'));
  });
});

describe('formatDotEnv', () => {
  it('writes sorted lines, quoting only values that need it', () => {
    assert.equal(formatDotEnv({ B: '2', A: '1' }), 'A=1\nB=2\n');
    assert.equal(formatDotEnv({ URL: 'http://localhost:3000/a_b.c-d@e' }), 'URL=http://localhost:3000/a_b.c-d@e\n');
    assert.equal(formatDotEnv({ FOO: 'a b' }), 'FOO="a b"\n');
    assert.equal(formatDotEnv({ FOO: 'line1\nline2' }), 'FOO="line1\\nline2"\n');
  });

  it('formats values a POSIX shell sources as written, and reads them back', () => {
    const env = {
      CMD: 'a$(echo ran)b`echo ran`$HOME',
      PASSWORD: 'pa$$w0rd#1',
      QUOTE: 'say "hi" \\$x',
      PLAIN: 'simple-value',
      EMPTY: '',
    };
    assert.deepEqual(parseDotEnv(formatDotEnv(env)), env);

    const source = (text: string) =>
      spawnSync('sh', ['-c', `set -a; eval "$(cat)"; printf '%s|' "$CMD" "$PASSWORD" "$QUOTE" "$PLAIN" "$CERT"`], { input: text, encoding: 'utf8', env: { PATH: process.env.PATH } }).stdout;
    const expected = `${env.CMD}|${env.PASSWORD}|${env.QUOTE}|${env.PLAIN}|`;
    assert.equal(source(formatDotEnv(env)), `${expected}|`, 'default form');
    const cert = '-----BEGIN-----\n\tabc$x"`\\\n-----END-----';
    assert.equal(source(formatDotEnv({ ...env, CERT: cert }, { shell: true })), `${expected}${cert}|`, 'shell form keeps line breaks and tabs');
  });
});
