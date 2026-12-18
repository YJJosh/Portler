/** The `version:` key of portler.yml, the Portler release the file was written for; see
 * docs/reference/configuration.md ("version"). */
import { compareSemver } from '../compose/release.ts';
import { VERSION } from '../constants.ts';
import { adviseToUpdate, ISSUES_URL, updateAdvice, withoutAdvice, writtenForOlderLine } from '../update/hint.ts';
import { installCommandsFor, installKind } from '../update/index.ts';
import type { UnknownMap } from '../types/index.ts';

const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** `min_portler_version` is the name Portler 0.7 knows the key by. */
const VERSION_KEYS = ['version', 'min_portler_version'] as const;
/** Portler 0.7 and older refuse `version` as an unknown key, so the key cannot send a user to one of them. */
const FIRST_WITH_VERSION = '0.8.0';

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

// `0.9.0` for the pre-release `0.9.0-rc.1`: the key takes releases only, and a pre-release counts as its release.
function releaseOf(version: string): string {
  return version.split(/[-+]/, 1)[0]!;
}

// The value a file takes for this Portler: its release, or the first one that knows the key.
function versionToWrite(current: string): string {
  const release = releaseOf(current);
  return compareSemver(release, FIRST_WITH_VERSION) < 0 ? FIRST_WITH_VERSION : release;
}

/**
 * Checks the `version:` of a parsed portler.yml against this Portler. Throws when the value is not an x.y.z release
 * or `version` names one older than 0.8.0, when the file sets the key under both of its names, or when this Portler
 * is older. Returns a notice when this Portler is of a newer release line, undefined when the key is unset or fits.
 */
export function checkPortlerVersion(root: UnknownMap, fileName: string, current = VERSION): VersionNotice | undefined {
  const set = VERSION_KEYS.filter((name) => root[name] !== undefined);
  const key = set[0];
  if (key === undefined) return undefined;
  if (set.length > 1) throw new Error(`${fileName} sets both "version" and "min_portler_version", the old name of the same key; keep "version"`);
  const written = root[key];
  if (typeof written !== 'string' || !RELEASE_VERSION.test(written)) {
    // `version: "3"` is what a Docker Compose file starts with.
    throw new Error(
      `${key} must be a Portler release such as ${versionToWrite(current)}, got ${JSON.stringify(written)}. ` +
        `It is Portler's version, not the project's; most projects leave "${key}:" out`,
    );
  }
  if (key === 'version' && compareSemver(written, FIRST_WITH_VERSION) < 0) {
    throw new Error(
      `version must be ${FIRST_WITH_VERSION} or newer, the first Portler release that knows this key, got ${written}; ` +
        'older releases know it as "min_portler_version"',
    );
  }
  if (compareSemver(releaseOf(current), written) < 0) {
    throw new Error(`${fileName} is written for Portler ${written} ("${key}:"), but this is Portler ${current}. ${updateAdvice()}`);
  }
  return releaseLine(releaseOf(current)) === releaseLine(written) ? undefined : { key, file: fileName, written, current };
}

function writtenFor({ file, key, written, current }: VersionNotice): string {
  return writtenForOlderLine(file, key, written, current);
}

function installWritten({ written }: VersionNotice): string {
  return `install Portler ${written}: ${installCommandsFor(installKind(), written).join(', or for the npm package: ')}`;
}

function openIssue({ current }: VersionNotice): string {
  return `  If you think it should work with ${current}, open an issue at ${ISSUES_URL}`;
}

/** What to tell the user of a file that loads under a newer release line: the first line and what to do. */
export function versionWarning(notice: VersionNotice): string {
  const { key, file, current } = notice;
  return [
    writtenFor(notice),
    `  If the project works, set "version: ${versionToWrite(current)}" in ${file}${key === 'version' ? '' : `, in place of "${key}"`}.`,
    `  If it does not, ${installWritten(notice)}`,
    openIssue(notice),
  ].join('\n');
}

function versionAdvice(notice: VersionNotice): string {
  return [`  ${writtenFor(notice)}`, `  To run this project as it is, ${installWritten(notice)}`, openIssue(notice)].join('\n');
}

let warn: ((warning: string) => void) | undefined;
const warned = new Set<string>();

/**
 * Sends the warning of each file loaded under a newer release line to `to`, once per file; from such a file on, an
 * unknown key or value no longer advises to update. For a process that runs one command on one project. Undefined
 * (the default: a library caller, a hidden process, `--all`) writes nothing; PortlerConfig.versionNotice has the text.
 */
export function warnOfNewerPortler(to: ((warning: string) => void) | undefined): void {
  warn = to;
  warned.clear();
  adviseToUpdate(true);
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
  // A library caller loads many projects in one process: one file's notice must not change another's errors.
  if (warn) adviseToUpdate(false);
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
