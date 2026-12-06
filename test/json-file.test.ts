import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  CorruptStateFileError,
  readValidatedJsonFile,
  readValidatedJsonFileOrNull,
  writeJsonFile,
} from '../src/util/json-file.ts';

interface Shape {
  version: 1;
  value: string;
}

function isShape(value: unknown): value is Shape {
  return typeof value === 'object' && value !== null && (value as Shape).version === 1 && typeof (value as Shape).value === 'string';
}

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-json-'));
  file = path.join(dir, 'state.json');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('writeJsonFile', () => {
  it('round-trips a value, creates parent directories, and leaves no temp files behind', async () => {
    const nested = path.join(dir, 'a', 'b', 'state.json');
    await writeJsonFile(nested, { version: 1, value: 'x' });
    assert.deepEqual(await readValidatedJsonFile(nested, 'test file', isShape), { version: 1, value: 'x' });
    assert.deepEqual(await fs.readdir(path.dirname(nested)), ['state.json']);
  });

  it('replaces the file atomically, so a reader never sees a partial write', async () => {
    await writeJsonFile(file, { version: 1, value: 'first' });

    const writes = Array.from({ length: 20 }, (_unused, index) =>
      writeJsonFile(file, { version: 1, value: `write-${index}` }),
    );
    const reads = Array.from({ length: 20 }, () => readValidatedJsonFile(file, 'test file', isShape));

    const [, ...readResults] = await Promise.all([Promise.all(writes), ...reads]);

    for (const result of readResults) {
      assert.ok(isShape(result), `a concurrent read observed a torn file: ${JSON.stringify(result)}`);
    }
  });

  it('leaves no temp file behind when the rename fails or the value cannot be serialized', async () => {
    const leftovers = async () => (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));
    // rename(2) onto a non-empty directory fails.
    const occupied = path.join(dir, 'occupied');
    await fs.mkdir(occupied, { recursive: true });
    await fs.writeFile(path.join(occupied, 'child'), 'x', 'utf8');
    await assert.rejects(writeJsonFile(occupied, { version: 1, value: 'x' }));
    assert.deepEqual(await leftovers(), [], 'failed rename');

    // JSON.stringify throws on a BigInt.
    const target = path.join(dir, 'never-written.json');
    await assert.rejects(writeJsonFile(target, { bad: 1n }));
    assert.deepEqual(await leftovers(), [], 'failed serialization');
    assert.equal(await fs.access(target).then(() => true, () => false), false);
  });
});

describe('readValidatedJsonFile', () => {
  it('returns null for no file, and raises CorruptStateFileError for malformed JSON, a wrong shape or JSON null', async () => {
    assert.equal(await readValidatedJsonFile(file, 'test file', isShape), null);

    await fs.writeFile(file, '{ this is not json', 'utf8');
    await assert.rejects(readValidatedJsonFile(file, 'Portler state file', isShape), (error: unknown) => {
      assert.ok(error instanceof CorruptStateFileError);
      assert.match((error as Error).message, /portler clean --force/);
      return true;
    });

    for (const text of [JSON.stringify({ version: 99 }), 'null']) {
      await fs.writeFile(file, text, 'utf8');
      await assert.rejects(readValidatedJsonFile(file, 'Portler state file', isShape), CorruptStateFileError, text);
    }
  });
});

describe('readValidatedJsonFileOrNull', () => {
  it('treats a corrupt file as absent so recovery paths can proceed, and still returns a valid file', async () => {
    await fs.writeFile(file, 'garbage', 'utf8');
    assert.equal(await readValidatedJsonFileOrNull(file, 'Portler state file', isShape), null);

    await writeJsonFile(file, { version: 1, value: 'x' });
    assert.deepEqual(await readValidatedJsonFileOrNull(file, 'test file', isShape), { version: 1, value: 'x' });
  });
});
