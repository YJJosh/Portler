/** A raw file-system error on a folder Portler keeps its state in, said as what failed and what to do. */
import path from 'node:path';
import { globalPortlerDir } from '../ports/locations.ts';

const REASONS: Readonly<Record<string, string>> = { EACCES: 'permission denied', EPERM: 'operation not permitted', EROFS: 'read-only file system' };
// What makes or changes an entry; anything else (open, scandir, stat) may only have read.
const WRITES = new Set(['mkdir', 'mkdtemp', 'rename', 'unlink', 'rmdir', 'rm', 'symlink', 'link', 'copyfile', 'write']);
// PATH_MAX and NAME_MAX count bytes; PATH_MAX includes the closing NUL byte.
const PATH_MAX = process.platform === 'darwin' ? 1024 : 4096;
const NAME_MAX = 255;
const SYSTEM = process.platform === 'darwin' ? 'macOS' : 'Linux';

/** A long path with its middle left out, so the line stays readable. */
function shortened(file: string): string {
  return file.length <= 120 ? file : `${file.slice(0, 50)}…${file.slice(-60)}`;
}

function globalDir(): string | undefined {
  try {
    return globalPortlerDir();
  } catch {
    return undefined;
  }
}

/** The project's `.portler` in `file`, the last one: a project may live inside the global folder. */
function projectStateFolder(file: string): string | undefined {
  const marker = `${path.sep}.portler`;
  const at = file.endsWith(marker) ? file.length - marker.length : file.lastIndexOf(`${marker}${path.sep}`);
  return at < 0 ? undefined : file.slice(0, at + marker.length);
}

/** `error` as one line when it is an EACCES, EPERM, EROFS or ENAMETOOLONG on the global folder or a project's
 * `.portler`; undefined for anything else, a program that could not be started too. */
export function describeStateError(error: unknown): string | undefined {
  const { code, path: file, syscall } = (error ?? {}) as NodeJS.ErrnoException;
  if (typeof file !== 'string' || code === undefined || (REASONS[code] === undefined && code !== 'ENAMETOOLONG')) return undefined;
  if (syscall?.startsWith('spawn')) return undefined;
  const global = globalDir();
  const fromVariable = Boolean(process.env.PORTLER_GLOBAL_DIR?.trim());
  const project = projectStateFolder(file);
  const inGlobal = global !== undefined && (file === global || file.startsWith(`${global}${path.sep}`)) && (project === undefined || project.length <= global.length);
  if (!inGlobal && project === undefined) return undefined;
  const folder = inGlobal ? global! : project!;
  const globalName = `Portler's global folder ${shortened(folder)}${fromVariable ? ' (PORTLER_GLOBAL_DIR)' : ''}`;
  if (code === 'ENAMETOOLONG') {
    const longName = file.split(path.sep).find((name) => Buffer.byteLength(name) > NAME_MAX);
    const inside = path.relative(inGlobal ? folder : path.dirname(folder), file);
    const limit = longName !== undefined
      ? `a name in it has ${Buffer.byteLength(longName)} bytes, and ${SYSTEM} allows ${NAME_MAX}`
      : `Portler's file ${shortened(inside)} in it would have a path of ${Buffer.byteLength(file)} bytes, and ${SYSTEM} allows ${PATH_MAX - 1}`;
    if (inGlobal) return `the path of ${globalName} is too long: ${limit}; set PORTLER_GLOBAL_DIR to a shorter path`;
    return `the project path ${shortened(path.dirname(folder))} is too long: ${limit}; move the project to a shorter path`;
  }
  const entry = path.relative(folder, file);
  const reason = entry === '' ? REASONS[code]! : `${REASONS[code]!} for ${entry}`;
  if (syscall === undefined || !WRITES.has(syscall)) {
    // It may only have read: the folder can be writable, with a file in it owned by another user (a "sudo portler").
    const where = inGlobal ? globalName : `the project state folder ${folder}`;
    return `cannot use ${where} (${reason}): Portler reads and writes its files there; check who owns them and their permissions`;
  }
  if (inGlobal) {
    return `cannot write ${globalName} (${reason}): Portler keeps its port registry and locks there, so it must be writable` +
      (fromVariable ? '; make it writable or set PORTLER_GLOBAL_DIR to a folder you can write' : '; make it writable');
  }
  // The project folder itself refused the new .portler folder.
  const what = file === folder ? 'the project folder' : 'it';
  return `cannot write the project state folder ${folder} (${reason}): Portler keeps its state there, so ${what} must be writable`;
}
