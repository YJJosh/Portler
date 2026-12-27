// Values for `generate` env entries in development. They live in the global Portler dir, keyed by the
// volume root like managed volumes, so git worktrees share them and `portler clean` keeps them: a database
// volume keeps the password it was created with. Each key is one file, created once with link(2). The key of the
// env-checksum annotation lives next to them.
import { randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { slug } from '../config/naming.ts';
import { globalStatePath } from '../ports/locations.ts';
import { projectHash } from '../util/hash.ts';

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
// resolveEnvValue reads `${a.b}` as a reference; a stored value must reach the app as written.
const REFERENCE_LIKE = /\$\{/;

/** The directory holding a project's generated values. */
export function generatedSecretsDir(volumeRoot: string): string {
  return globalStatePath('secrets', `${slug(path.basename(volumeRoot))}-${projectHash(volumeRoot)}`);
}

const LETTERS_AND_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** 32 random bytes as hex, the same as Cloudler generates; with a `length`, that many random letters and digits,
 * which need no escaping in a URL, a shell or YAML. */
export function newGeneratedSecret(length?: number): string {
  if (length === undefined) return randomBytes(32).toString('hex');
  return Array.from({ length }, () => LETTERS_AND_DIGITS[randomInt(LETTERS_AND_DIGITS.length)]).join('');
}

/** `KEY`, or `key.<hash>` for a key with lowercase letters: macOS folds case, so `token` and `TOKEN` need different names. */
export function generatedSecretFile(volumeRoot: string, key: string): string {
  if (!KEY.test(key)) throw new Error(`invalid env key "${key}"`);
  const name = /[a-z]/.test(key) ? `${key}.${projectHash(key).slice(0, 12)}` : key;
  return path.join(generatedSecretsDir(volumeRoot), name);
}

// `own`: the file is this checkout's, so its permissions may be fixed; another checkout's is only read.
function readValue(file: string, own = true): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  // A file someone wrote by hand may be readable by others.
  if (own && (fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
  if (own && (fs.statSync(path.dirname(file)).mode & 0o077) !== 0) fs.chmodSync(path.dirname(file), 0o700);
  const value = text.replace(/\r?\n$/, '');
  if (value === '' || /[\r\n]/.test(value)) {
    throw new Error(`generated value file ${file} must hold one line; delete it to generate a new value`);
  }
  if (REFERENCE_LIKE.test(value)) {
    throw new Error(`generated value file ${file} holds \${, which Portler would read as a reference; set such a value in a use_env file instead`);
  }
  return value;
}

/** The stored value for `key`, generated and stored on first use. Concurrent callers get the same value. On first use
 * it stores the value `readOnlySource` has (a linked checkout's source) instead, so copied data keeps its password.
 * `length` only shapes a new value: a stored one stays, whatever its length, because a database may already use it. */
export function generatedSecret(volumeRoot: string, key: string, readOnlySource?: string, length?: number): string {
  return storedValue(generatedSecretFile(volumeRoot, key), readOnlySource === undefined ? undefined : generatedSecretFile(readOnlySource, key), length);
}

/** The key of the `portler.dev/env-checksum` annotation, made on first use. No env key has this file name, so no service can ask for it. */
export function envChecksumKey(volumeRoot: string): string {
  return storedValue(path.join(generatedSecretsDir(volumeRoot), 'env-checksum.key'));
}

function storedValue(file: string, sourceFile?: string, length?: number): string {
  const dir = path.dirname(file);
  const existing = readValue(file);
  if (existing !== undefined) return existing;
  const fromSource = sourceFile === undefined ? undefined : readValue(sourceFile, false);

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdirSync leaves an existing directory's mode as it is.
  if ((fs.statSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  const value = fromSource ?? newGeneratedSecret(length);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${value}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // link(2) fails if the name exists, so the first writer wins and nobody reads a half-written file.
    try {
      fs.linkSync(temp, file);
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
  const winner = readValue(file);
  if (winner === undefined) throw new Error(`generated value file ${file} disappeared while it was written; run the command again`);
  return winner;
}
