// What the app reads: `portler ps --all --json` and `portler volumes --all --json`, as documented in
// docs/reference/cli/ps.md and volumes.md, turned into what the screens show.
import path from 'node:path';

export interface Service {
  name: string;
  mode: 'local' | 'docker' | 'k8s' | null;
  prod: boolean;
  pid: number | null;
  status: 'running' | 'dead' | 'unknown' | 'stopped';
  via: string | null;
  port: number | null;
  url: string | null;
  shared: string | null;
  container: string | null;
  /** The `--image` pin it runs from. */
  image: string | null;
  volumeSet: string | null;
  share: string | null;
  startedAt: string | null;
}

export interface Project {
  name: string;
  dir: string;
  folder: 'present' | 'gone' | 'unknown';
  status: 'running' | 'stopped' | 'unknown';
  config: { file: string | null; error: string | null };
  projectUrl: string | null;
  lastUpAt: string | null;
  services: Service[];
  problems: string[];
}

export interface PsAll {
  projects: Project[];
  problems: string[];
}

export interface VolumeUser {
  container: string;
  state: string;
  project: string | null;
  service: string | null;
}

export interface Volume {
  fullName: string;
  name: string | null;
  volumeSet: string | null;
  owner: string | null;
  ownerKind: 'folder' | 'name' | 'unknown' | null;
  ownerFolder: 'present' | 'gone' | 'unknown' | null;
  source: string | null;
  size: string | null;
  use: 'running' | 'stopped' | 'none' | 'unknown';
  users: VolumeUser[];
}

export interface VolumesAll {
  engine: { name: string; reachable: boolean; error: string | null };
  volumes: Volume[];
  problems: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Every string in Portler's JSON reaches the screen. A folder name with a control character then names no folder,
// so a command there fails instead of running elsewhere.
function printableDeep(value: unknown): unknown {
  if (typeof value === 'string') return printable(value);
  if (Array.isArray(value)) return value.map(printableDeep);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, printableDeep(item)]));
  return value;
}

/** Throws when the value is not what `ps --all --json` prints, for example from a Portler without `--all`. */
export function parsePsAll(raw: unknown): PsAll {
  const value = printableDeep(raw);
  if (!isObject(value) || !Array.isArray(value.projects)) throw new Error('"portler ps --all --json" printed something this app does not know');
  for (const project of value.projects) {
    if (!isObject(project) || typeof project.name !== 'string' || typeof project.dir !== 'string' || !Array.isArray(project.services)) {
      throw new Error('"portler ps --all --json" printed a project this app does not know');
    }
  }
  return { projects: value.projects as Project[], problems: Array.isArray(value.problems) ? (value.problems as string[]) : [] };
}

/** Throws when the value is not what `volumes --all --json` prints. */
export function parseVolumesAll(raw: unknown): VolumesAll {
  const value = printableDeep(raw);
  if (!isObject(value) || !Array.isArray(value.volumes) || !isObject(value.engine)) {
    throw new Error('"portler volumes --all --json" printed something this app does not know');
  }
  for (const volume of value.volumes) {
    if (!isObject(volume) || typeof volume.fullName !== 'string' || !Array.isArray(volume.users)) {
      throw new Error('"portler volumes --all --json" printed a volume this app does not know');
    }
  }
  return value as unknown as VolumesAll;
}

/** Text from Portler's JSON with control characters shown as "?", so a name cannot move the cursor or clear the screen. */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
}

/** `~/dev/todo` for a folder in the home folder. */
export function shortPath(dir: string, home: string): string {
  if (home && (dir === home || dir.startsWith(home + path.sep))) return '~' + dir.slice(home.length);
  return dir;
}

export function runningServices(project: Project): Service[] {
  return project.services.filter((service) => service.status === 'running');
}

function distinct(values: Array<string | null>): string[] {
  return [...new Set(values.filter((value): value is string => value !== null))];
}

/** The volume set and share the running services were started with. Undefined when nothing that runs says. */
export interface CurrentSettings {
  /** `null` for the base set; undefined when no running service mounts an `@` volume. */
  volumeSet: string | null | undefined;
  /** `null` when the running stack is not shared; undefined when nothing runs or the services differ. */
  share: string | null | undefined;
  /** Running containers mount volumes of more than one set. */
  mixedSets: boolean;
}

/**
 * `ps --all` gives a service's volume set as `null` both for the base set and for no `@` volumes, so the set comes
 * from the volumes the project's running containers mount, when `volumes --all` could be read.
 */
export function currentSettings(project: Project, volumes: readonly Volume[] = []): CurrentSettings {
  const running = runningServices(project);
  if (running.length === 0) return { volumeSet: undefined, share: undefined, mixedSets: false };
  const mounted = volumes.filter((volume) => volume.users.some((user) => user.project === project.dir && user.state === 'running'));
  const sets = mounted.length > 0 ? [...new Set(mounted.map((volume) => volume.volumeSet))] : distinct(running.map((service) => service.volumeSet));
  // Not shared counts as a share here: one shared service beside an unshared one is a mix.
  const shares = [...new Set(running.map((service) => service.share))];
  return {
    // Two sets at once (services started apart) name no set an `up` could repeat.
    volumeSet: sets.length === 1 ? sets[0] : undefined,
    // More than one share (services started apart) names none an `up` could repeat.
    share: shares.length === 1 ? shares[0] : undefined,
    mixedSets: sets.length > 1,
  };
}

/** How a volume set reads on screen. */
export function setLabel(set: string | null | undefined): string {
  return set === undefined ? '-' : set === null ? 'base' : set;
}

export type ProjectState = 'running' | 'stopped' | 'unknown' | 'gone';

export function projectState(project: Project): ProjectState {
  if (project.status === 'running') return 'running';
  if (project.folder === 'gone') return 'gone';
  return project.status;
}

export interface ProjectRow {
  name: string;
  state: ProjectState;
  services: string;
  volumeSet: string;
  shared: string;
  folder: string;
}

export function projectRow(project: Project, volumes: readonly Volume[], home: string): ProjectRow {
  const running = runningServices(project);
  const settings = currentSettings(project, volumes);
  const folderNote = project.folder === 'gone' ? ' (gone)' : project.config.error ? ' (portler.yml cannot be loaded)' : '';
  return {
    name: project.name,
    state: projectState(project),
    services: running.length > 0 ? `${running.length}/${project.services.length}` : '-',
    volumeSet: setLabel(settings.volumeSet),
    shared: settings.share ?? '-',
    folder: shortPath(project.dir, home) + folderNote,
  };
}

/** Running projects first, then by name. */
export function sortProjects(projects: readonly Project[]): Project[] {
  const rank = (project: Project): number => (project.status === 'running' ? 0 : project.status === 'unknown' ? 1 : 2);
  return [...projects].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir));
}

/** Case-insensitive match on the project's name or folder. */
export function matchesFilter(filter: string, ...fields: Array<string | null>): boolean {
  const needle = filter.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => field !== null && field.toLowerCase().includes(needle));
}

/** The volume sets that exist for a project folder, base set (`null`) first. Empty without any volume. */
export function volumeSetsFor(dir: string, volumes: readonly Volume[]): Array<string | null> {
  const owned = volumes.filter((volume) => volume.ownerKind === 'folder' && volume.owner === dir);
  const sets = new Set(owned.map((volume) => volume.volumeSet));
  return [...sets].sort((a, b) => (a === null ? -1 : b === null ? 1 : a.localeCompare(b)));
}

/** The project a volume belongs to, as the list shows it. */
export function volumeProject(volume: Volume, projects: readonly Project[]): string {
  if (volume.ownerKind === 'folder' && volume.owner) {
    return projects.find((project) => project.dir === volume.owner)?.name ?? path.basename(volume.owner);
  }
  if (volume.ownerKind === 'name' && volume.owner) return volume.owner;
  return '-';
}

export interface VolumeRow {
  volume: string;
  set: string;
  project: string;
  use: string;
  size: string;
  owner: string;
}

export function volumeRow(volume: Volume, projects: readonly Project[], home: string): VolumeRow {
  let owner = '-';
  if (volume.ownerKind === 'folder' && volume.owner) {
    owner = shortPath(volume.owner, home) + (volume.ownerFolder === 'gone' ? ' (gone)' : volume.ownerFolder === 'unknown' ? ' (cannot check)' : '');
  } else if (volume.ownerKind === 'name') {
    owner = 'production name';
  } else if (volume.ownerKind === 'unknown') {
    owner = 'labels unread';
  }
  return {
    volume: volume.name ?? volume.fullName,
    set: volume.volumeSet ?? '-',
    project: volumeProject(volume, projects),
    use: volume.use,
    size: volume.size ?? '-',
    owner,
  };
}

/** Volumes in use first, then by project and name. */
export function sortVolumes(volumes: readonly Volume[]): Volume[] {
  const rank = (volume: Volume): number => ({ running: 0, stopped: 1, unknown: 2, none: 3 })[volume.use] ?? 4;
  return [...volumes].sort((a, b) => rank(a) - rank(b) || (a.owner ?? '').localeCompare(b.owner ?? '') || a.fullName.localeCompare(b.fullName));
}
