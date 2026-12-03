import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { selfCommand } from '../src/process/self.ts';

describe('selfCommand', () => {
  it('runs the package entry script with the hidden command, wherever the caller started', () => {
    const { file, args } = selfCommand('__proxy', ['{}']);
    assert.equal(file, process.execPath);
    assert.deepEqual(args.slice(-2), ['__proxy', '{}']);
    const entry = args.at(-3)!;
    assert.equal(entry, path.resolve(import.meta.dirname, '..', 'bin', 'portler.ts'));
    assert.ok(existsSync(entry));
  });
});
