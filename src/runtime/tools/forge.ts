/**
 * Any tool published as release files on GitHub, GitLab or a Forgejo forge (Codeberg): `github:owner/repo@1.2`. The
 * release list is the forge's API, the file the one built for this machine, checked against the forge's own digest
 * (GitHub) or the release's checksum file.
 */
import type { ArchiveFormat } from '../archive.ts';
import type { RuntimeTarget } from '../platform.ts';
import { fail, keptUsable, NoDownloadError, parseSums, type Artifact, type Release, type RuntimeTool } from '../tool.ts';

type Forge = 'github' | 'gitlab' | 'forgejo';

/** `github:owner/repo`, `gitlab:group/sub/project`, `forgejo:owner/repo` (Codeberg), or the last two with a host first
 * (`forgejo:git.example.com/owner/repo`). */
const NAME = /^(github|gitlab|forgejo):([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)$/;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

interface ReleaseFile {
  name: string;
  url: string;
  /** `sha256:<hex>`, as GitHub states it for each file. */
  digest?: string;
}

interface ForgeRelease {
  tag: string;
  files: ReleaseFile[];
}

interface Place {
  forge: Forge;
  /** `owner/repo` or `group/sub/project`. */
  path: string;
  host: string;
}

function place(name: string): Place | undefined {
  const match = NAME.exec(name);
  if (!match) return undefined;
  const forge = match[1] as Forge;
  const parts = match[2]!.split('/');
  // The parts become folders.
  if (parts.some((part) => part === '.' || part === '..')) return undefined;
  // A first part that looks like a host, with a project after it, is the forge's host; GitHub is only ever github.com.
  const hasHost = forge !== 'github' && HOST.test(parts[0]!) && parts.length >= 3;
  const repo = hasHost ? parts.slice(1) : parts;
  if (forge !== 'gitlab' && repo.length !== 2) return undefined;
  const host = hasHost ? parts[0]! : { github: 'github.com', gitlab: 'gitlab.com', forgejo: 'codeberg.org' }[forge];
  return { forge, path: repo.join('/'), host };
}

function listUrl({ forge, path, host }: Place): string {
  if (forge === 'github') return `https://api.github.com/repos/${path}/releases?per_page=100`;
  if (forge === 'gitlab') return `https://${host}/api/v4/projects/${encodeURIComponent(path)}/releases?per_page=100`;
  return `https://${host}/api/v1/repos/${path}/releases?limit=50`;
}

function objects(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null) : [];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The forge's answer, as releases with their files. Drafts, prereleases and GitLab's upcoming releases are left out. */
function parseReleases(forge: Forge, body: string): ForgeRelease[] {
  const parsed = JSON.parse(body) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`the ${forge} release list is not a list`);
  return objects(parsed).flatMap((release): ForgeRelease[] => {
    const tag = text(release.tag_name);
    if (!tag || release.draft === true || release.prerelease === true || release.upcoming_release === true) return [];
    const assets = forge === 'gitlab' ? objects((release.assets as Record<string, unknown> | undefined)?.links) : objects(release.assets);
    const files = assets.flatMap((asset): ReleaseFile[] => {
      const url = forge === 'gitlab' ? (text(asset.direct_asset_url) ?? text(asset.url)) : text(asset.browser_download_url);
      // A GitLab link's name is free text ("Linux amd64"); its URL ends in the file's name.
      const name = forge === 'gitlab' && url ? fileNameOf(url) : text(asset.name);
      if (!name || !url) return [];
      const digest = text(asset.digest);
      return [{ name, url, ...(digest ? { digest } : {}) }];
    });
    return [{ tag, files }];
  });
}

function fileNameOf(url: string): string | undefined {
  try {
    return text(decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? ''));
  } catch {
    return undefined;
  }
}

// A prerelease part with more `-` in it needs a letter (`-rc-1`, `-1.beta-2`), so a date is no version 2024 (`2024-01-15`).
const VERSION = /^v?(\d+(?:\.\d+)*(?:-[0-9A-Za-z.]+|-(?=[0-9A-Za-z.-]*[A-Za-z])[0-9A-Za-z][0-9A-Za-z.-]*)?)(?:\+[A-Za-z0-9.-]*)?$/;

/** `1.2.3` for the tags `v1.2.3`, `1.2.3`, `jq-1.7.1`, `sqlite3-1.2.3`, `k9s-v1.2.3` or `v1.2.3+build.4`: the version
 * starts the tag or follows a `-`, `_`, `/` or `@` after a name, never inside a number or date (`2024-05-01`). */
export function tagVersion(tag: string): string | undefined {
  for (let at = 0; at < tag.length; at += 1) {
    if (at > 0 && !'-_/@'.includes(tag[at - 1]!)) continue;
    if (at > 0 && /^(\d|v\d+$)/.test(tag.slice(0, at - 1).split(/[-_/@.]/).at(-1)!)) continue;
    const version = VERSION.exec(tag.slice(at))?.[1];
    if (version !== undefined) return version;
  }
  return undefined;
}

// --------------------------------------------------------------------------------------------------- which file

const CHECKSUM_LIST = /(^|[-_.])(checksums?|sha256(sums?)?|shasums?(256)?)(\.txt)?$/i;
const CHECKSUM_FILE = new RegExp(`${CHECKSUM_LIST.source}|\\.(sha256|sha256sum)$`, 'i');
// Names are read as parts between `-`, `_` and `.`, so a project called `linuxkit` is not a Linux build.
const part = (words: string): RegExp => new RegExp(`(^|[-_.])(${words})(?=[-_.]|$)`, 'i');
// A musl build is a Linux build even when only its C library is named (`wasmtime-…-x86_64-musl`, `pkl-alpine-…`).
const MUSL = 'musl(\\d[\\d.]*)?|alpine|linuxstatic';
const OS: Record<RuntimeTarget['os'], RegExp> = { linux: part(`linux|${MUSL}`), darwin: part('darwin|mac|mac-?os|macosx?|osx|apple') };
const ARCH: Record<RuntimeTarget['arch'], RegExp> = { x64: part('x86[_-]64|amd64|x64|intel'), arm64: part('aarch64|arm64|apple[_-]silicon') };
// Other machines and systems than Portler's: a name with one of these is not for this one.
const OTHER_ARCH = part('i[3-6]86|x86(?![_-]64)|386|x32|armv?[5-7]l?|armv[5-7]h?[fl]?|armhf|armel|arm|s390x|ppc64(le)?|ppc|riscv64|mips\\w*|loong\\w*');
const OTHER_OS = part('windows|win(32|64)?|freebsd|netbsd|openbsd|android|illumos|solaris|dragonfly|ios|tvos|watchos|visionos|xros|ohos|uclibc\\w*|gnux32|gnuabi\\w*|muslabi\\w*');

/** The archive format of `name`, `file` for a bare program, or undefined for anything else (another archive, a
 * signature, a package). */
export function fileFormat(name: string): ArchiveFormat | 'file' | undefined {
  if (/\.(tar\.gz|tgz)$/i.test(name)) return 'tar.gz';
  if (/\.(tar\.xz|txz)$/i.test(name)) return 'tar.xz';
  if (/\.zip$/i.test(name)) return 'zip';
  // A bare program has no extension: after its last dot comes a version part (`tool-1.2.3-linux-amd64`), or the
  // system or machine (`sops-v3.9.0.linux.amd64`).
  const last = `.${name.split('.').at(-1)}`;
  if ([OS.linux, OS.darwin, ARCH.x64, ARCH.arm64].some((word) => word.test(last))) return 'file';
  return /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*$/.test(name) ? undefined : 'file';
}

/** The name a bare program gets: its file name up to the version, system or machine part (`forgejo-runner` for
 * `forgejo-runner-13.3.0-linux-amd64`, `jq` for `jq-linux-amd64`), else the project's. */
export function programName(file: string, project: string): string {
  const stop = [...file.matchAll(/[^-_.]+/g)].find(({ 0: piece, index }) => /^v?\d/.test(piece) || [OS.linux, OS.darwin, ARCH.x64, ARCH.arm64].some((word) => word.test(piece)) || (index > 0 && /^(x86|unknown|static|musl|gnu|apple|pc|universal)$/i.test(piece)));
  const name = file.slice(0, stop ? Math.max(stop.index - 1, 0) : file.length);
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ? name : project;
}

/** The release file built for `target`, by its name: the right system and machine, musl or not, an archive before a
 * bare program. Undefined when there is none; an error when two fit equally well. */
export function pickFile(files: readonly ReleaseFile[], target: RuntimeTarget, project = ''): ReleaseFile | undefined {
  const scored = files.flatMap((file) => {
    const { name } = file;
    const format = fileFormat(name);
    // Markers are read after the project's name, which may hold one (serve-static, alpine-tool, universaltool).
    const rest = name.toLowerCase().startsWith(project.toLowerCase()) ? name.slice(project.length) : name;
    const otherOs = target.os === 'linux' ? OS.darwin : OS.linux;
    // A file with a `lib` or `libs` part holds libraries (duckdb's static-libs), not the program.
    if (!format || CHECKSUM_FILE.test(name) || OTHER_OS.test(rest) || otherOs.test(rest) || !OS[target.os].test(rest) || part('libs?').test(rest)) return [];
    const otherArch = target.arch === 'x64' ? ARCH.arm64 : ARCH.x64;
    if (otherArch.test(rest) || OTHER_ARCH.test(rest)) return [];
    // The machine has to be named, but a macOS build may be for both (`universal`, `universal2`, goreleaser's `all`).
    if (!ARCH[target.arch].test(rest) && !(target.os === 'darwin' && part('universal2?|all').test(rest))) return [];
    // A C library may carry its version (`glibc2.17`).
    const gnu = part('(gnu|glibc)(\\d[\\d.]*)?').test(rest);
    const musl = part(MUSL).test(rest) || (part('static').test(rest) && !gnu);
    // A musl or static build also runs on glibc, but a gnu one not on musl. Most unnamed ones are static Go programs.
    if (target.libc === 'musl' && gnu) return [];
    const stem = name.replace(/\.(tar\.gz|tgz|tar\.xz|txz|zip)$/i, '');
    const program = programName(name, '').toLowerCase();
    const own = program === project.toLowerCase() ? 2 : /^[-_.]/.test(program.slice(project.length)) && program.startsWith(project.toLowerCase()) ? 1 : 0;
    // In order: the machine named, the C library, the project's own program (deno before denort, then duckdb_cli),
    // an archive, the fewest extra words among those (cosign before cosign-…-pkcs11key), then tar.gz, tar.xz, zip
    // for the same file only; other programs stay a tie.
    const rank = [
      ARCH[target.arch].test(rest) ? 1 : 0,
      (target.libc === 'musl' ? musl : !musl) ? 1 : 0,
      own,
      format === 'file' ? 0 : 1,
      own > 0 ? -stem.replace(/x86[-_]64/gi, 'x64').split(/[-_.]/).length : 0,
      ['zip', 'tar.xz', 'tar.gz'].indexOf(format),
    ];
    return [{ file, stem, rank }];
  });
  // yq ships `yq_linux_amd64` bare and as `yq_linux_amd64.tar.gz` with only that file in it: the bare one is named.
  const bare = new Set(scored.filter((entry) => fileFormat(entry.file.name) === 'file').map((entry) => entry.file.name));
  const fits = scored.filter((entry) => bare.has(entry.file.name) || !bare.has(entry.stem));
  const order = (a: number[], b: number[]) => a.findIndex((value, i) => value !== b[i]);
  const better = (a: number[], b: number[]) => order(a, b) >= 0 && a[order(a, b)]! > b[order(a, b)]!;
  const best = fits.reduce<number[] | undefined>((found, entry) => (found === undefined || better(entry.rank, found) ? entry.rank : found), undefined);
  const same = (a: number[], b: number[]) => a.slice(0, -1).every((value, i) => value === b[i]);
  const near = fits.filter((entry) => best !== undefined && same(entry.rank, best));
  const top = new Set(near.map((entry) => entry.stem)).size > 1 ? near : fits.filter((entry) => best !== undefined && order(entry.rank, best) < 0);
  // The same file under two names (jq-osx-amd64 and jq-macos-amd64) is no choice.
  if (top.length > 1 && top.every((entry) => entry.file.digest !== undefined && entry.file.digest === top[0]!.file.digest)) return top[0]!.file;
  if (top.length > 1) throw new TiedFilesError(top.map((entry) => entry.file));
  return top[0]?.file;
}

/** Two or more files fit a machine equally well; `files` in the order pickFile ranks them. */
export class TiedFilesError extends NoDownloadError {
  readonly files: readonly ReleaseFile[];

  constructor(files: readonly ReleaseFile[]) {
    super(`more than one file fits this machine: ${files.map((file) => file.name).join(', ')}`);
    this.files = files;
  }
}

// ----------------------------------------------------------------------------------------------------------- tool

/** The checksum of `file`: GitHub's digest of it, else the line for it in a checksum file of the release. Only
 * `<file>.sha256` may hold a checksum without a name, and then nothing else. */
async function checksumOf(tool: string, release: ForgeRelease, file: ReleaseFile, signal?: AbortSignal): Promise<string> {
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(file.digest ?? '')?.[1];
  if (digest) return digest.toLowerCase();
  const sidecarOf = (list: ReleaseFile) => list.name.replace(/\.sha256(sum)?$/i, '');
  // The file's own checksum file first, then the release's lists (`checksums.txt`, `checksums.sha256`); never
  // another file's own one, even when that file is not in the release.
  const lists = release.files.filter((list) => CHECKSUM_FILE.test(list.name) && (sidecarOf(list) === file.name || CHECKSUM_LIST.test(sidecarOf(list))));
  for (const list of lists.sort((a, b) => Number(sidecarOf(b) === file.name) - Number(sidecarOf(a) === file.name))) {
    const hex = await keptUsable(tool, list.url, signal, (body) => {
      const sums = parseSums(body);
      const named = new Set([sums.get(file.name), sums.get(`./${file.name}`)].filter((value) => value !== undefined));
      if (named.size > 1) throw new Error(`${list.name} names ${file.name} twice, with two checksums`);
      return [...named][0] ?? (sidecarOf(list) === file.name ? /^([0-9a-f]{64})$/i.exec(body.trim())?.[1]?.toLowerCase() : undefined);
    });
    if (hex) return hex;
  }
  throw new NoDownloadError(`${tool} ${release.tag}: ${file.name} has no checksum (no digest from the forge, no checksum file in the release); Portler does not install a file it cannot check`);
}

const tools = new Map<string, RuntimeTool>();

/** The tool for a forge entry's name, or undefined when `name` is not one. */
export function forgeTool(name: string): RuntimeTool | undefined {
  const where = place(name);
  if (!where) return undefined;
  const known = tools.get(name);
  if (known) return known;
  const program = where.path.split('/').at(-1)!;
  const tool: RuntimeTool = {
    name,
    source: () => `https://${where.forge === 'github' ? 'api.github.com' : where.host}`,
    indexUrl: () => listUrl(where),
    validSelector: () => false,
    selectorHelp: `a version of its releases on ${where.host}, such as 1, 1.2 or 1.2.3`,
    parseIndex(body) {
      const seen = new Set<string>();
      return parseReleases(where.forge, body).flatMap((release): Release[] => {
        const version = tagVersion(release.tag);
        if (version === undefined || seen.has(version)) return [];
        seen.add(version);
        tags.set(`${name}@${version}`, release.tag);
        return [
          {
            version,
            lts: false,
            security: false,
            has: (target) => {
              try {
                return pickFile(release.files, target, program) !== undefined;
              } catch {
                // Two files fit: artifacts() says which.
                return true;
              }
            },
            missing: (target) => {
              const files = release.files.filter((file) => !CHECKSUM_FILE.test(file.name)).map((file) => file.name);
              if (files.length === 0) return 'the release has no files';
              const shown = files.length > 8 ? `${files.slice(0, 8).join(', ')} and ${files.length - 8} more` : files.join(', ');
              return `none of its files (${shown}) is an archive or program for ${target.os} ${target.arch}${target.libc === 'musl' ? ' musl' : ''} by its name`;
            },
            async artifacts(target, signal) {
              let file: ReleaseFile | undefined;
              let hex: string | undefined;
              try {
                file = pickFile(release.files, target, program);
              } catch (error) {
                // Older releases get no digest from GitHub: the release's checksum file can still show one file under two names.
                // Files of one name (GitLab links) share its line, which proves nothing.
                const named = error instanceof TiedFilesError && new Set(error.files.map((tied) => tied.name)).size === error.files.length;
                const unchecked = (failure: unknown) => {
                  if (failure instanceof NoDownloadError) return undefined;
                  throw failure;
                };
                const sums = named ? await Promise.all((error as TiedFilesError).files.map((tied) => checksumOf(name, release, tied, signal).catch(unchecked))) : [];
                if (sums.length > 0 && sums[0] !== undefined && sums.every((value) => value === sums[0])) {
                  file = (error as TiedFilesError).files[0]!;
                  hex = sums[0];
                } else {
                  // As NoDownloadError, so an image for both machines keeps the one that has a clear file.
                  throw new NoDownloadError(`${name} ${version}: ${(error as Error).message}`);
                }
              }
              if (!file) throw fail(name, version, target);
              const format = fileFormat(file.name)!;
              const checksum = { algorithm: 'sha256' as const, hex: hex ?? await checksumOf(name, release, file, signal) };
              // A bare program keeps the start of its name; an archive's single top folder, if it has one, is the install.
              const artifact: Artifact = format === 'file' ? { url: file.url, checksum, format, root: programName(file.name, program) } : { url: file.url, checksum, format, root: '', hoist: true };
              return [artifact];
            },
          },
        ];
      });
    },
    marksSecurityReleases: false,
    bins: [],
    // Where an archive keeps its programs differs by project: both its top and its bin folder go on PATH.
    env: (dir) => ({ paths: [`${dir}/bin`, dir], env: {}, defaults: {} }),
    ...(where.forge === 'github' || where.host === 'gitlab.com' || where.host === 'codeberg.org'
      ? { osv: (version: string) => [{ ecosystem: 'GIT', name: `https://${where.host}/${where.path}`, version, tag: tagOf(name, version) }] }
      : {}),
  };
  tools.set(name, tool);
  return tool;
}

// The tag each version came from, as the release list gave it: OSV.dev's GIT entries go by tag.
const tags = new Map<string, string>();
function tagOf(name: string, version: string): string {
  return tags.get(`${name}@${version}`) ?? `v${version}`;
}
