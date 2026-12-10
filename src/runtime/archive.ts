/**
 * Unpacks a runtime's archive (tar.gz, tar.xz or zip) with Node alone. Only what a runtime archive holds is accepted:
 * files, folders, symlinks and hardlinks. The entries below `root` land in the target; folders above it are left out,
 * and so is anything beside it. A path or link that would land outside the target, or a write through a symlink the
 * archive made, fails the whole unpack.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { tarEntries } from './tar.ts';
import { zipEntries } from './zip.ts';
import { writeAll } from '../util/write-all.ts';

export type ArchiveFormat = 'tar.gz' | 'tar.xz' | 'zip';

export interface ArchiveEntry {
  type: 'file' | 'dir' | 'symlink' | 'hardlink';
  name: string;
  /** The target of a symlink or hardlink. */
  link: string;
  mode: number;
  size: number;
  /** A file's bytes; read before asking for the next entry. */
  content(): AsyncIterable<Buffer>;
}

export interface ArchiveLayout {
  /** The folder in the archive that becomes the target, `/`-separated; '' for the archive's top. A first part `*` is
   * the archive's top folder, whatever its name, for archives named after their build: `*`, or `*` then `/Contents/Home`. */
  root: string;
  /** Paths below `root` to leave out, such as an installer's own files. */
  skip?: readonly string[];
  /** Whether the disk treats two spellings of a name as one; found out on the target folder when not set. */
  foldsNames?: boolean;
  /** What earlier archives unpacked into the same target (Rust's components): links and names are checked across all. */
  shared?: UnpackState;
}

/** The links and spellings an unpack made, for the next archive into the same folder. */
export interface UnpackState {
  symlinks: Map<string, string>;
  linkNames: string[];
  spellings: Map<string, string>;
  spellingText: number;
}

export function unpackState(): UnpackState {
  return { symlinks: new Map(), linkNames: [], spellings: new Map(), spellingText: 0 };
}

function parts(name: string): string[] {
  return name.split('/').filter((part) => part !== '' && part !== '.');
}

/** The entry's path below `root`, '' for `root` or a folder above it, undefined beside it; throws for a path out of
 * the archive. */
function innerPath(name: string, root: readonly string[]): string | undefined {
  const own = parts(name);
  if (name.startsWith('/') || own.includes('..')) throw new Error(`the archive has an entry outside its folder: ${name}`);
  const shared = Math.min(own.length, root.length);
  for (let i = 0; i < shared; i += 1) if (own[i] !== root[i]) return undefined;
  return own.length <= root.length ? '' : own.slice(root.length).join('/');
}

// macOS disks ignore case and Unicode normalization by default, so `E/x` there goes through a link named `e`. On such a
// disk paths are compared folded, and an archive with two spellings of one folded path is refused. A disk that keeps
// them apart (Linux) compares paths as written: Python's builds hold both `E/Eterm` and `e/eterm`.
// Upper then lower case also joins ς/σ, ſ/s and ϐ/β, as Unicode case folding does; folding too much only refuses more.
// Repeated until stable: ẞ folds to ß, which folds on to ss.
function fold(inner: string): string {
  let folded = inner;
  for (let previous = ''; previous !== folded; ) {
    previous = folded;
    folded = folded.normalize('NFC').toUpperCase().toLowerCase();
  }
  return folded;
}

/** Whether the disk at `dir` treats two spellings of a name as one: case (É, é) or Unicode form (É, E + ◌́). */
async function diskFoldsNames(dir: string): Promise<boolean> {
  const name = `.portler-probe-${process.pid}-${Math.random().toString(36).slice(2)}-`;
  const probe = path.join(dir, `${name}\u00c9`);
  await fs.writeFile(probe, '', { flag: 'wx' });
  try {
    for (const twin of [`${name}\u00e9`, `${name}E\u0301`]) {
      if (await fs.lstat(path.join(dir, twin)).then(() => true, () => false)) return true;
    }
    return false;
  } finally {
    await fs.rm(probe, { force: true });
  }
}

/** Whether following the link at `linkPath`, and every archive link it leads through, stays below the target.
 * `links` maps paths, as `key` writes them, to link targets. */
function staysInside(links: ReadonlyMap<string, string>, linkPath: string, key: (inner: string) => string): boolean {
  const resolved: string[] = [];
  let pending = [...linkPath.split('/').slice(0, -1), ...links.get(key(linkPath))!.split('/')];
  let hops = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (resolved.length === 0) return false;
      resolved.pop();
      continue;
    }
    resolved.push(part);
    const link = links.get(key(resolved.join('/')));
    if (link === undefined) continue;
    // A loop never stays anywhere; the OS gives up after a similar count.
    if ((hops += 1) > 40) return false;
    resolved.pop();
    pending = [...link.split('/'), ...pending];
  }
  return true;
}

/** More files than any runtime has (a .NET SDK has about 10,000), and more bytes than any unpacks to. */
const MAX_ENTRIES = 500_000;
const MAX_UNPACKED_BYTES = 8 * 1024 ** 3;
/** Linux's PATH_MAX; a longer name or link target cannot be made anyway. */
const MAX_PATH_LENGTH = 4096;
/** The text the spelling check keeps of every path's folders: far above a .NET SDK's few MB. */
const MAX_SPELLING_TEXT = 128 * 1024 ** 2;

/** Writes `entries` into `target`, an existing folder, as `layout` says. */
export async function unpackEntries(entries: AsyncIterable<ArchiveEntry>, target: string, layout: ArchiveLayout): Promise<void> {
  const root = parts(layout.root);
  const anyTop = root[0] === '*';
  const skip = new Set(layout.skip ?? []);
  const realTarget = await fs.realpath(target);
  const key = (layout.foldsNames ?? (await diskFoldsNames(target))) ? fold : (inner: string) => inner;
  const madeDirs = new Set<string>();
  // The disk has the last word: whatever the name checks miss, a folder is only made below a real path inside the target.
  const makeDir = async (dir: string): Promise<void> => {
    if (madeDirs.has(dir)) return;
    let existing = dir;
    while (!(await fs.lstat(existing).then(() => true, () => false))) existing = path.dirname(existing);
    const real = await fs.realpath(existing).catch(() => '');
    if (real !== realTarget && !real.startsWith(`${realTarget}${path.sep}`)) throw new Error(`the archive writes through a link it made: ${path.relative(target, dir)}`);
    await fs.mkdir(dir, { recursive: true, mode: 0o755 });
    madeDirs.add(dir);
  };
  const state = layout.shared ?? unpackState();
  const { symlinks, linkNames, spellings } = state;
  const checkSpelling = (inner: string): void => {
    const segments = inner.split('/');
    for (let i = 1; i <= segments.length; i += 1) {
      const exact = segments.slice(0, i).join('/');
      const seen = spellings.get(key(exact));
      if (seen === undefined) {
        // Every folder of every path is kept: many deep paths would fill the memory.
        if ((state.spellingText += 2 * exact.length) > MAX_SPELLING_TEXT) throw new Error('the archive has more and deeper paths than any runtime');
        spellings.set(key(exact), exact);
      } else if (seen !== exact) throw new Error(`the archive has paths that differ only in case or Unicode form: ${seen} and ${exact}`);
    }
  };
  const throughSymlink = (inner: string): boolean => {
    const segments = key(inner).split('/');
    return segments.some((_, i) => symlinks.has(segments.slice(0, i + 1).join('/')));
  };
  let unpacked = 0;
  let seen = 0;
  let bytes = 0;
  for await (const entry of entries) {
    if ((seen += 1) > MAX_ENTRIES) throw new Error(`the archive has more than ${MAX_ENTRIES} entries`);
    if ((bytes += entry.size) > MAX_UNPACKED_BYTES) throw new Error(`the archive unpacks to more than ${MAX_UNPACKED_BYTES} bytes`);
    if (entry.name.length > MAX_PATH_LENGTH || entry.link.length > MAX_PATH_LENGTH) throw new Error(`the archive has a name or link longer than ${MAX_PATH_LENGTH} characters`);
    // The first entry with a folder names the top folder; one beside it is left out like anything else beside root.
    if (anyTop && root[0] === '*') {
      const top = parts(entry.name)[0];
      if (top !== undefined && (parts(entry.name).length > 1 || entry.type === 'dir')) root[0] = top;
    }
    const inner = root[0] === '*' ? undefined : innerPath(entry.name, root);
    if (inner === undefined || inner === '' || skip.has(inner)) continue;
    checkSpelling(inner);
    if (throughSymlink(inner)) throw new Error(`the archive writes through a link it made: ${entry.name}`);
    const destination = path.join(target, ...inner.split('/'));
    unpacked += 1;

    if (entry.type === 'dir') {
      await makeDir(destination);
    } else if (entry.type === 'file') {
      await makeDir(path.dirname(destination));
      // `wx`: a second entry for a path fails instead of writing through what the first made.
      const handle = await fs.open(destination, 'wx', entry.mode & 0o111 ? 0o755 : 0o644);
      try {
        for await (const piece of entry.content()) await writeAll(handle, piece);
      } finally {
        await handle.close();
      }
    } else if (entry.type === 'symlink') {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(inner), entry.link));
      if (entry.link === '' || entry.link.startsWith('/') || resolved === '..' || resolved.startsWith('../')) {
        throw new Error(`the archive has a link pointing outside its folder: ${entry.name} -> ${entry.link}`);
      }
      await makeDir(path.dirname(destination));
      await fs.symlink(entry.link, destination);
      symlinks.set(key(inner), entry.link);
      linkNames.push(inner);
    } else {
      const source = innerPath(entry.link, root);
      if (source === undefined || source === '' || throughSymlink(source)) throw new Error(`the archive has a hard link it cannot unpack: ${entry.name} -> ${entry.link}`);
      await makeDir(path.dirname(destination));
      await makeDir(path.dirname(path.join(target, ...source.split('/'))));
      await fs.link(path.join(target, ...source.split('/')), destination);
    }
  }
  if (unpacked === 0) throw new Error(`the archive has nothing under "${layout.root}/"`);
  // Each link was checked alone; together, one can lead through another out of the target.
  for (const linkPath of linkNames) {
    if (!staysInside(symlinks, linkPath, key)) throw new Error(`the archive has a link leading outside its folder: ${linkPath} -> ${symlinks.get(key(linkPath))}`);
  }
}

/** Unpacks `archive` into `target`, an existing folder. */
function entriesOf(archive: string, format: ArchiveFormat): AsyncIterable<ArchiveEntry> {
  return format === 'zip' ? zipEntries(archive) : tarEntries(archive, format === 'tar.gz' ? 'gzip' : 'xz');
}

export async function extractArchive(archive: string, format: ArchiveFormat, target: string, layout: ArchiveLayout): Promise<void> {
  await unpackEntries(entriesOf(archive, format), target, layout);
}

/** The folder every entry of the archive is in, or '' when its top holds more than one thing. Reads the archive once. */
export async function singleTopFolder(archive: string, format: ArchiveFormat): Promise<string> {
  let top: string | undefined;
  let seen = 0;
  for await (const entry of entriesOf(archive, format)) {
    if ((seen += 1) > MAX_ENTRIES) throw new Error(`the archive has more than ${MAX_ENTRIES} entries`);
    const [first, ...rest] = parts(entry.name);
    if (first === undefined) continue;
    if ((rest.length === 0 && entry.type !== 'dir') || (top !== undefined && top !== first)) return '';
    top = first;
  }
  return top ?? '';
}
