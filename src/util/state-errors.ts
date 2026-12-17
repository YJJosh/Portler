/** A raw file-system error on a folder Portler keeps its state in, said as what failed and what to do. */
import path from 'node:path';
import { globalPortlerDir } from '../ports/locations.ts';

const CANNOT_WRITE: Readonly<Record<string, string>> = { EACCES: 'permission denied', EPERM: 'operation not permitted', EROFS: 'read-only file system' };
// The longest path the system takes (PATH_MAX), and the longest name in it (NAME_MAX).
const PATH_MAX = process.platform === 'darwin' ? 1024 : 4096;
const NAME_MAX = 255;
const SYSTEM = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';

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

/** `error` as one line when it is an EACCES, EPERM, EROFS or ENAMETOOLONG on the global folder or a project's
 * `.portler`; undefined for anything else. */
export function describeStateError(error: unknown): string | undefined {
  const { code, path: file } = (error ?? {}) as NodeJS.ErrnoException;
  if (typeof file !== 'string' || code === undefined || (CANNOT_WRITE[code] === undefined && code !== 'ENAMETOOLONG')) return undefined;
  const global = globalDir();
  const fromVariable = Boolean(process.env.PORTLER_GLOBAL_DIR?.trim());
  const inGlobal = global !== undefined && (file === global || file.startsWith(`${global}${path.sep}`));
  const marker = `${path.sep}.portler`;
  const at = file.endsWith(marker) ? file.length - marker.length : file.lastIndexOf(`${marker}${path.sep}`);
  if (!inGlobal && at < 0) return undefined;
  const folder = inGlobal ? global! : file.slice(0, at + marker.length);
  if (code === 'ENAMETOOLONG') {
    const longName = file.split(path.sep).find((name) => name.length > NAME_MAX);
    const inside = path.relative(inGlobal ? folder : path.dirname(folder), file);
    const limit = longName !== undefined
      ? `a name in it has ${longName.length} characters, and ${SYSTEM} allows ${NAME_MAX}`
      : `Portler's file ${inside} in it would have a path of ${file.length} characters, and ${SYSTEM} allows ${PATH_MAX}`;
    if (inGlobal) return `the path of Portler's global folder ${shortened(folder)}${fromVariable ? ' (PORTLER_GLOBAL_DIR)' : ''} is too long: ${limit}; set PORTLER_GLOBAL_DIR to a shorter path`;
    return `the project path ${shortened(path.dirname(folder))} is too long: ${limit}; move the project to a shorter path`;
  }
  // The file that failed when it is not the folder itself.
  const reason = file === folder ? CANNOT_WRITE[code]! : `${CANNOT_WRITE[code]!} for ${path.relative(folder, file)}`;
  if (inGlobal) {
    return `cannot write Portler's global folder ${folder}${fromVariable ? ' (PORTLER_GLOBAL_DIR)' : ''} (${reason}): Portler keeps its port registry and locks there, so it must be writable` +
      (fromVariable ? '; make it writable or set PORTLER_GLOBAL_DIR to a folder you can write' : '; make it writable');
  }
  // The project folder itself refused the new .portler folder.
  const what = file === folder ? 'the project folder' : 'it';
  return `cannot write the project state folder ${folder} (${reason}): Portler keeps its state there, so ${what} must be writable`;
}
