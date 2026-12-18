import fs from 'node:fs/promises';
import path from 'node:path';

export class CorruptStateFileError extends Error {
  readonly filePath: string;

  /** An empty `recoveryCommand` leaves the advice out, for a cause that gives its own. */
  constructor(filePath: string, description: string, cause: string, recoveryCommand = 'portler clean --force') {
    super(
      `invalid ${description}: ${filePath} (${cause}).` +
        (recoveryCommand === ''
          ? ''
          : ` Run "${recoveryCommand}" to reset ${
              recoveryCommand.includes('--global')
                ? 'the global registry (it also stops the services of projects whose folder is gone)'
                : "this project's runtime state"
            }.`),
    );
    this.name = 'CorruptStateFileError';
    this.filePath = filePath;
  }
}

const MISSING = Symbol('missing');

// MISSING when the file does not exist (a file holding `null` is corrupt, not absent); CorruptStateFileError,
// not a raw SyntaxError, when malformed.
async function readJsonFile(filePath: string, description: string, recoveryCommand?: string): Promise<unknown> {
  let text: string;

  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return MISSING;
    throw error;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new CorruptStateFileError(filePath, description, (error as Error).message, recoveryCommand);
  }
}

/** Null when the file does not exist; throws CorruptStateFileError when it fails `validate`. */
export async function readValidatedJsonFile<T>(
  filePath: string,
  description: string,
  validate: (value: unknown) => value is T,
  recoveryCommand?: string,
): Promise<T | null> {
  const value = await readJsonFile(filePath, description, recoveryCommand);
  if (value === MISSING) return null;
  if (!validate(value)) throw new CorruptStateFileError(filePath, description, 'unexpected shape', recoveryCommand);
  return value;
}

/** Treats a corrupt file as absent, so `clean --force` and `down` work when the file is what is broken. */
export async function readValidatedJsonFileOrNull<T>(
  filePath: string,
  description: string,
  validate: (value: unknown) => value is T,
  recoveryCommand?: string,
): Promise<T | null> {
  try {
    return await readValidatedJsonFile(filePath, description, validate, recoveryCommand);
  } catch (error) {
    if (error instanceof CorruptStateFileError) return null;
    throw error;
  }
}

/** Atomic, creates parent dirs: a fsynced temp file in the same directory is renamed over the target
 * (rename(2) is atomic within one filesystem), so no reader or crash sees a half-written file. */
export async function writeJsonFile(filePath: string, value: unknown, options: { existingDir?: boolean } = {}): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, 0o666, options);
}

/** As writeJsonFile. `mode` is the new file's (umask applies); the rename replaces a link at `filePath`, never its target. */
export async function writeFileAtomic(filePath: string, contents: string, mode = 0o666, options: { /** Never make the folder. */ existingDir?: boolean } = {}): Promise<void> {
  const directory = path.dirname(filePath);
  // Owner-only when it creates `.portler/` or the global dir; an existing directory keeps its mode.
  if (!options.existingDir) await fs.mkdir(directory, { recursive: true, mode: 0o700 });

  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomSuffix()}.tmp`);

  // Any failure after the temp file exists removes it, or temp files pile up in .portler/.
  try {
    // `wx`: never write through a file or link someone placed at the temp name.
    const handle = await fs.open(tempPath, 'wx', mode);
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 10);
}
