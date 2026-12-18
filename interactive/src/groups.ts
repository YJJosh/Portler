// One project, its checkouts under it: `ps --all --json` and `volumes --all --json` say which checkouts belong together.
import path from 'node:path';
import { matchesFilter, projectState, runningServices, shortPath, currentSettings, setLabel, type Checkout, type Project, type Volume } from './data.ts';

/** One checkout of a project that Portler knows. */
export interface Instance {
  project: Project;
  checkout: Checkout;
  /** `main`, the Workler workspace's name or the git worktree's branch. */
  name: string;
  /** 1 for a workspace made inside another listed one, and so on. */
  depth: number;
}

export interface ProjectGroup {
  /** The main checkout's folder, which also identifies the project. */
  main: string;
  name: string;
  instances: Instance[];
  /** The whole project, when a filter left only some of its instances. */
  whole?: ProjectGroup;
}

/** Where a project without a known `checkout` goes: a project of its own. */
function ownCheckout(dir: string, name: string): Checkout {
  return { kind: null, dir, name: path.basename(dir) || dir, project: name, main: dir, source: null, sourceName: null, target: false };
}

/**
 * A name for each checkout of one project, by folder. A repeated one gets its path from the main checkout too, as does
 * a worktree on branch `main`.
 */
function instanceNames(checkouts: readonly Checkout[]): Map<string, string> {
  const byDir = new Map(checkouts.map((checkout) => [checkout.dir, checkout]));
  const plain = (checkout: Checkout): string => (checkout.kind === 'main' ? 'main' : checkout.name ?? path.basename(checkout.dir));
  const count = new Map([['main', 1]]);
  for (const checkout of byDir.values()) count.set(plain(checkout), (count.get(plain(checkout)) ?? 0) + 1);
  return new Map([...byDir].map(([dir, checkout]) => {
    const name = plain(checkout);
    return [dir, dir === checkout.main || count.get(name) === 1 ? name : `${name} (${path.relative(checkout.main, dir)})`];
  }));
}

const STATE_RANK = { running: 0, unknown: 1, stopped: 2, gone: 2 } as const;

/** The main checkout first, then running ones, then by name; a workspace made inside another one follows it. A checkout
 * known by two paths (one a symbolic link) shows once: an action on the project runs there once. */
function ordered(instances: Instance[]): Instance[] {
  const rank = (instance: Instance): number => (instance.checkout.kind === 'main' ? -1 : STATE_RANK[projectState(instance.project)]);
  const sorted = [...instances].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || STATE_RANK[projectState(a.project)] - STATE_RANK[projectState(b.project)] || Number(a.project.dir !== a.checkout.dir) - Number(b.project.dir !== b.checkout.dir) || a.project.dir.localeCompare(b.project.dir));
  const listed = new Set(sorted.map((instance) => instance.checkout.dir));
  const inside = new Map<string, Instance[]>();
  const nested = new Set<Instance>();
  for (const instance of sorted) {
    const { source, main } = instance.checkout;
    if (source === null || source === main || !listed.has(source)) continue;
    inside.set(source, inside.get(source) ?? []);
    inside.get(source)!.push(instance);
    nested.add(instance);
  }
  const result: Instance[] = [];
  const done = new Set<string>();
  const add = (instance: Instance, depth: number): void => {
    if (done.has(instance.checkout.dir)) return;
    done.add(instance.checkout.dir);
    result.push({ ...instance, depth });
    for (const child of inside.get(instance.checkout.dir) ?? []) add(child, depth + 1);
  };
  for (const instance of sorted) if (!nested.has(instance)) add(instance, 0);
  for (const instance of sorted) add(instance, 0);
  return result;
}

/** Running projects first, then by name. */
export function groupProjects(projects: readonly Project[], volumes: readonly Volume[] = []): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  const ofVolumes = new Map(volumes.flatMap((volume) => (volume.owner && volume.checkout ? [[volume.owner, volume.checkout] as const] : [])));
  for (const project of projects) {
    // A gone folder an older Portler ran in: its volumes may still say where it came from.
    const checkout = project.checkout ?? ofVolumes.get(project.dir) ?? ownCheckout(project.dir, project.name);
    const group = groups.get(checkout.main) ?? { main: checkout.main, name: checkout.project, instances: [] };
    groups.set(checkout.main, group);
    group.instances.push({ project, checkout, name: '', depth: 0 });
  }
  const rank = (group: ProjectGroup): number => Math.min(...group.instances.map((instance) => STATE_RANK[projectState(instance.project)]));
  return [...groups.values()]
    .map((group) => {
      const names = instanceNames(group.instances.map((instance) => instance.checkout));
      return { ...group, instances: ordered(group.instances.map((instance) => ({ ...instance, name: names.get(instance.checkout.dir)! }))) };
    })
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.main.localeCompare(b.main));
}

/** The groups and instances a filter keeps: a whole project by its name or folder, else its matching instances. */
export function filterGroups(groups: readonly ProjectGroup[], filter: string): ProjectGroup[] {
  return groups.flatMap((group) => {
    if (matchesFilter(filter, group.name, group.main)) return [group];
    const instances = group.instances.filter((instance) => matchesFilter(filter, instance.name, instance.project.dir));
    return instances.length > 0 ? [{ ...group, instances, whole: group }] : [];
  });
}

/** `2 of 3 running`, `stopped`, or `unknown` when Portler cannot tell. */
export function groupState(group: ProjectGroup): { state: 'running' | 'unknown' | 'stopped'; text: string } {
  const states = group.instances.map((instance) => projectState(instance.project));
  const running = states.filter((state) => state === 'running').length;
  if (running > 0) return { state: 'running', text: `${running} of ${states.length} running` };
  return states.includes('unknown') ? { state: 'unknown', text: 'unknown' } : { state: 'stopped', text: 'stopped' };
}

/** `dir` as seen from the main checkout when it sits beside it (`../shop-search`), else in full. */
function nearPath(dir: string, main: string, home: string): string {
  const relative = path.relative(main, dir);
  return /^\.\.\/[^/]+$/.test(relative) && relative !== '../..' ? relative : shortPath(dir, home);
}

/** Where a project row points: the main checkout's folder. */
export function groupWhere(group: ProjectGroup, home: string): string {
  const main = group.instances.find((instance) => instance.checkout.dir === group.main)?.project;
  return (main?.folder === 'gone' ? 'folder gone  ' : '') + shortPath(group.main, home);
}

/** What kind of checkout an instance is, and its folder where the kind does not give it. */
export function instanceWhere(instance: Instance, home: string): string {
  const { checkout, project } = instance;
  const folder = nearPath(project.dir, checkout.main, home);
  const of = checkout.sourceName ? ` of ${checkout.sourceName}` : '';
  const notes = [
    ...(project.folder === 'gone' ? ['folder gone'] : project.folder === 'unknown' ? ['folder cannot be checked'] : []),
    ...(project.folder === 'present' && project.config.error ? ['portler.yml cannot be loaded'] : []),
    ...(checkout.kind === 'main' ? ['main checkout'] : []),
    ...(checkout.kind === 'worktree' ? [`Git worktree${of}  ${folder}`] : []),
    ...(checkout.kind === 'workspace' ? [`Workler workspace${of}${checkout.target ? `  ${folder}` : ''}`] : []),
    ...(checkout.kind === null && project.dir !== checkout.main ? [folder] : []),
  ];
  return notes.join(', ');
}

export interface InstanceRow {
  state: string;
  services: string;
  volumeSet: string;
  share: string;
}

export function instanceRow(project: Project, volumes: readonly Volume[]): InstanceRow {
  const running = runningServices(project);
  const settings = currentSettings(project, volumes);
  return {
    state: projectState(project),
    services: running.length > 0 ? `${running.length}/${project.services.length}` : '-',
    volumeSet: setLabel(settings.volumeSet),
    share: settings.share ?? '-',
  };
}

export interface VolumeGroup {
  key: string;
  name: string;
  /** The project's main folder, or why there is none. */
  where: string;
  /** The folder `c` copies; undefined for volumes without one. */
  dir: string | undefined;
  volumes: Volume[];
  /** Its checkouts' names, by owner folder. */
  names: Map<string, string>;
  /** The whole project, when a filter left only some of its volumes. */
  whole?: VolumeGroup;
}

/** The checkout a volume belongs to, as the list names it. */
export function volumeInstance(volume: Volume, { names }: Pick<VolumeGroup, 'names'>): string {
  if (volume.ownerKind !== 'folder' || !volume.owner) return '-';
  const name = names.get(volume.owner)!;
  return name + (volume.ownerFolder === 'gone' ? ' (folder gone)' : volume.ownerFolder === 'unknown' ? ' (cannot check)' : '');
}

/** Volumes under their project, projects with volumes in use first; in each, the main checkout's volumes first. */
export function groupVolumes(volumes: readonly Volume[], home: string): VolumeGroup[] {
  const groups = new Map<string, VolumeGroup>();
  const place = (volume: Volume): Omit<VolumeGroup, 'volumes' | 'names'> => {
    if (volume.ownerKind === 'folder' && volume.owner) {
      const checkout = volume.checkout ?? ownCheckout(volume.owner, path.basename(volume.owner) || volume.owner);
      return { key: checkout.main, name: checkout.project, where: shortPath(checkout.main, home), dir: checkout.main };
    }
    if (volume.ownerKind === 'name' && volume.owner) return { key: `name:${volume.owner}`, name: volume.owner, where: 'production name', dir: undefined };
    const unread = volume.ownerKind === 'unknown';
    return { key: unread ? 'unread' : 'unlabelled', name: unread ? '(labels unread)' : '(no owner)', where: unread ? 'labels could not be read' : 'no Portler label', dir: undefined };
  };
  for (const volume of volumes) {
    const at = place(volume);
    const group = groups.get(at.key);
    if (group) group.volumes.push(volume);
    else groups.set(at.key, { ...at, volumes: [volume], names: new Map() });
  }
  const order = (volume: Volume, group: VolumeGroup): string => `${volume.checkout?.kind === 'main' ? 0 : 1} ${volumeInstance(volume, group)} ${volume.owner ?? ''}`;
  const rank = (group: VolumeGroup): number => (group.volumes.some(inUse) ? 0 : 1);
  return [...groups.values()]
    .map((group) => {
      const owned = group.volumes.flatMap((volume) => (volume.ownerKind === 'folder' && volume.owner ? [[volume.owner, volume.checkout ?? ownCheckout(volume.owner, '')] as const] : []));
      const byDir = instanceNames(owned.map(([, checkout]) => checkout));
      const gone = group.volumes.some((volume) => volume.ownerFolder === 'gone' && volume.owner === group.dir) ? 'folder gone  ' : '';
      const named = { ...group, where: gone + group.where, names: new Map(owned.map(([owner, checkout]) => [owner, byDir.get(checkout.dir)!])) };
      return { ...named, volumes: [...group.volumes].sort((a, b) => order(a, named).localeCompare(order(b, named)) || a.fullName.localeCompare(b.fullName)) };
    })
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
}

function inUse(volume: Volume): boolean {
  return volume.use !== 'none';
}

export function filterVolumeGroups(groups: readonly VolumeGroup[], filter: string): VolumeGroup[] {
  return groups.flatMap((group) => {
    if (matchesFilter(filter, group.name, group.dir ?? null)) return [group];
    const volumes = group.volumes.filter((volume) => matchesFilter(filter, volume.fullName, volume.owner, volume.volumeSet, volumeInstance(volume, group)));
    return volumes.length > 0 ? [{ ...group, volumes, whole: group }] : [];
  });
}

/** `5 volumes, 2 in use`. */
export function volumeGroupState(group: VolumeGroup): { used: boolean; text: string } {
  const count = group.volumes.length;
  const used = group.volumes.filter(inUse).length;
  return { used: used > 0, text: `${count} volume${count === 1 ? '' : 's'}, ${used === 0 ? 'none' : used} in use` };
}
