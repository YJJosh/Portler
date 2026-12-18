/** The `version:` key of portler.yml, the Portler release the file was written for; see
 * docs/reference/configuration.md ("version"). */
import { compareSemver } from '../compose/release.ts';
import { VERSION } from '../constants.ts';
import { ISSUES_URL, updateAdvice, withoutAdvice } from '../update/hint.ts';
import { installCommandsFor, installKind } from '../update/index.ts';
import type { UnknownMap } from '../types/index.ts';

const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** `min_portler_version` is the name Portler 0.7 knows the key by. */
const VERSION_KEYS = ['version', 'min_portler_version'] as const;

/** A file written for an older release line than this Portler's. */
export interface VersionNotice {
  /** The name the file uses for the key. */
  key: (typeof VERSION_KEYS)[number];
  file: string;
  written: string;
  current: string;
}

// The minor version before 1.0, the major version from 1.0 on.
function releaseLine(version: string): string {
  const [major, minor] = version.split('.');
  return major === '0' ? `0.${minor}` : major!;
}

/**
 * Checks the `version:` of a parsed portler.yml against this Portler. Throws when the value is not an x.y.z release,
 * when the file sets the key under both of its names, or when this Portler is older. Returns a notice when this
 * Portler is of a newer release line, undefined when the key is unset or fits.
 */
export function checkPortlerVersion(root: UnknownMap, fileName: string, current = VERSION): VersionNotice | undefined {
  const set = VERSION_KEYS.filter((name) => root[name] !== undefined);
  const key = set[0];
  if (key === undefined) return undefined;
  if (set.length > 1) throw new Error(`${fileName} sets both "version" and "min_portler_version", the old name of the same key; keep "version"`);
  const written = root[key];
  if (typeof written !== 'string' || !RELEASE_VERSION.test(written)) {
    throw new Error(`${key} must be the Portler release this file was written for, such as ${current}, got ${JSON.stringify(written)}`);
  }
  if (compareSemver(current, written) < 0) {
    throw new Error(`${fileName} is written for Portler ${written} ("${key}:"), but this is the older Portler ${current}. ${updateAdvice()}`);
  }
  return releaseLine(current) === releaseLine(written) ? undefined : { key, file: fileName, written, current };
}

function writtenFor({ file, key, written, current }: VersionNotice): string {
  return `${file} is written for Portler ${written} ("${key}:") and this is Portler ${current}. Things may have changed or been removed since.`;
}

function installWritten({ written }: VersionNotice): string {
  return `install Portler ${written}: ${installCommandsFor(installKind(), written).join(', or for the npm package: ')}`;
}

function openIssue({ current }: VersionNotice): string {
  return `  If you think it should work with ${current}, open an issue at ${ISSUES_URL}`;
}

/** What to tell the user of a file that loads under a newer release line: the first line and what to do. */
export function versionWarning(notice: VersionNotice): string {
  return [
    writtenFor(notice),
    `  If the project works, set "${notice.key}: ${notice.current}" in ${notice.file}.`,
    `  If it does not, ${installWritten(notice)}`,
    openIssue(notice),
  ].join('\n');
}

function versionAdvice(notice: VersionNotice): string {
  return [`  ${writtenFor(notice)}`, `  To go on, ${installWritten(notice)}`, openIssue(notice)].join('\n');
}

let warn: ((warning: string) => void) | undefined;
const warned = new Set<string>();

/**
 * Sends the warning of each file loaded under a newer release line to `to`, once per file. Until it is called
 * nothing is written (a library caller, a hidden process of Portler): PortlerConfig.versionNotice holds the text.
 */
export function warnOfNewerPortler(to: (warning: string) => void): void {
  warn = to;
}

/**
 * Runs `load`, which reads the rest of the file at `filePath` whose version check gave `notice`. When it throws, the
 * error says what the notice says in place of other advice; when it loads, the file is warned of. `unrelated`: an
 * error that is not about what the file holds, which stays as it is.
 */
export async function loadUnderNotice<T>(
  notice: VersionNotice | undefined,
  filePath: string,
  load: () => Promise<T>,
  unrelated: (error: unknown) => boolean = () => false,
): Promise<T> {
  if (!notice) return load();
  let loaded: T;
  try {
    loaded = await load();
  } catch (error) {
    if (!(error instanceof Error) || unrelated(error)) warnOnce(filePath, notice);
    else error.message = `${withoutAdvice(error.message)}\n${versionAdvice(notice)}`;
    throw error;
  }
  warnOnce(filePath, notice);
  return loaded;
}

function warnOnce(filePath: string, notice: VersionNotice): void {
  if (!warn || warned.has(filePath)) return;
  warned.add(filePath);
  warn(versionWarning(notice));
}
