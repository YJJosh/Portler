// Values for `generate: true` env entries in development. They live in the global Portler dir, keyed by the
// volume root like managed volumes, so git worktrees share them and `portler clean` keeps them: a database
// volume keeps the password it was created with. Each key is one file, created once with link(2).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { slug } from '../config/naming.ts';
import { globalPortlerDir } from '../ports/locations.ts';
import { projectHash } from '../util/hash.ts';

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The directory holding a project's generated values. */
export function generatedSecretsDir(volumeRoot: string): string {
  return path.join(globalPortlerDir(), 'secrets', `${slug(path.basename(volumeRoot))}-${projectHash(volumeRoot)}`);
}

/** 32 random bytes as hex, the same as Cloudler generates. */
export function newGeneratedSecret(): string {
  return randomBytes(32).toString('hex');
}

function readValue(file: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const value = text.trim();
  if (value === '' || value.includes('\n')) {
    throw new Error(`generated value file ${file} must hold one line; delete it to generate a new value`);
  }
  return value;
}

/** The stored value for `key`, generated and stored on first use. Concurrent callers get the same value. */
export function generatedSecret(volumeRoot: string, key: string): string {
  if (!KEY.test(key)) throw new Error(`invalid env key "${key}"`);
  const dir = generatedSecretsDir(volumeRoot);
  const file = path.join(dir, key);
  const existing = readValue(file);
  if (existing !== undefined) return existing;

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `.${key}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${newGeneratedSecret()}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // link(2) fails if the name exists, so the first writer wins and nobody reads a half-written file.
    try {
      fs.linkSync(temp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return readValue(file)!;
}
