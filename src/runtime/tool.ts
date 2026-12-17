/**
 * What a runtime tool is to Portler (RuntimeTool), and helpers the tools in tools/ share. The list of tools is in
 * tools.ts.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ArchiveFormat } from './archive.ts';
import { fetchBytes, fetchText, type Checksum } from './http.ts';
import type { RuntimeTarget } from './platform.ts';
import type { VersionScheme } from './versions.ts';
import { rewriteUrl } from '../net/mirrors.ts';
import { globalStatePath } from '../ports/locations.ts';
import { fnv1aBase36 } from '../util/hash.ts';
import type { EnvMap } from '../types/index.ts';

/** One published file of a release. A release may need several, unpacked into one folder (Rust's components). */
export interface Artifact {
  url: string;
  /** Not set for a file only `verify` checks (Swift's signature); such a file cannot go into a generated image. */
  checksum?: Checksum;
  /** `file` for a bare program, written into the install as `root`. */
  format: ArchiveFormat | 'file';
  /** The folder in the archive that becomes the install folder, `/`-separated; '' for the archive's top. For a `file`,
   * the program's name. */
  root: string;
  /** When the archive holds just one folder, that folder becomes the install: for archives whose layout is not known
   * in advance (a release on a forge). */
  hoist?: boolean;
  /** Paths below `root` to leave out: files that several artifacts of one release all have (Rust's `manifest.in`). */
  skip?: readonly string[];
  /** A further check of the downloaded file on this machine, after its checksum: Zig's minisign signature. A
   * generated image build relies on the checksum alone. Required without a checksum. */
  verify?(file: string, signal?: AbortSignal): Promise<void>;
}

export interface Release {
  /** As the tool's own list writes it, without a `v` or `go` prefix. */
  version: string;
  lts: boolean;
  /** The release notes call it a security release (Node only). */
  security: boolean;
  /** Whether the index lists a build for `target`. */
  has(target: RuntimeTarget): boolean;
  /** Why the release has no build for `target`, when its files say more than "none" (a forge release). */
  missing?(target: RuntimeTarget): string;
  /** Why Portler does not take the build the index lists for `target` (Erlang's builds without a checksum); undefined
   * when there is none, or Portler takes it. `portler lock` names such a machine as left out. */
  unchecked?(target: RuntimeTarget): string | undefined;
  artifacts(target: RuntimeTarget, signal?: AbortSignal): Promise<Artifact[]>;
}

export interface ToolEnv {
  /** Folders to put first on PATH. */
  paths: string[];
  /** Variables that replace the env's. */
  env: EnvMap;
  /** Variables set only when the env has none. */
  defaults: EnvMap;
}

/** An OSV.dev package the runtime's advisories are filed under. */
export interface OsvPackage {
  ecosystem: string;
  name: string;
  version: string;
  /** For a GIT package: the release's tag in that repository. OSV.dev files some advisories by commit only, so
   * `check` also asks about the tag's commit. */
  tag?: string;
}

export interface RuntimeTool {
  name: string;
  /** Where the index and downloads come from: the project's own site. Mirror rules apply when downloading (src/net/mirrors.ts). */
  source(): string;
  /** The release list for `target`; most tools have one list for every machine. */
  indexUrl(target: RuntimeTarget): string;
  /** A selector the tool understands, besides an exact version. */
  validSelector(selector: string): boolean;
  selectorHelp: string;
  /** How versions compare and what a selector matches; plain numbers (versions.ts) when not set. */
  versions?: VersionScheme;
  parseIndex(text: string): Release[];
  /** For a tool that picks the version itself (`mise latest`): the release list's text holding just the release
   * `selector` means, or none. indexUrl is then only a cache key, kept per selector. */
  listVersions?(selector: string, signal?: AbortSignal): Promise<string>;
  /** `lts` and other named selectors; undefined when the selector is a version or prefix. */
  named?(selector: string, releases: readonly Release[]): Release[] | undefined;
  /** Files an install must have, relative to its home, each runnable: what tells a broken download from the tool. */
  bins: readonly string[];
  /** Symlinks the install adds, by path relative to its home, to a target relative to the link: `bunx` → `bun`. */
  links?: Readonly<Record<string, string>>;
  /** Fixes up an install's home before each use, so installs made before the fix get it too (Rust's libLLVM link on
   * macOS). Never throws: a failed fix leaves the install as it was. */
  prepare?(home: string, target: RuntimeTarget): Promise<void>;
  /** The folder inside an install the tool lives in, when it is not the install itself (a macOS JDK's Contents/Home). */
  home?(installDir: string): string;
  /** A command an install runs once in its folder after unpacking, as `[program, ...args]` with the program relative to
   * the folder; an argument `{dir}` stands for the folder the install ends up in (Erlang's `Install`, which writes its paths). */
  setup?(target: RuntimeTarget): readonly string[] | undefined;
  /** Installs `version` into `dir` itself, for a tool another program installs (mise), instead of the release's
   * artifacts. Runs under the install's lock; the install counts once Portler writes its marker after this. */
  install?(dir: string, version: string, signal?: AbortSignal): Promise<void>;
  /** Why no release has a build for `target`, when the tool can say more than that (Swift's Linux distribution). */
  noBuild?(target: RuntimeTarget, release?: Release): string | undefined;
  /** Why Portler installs no release of it on `target` at all, and what to do instead (Swift on macOS). */
  unsupported?(target: RuntimeTarget): string | undefined;
  /** Which of several builds of a version this machine takes (Swift's Linux distribution), kept in a folder of its own. */
  variant?(target: RuntimeTarget): string | undefined;
  /** Its files have no checksum, only a signature checked on this machine (Swift): a lock holds just the version. */
  signedOnly?: boolean;
  /** Why a generated image cannot install the tool at `selector`; not set when it can. */
  imageLimit?(selector: string): string;
  /** The tool it runs on (Maven's Java). This machine may have it outside Portler; a generated image needs its entry. */
  needs?: string;
  /** Debian packages the tool needs at run time in a generated image, besides curl, git and the CA store. */
  aptPackages?: readonly string[];
  env(installDir: string): ToolEnv;
  /** The OSV.dev packages its advisories are filed under; not set when OSV.dev has none for the tool. */
  osv?(version: string): OsvPackage[];
  /** Whether the index marks security releases, which `portler check` looks for. */
  marksSecurityReleases: boolean;
  /** The endoflife.date product and release cycle; not set, or undefined, when endoflife.date has no entry for the
   * tool or this build of it (a Java vendor it does not list). */
  endOfLife?(version: string): { product: string; cycle: string } | undefined;
}

/** The tool's folder below a runtimes folder, as a `:` cannot be in PATH: `github/owner/repo` for `github:owner/repo`,
 * `mise/aqua+cli/cli` for `mise:aqua:cli/cli`. */
export function toolFolder(name: string): string {
  return name.replace(':', '/').replaceAll(':', '+');
}

/** A release has no build for a machine, as opposed to a list that could not be read. */
export class NoDownloadError extends Error {}

/** Portler could not get or check a program of its own that lists and installs the tool (mise), as opposed to a fault
 * of the tool's own list or download. Its message is complete: callers do not put the tool's list in front of it. */
export class InstallerError extends Error {}

/** RuntimeTool.unsupported for a tool whose project publishes no build for musl Linux at all, so no version helps. */
export function noMuslBuilds(tool: string): (target: RuntimeTarget) => string | undefined {
  return (target) =>
    target.libc === 'musl'
      ? `${tool} has no builds for musl Linux (such as Alpine); use a glibc base image such as Debian, or the system's ${tool} without an entry for it`
      : undefined;
}

export function fail(tool: string, version: string, target: RuntimeTarget): Error {
  return new NoDownloadError(`${tool} ${version} has no download for ${target.os}-${target.arch}${target.libc === 'musl' ? ' (musl)' : ''}`);
}

/** Keeps `text` in `file` for later runs. Best effort: a global dir that cannot be written (read-only, full) only
 * means the next run fetches it again. Folders are owner-only and files not writable by others, whatever the umask. */
export async function keepFile(file: string, text: string | Buffer): Promise<void> {
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(temp, text, { mode: 0o644 });
    await fs.rename(temp, file);
  } catch {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

/** A file of one release that never changes, such as its checksums, kept next to the tool's installs: a generated
 * Dockerfile can then be written offline. Keyed by where it really comes from. */
export async function keptText(tool: string, url: string, signal: AbortSignal | undefined, refresh: boolean): Promise<string> {
  const key = fnv1aBase36(rewriteUrl(url));
  const file = globalStatePath('runtimes', ...toolFolder(tool).split('/'), `kept-${key}.txt`);
  if (!refresh) {
    // Portler 0.6, which had no mirror rules, kept Node's checksum lists as `shasums-<key of the URL>.txt`.
    for (const name of [file, path.join(path.dirname(file), `shasums-${fnv1aBase36(url)}.txt`)]) {
      const text = await fs.readFile(name, 'utf8').catch(() => undefined);
      if (text !== undefined) return text;
    }
  }
  const text = await fetchText(url, signal);
  await keepFile(file, text);
  return text;
}

/** keptText for a binary file, such as a signature. */
export async function keptBytes(tool: string, url: string, signal: AbortSignal | undefined, refresh: boolean): Promise<Buffer> {
  const file = globalStatePath('runtimes', ...toolFolder(tool).split('/'), `kept-${fnv1aBase36(rewriteUrl(url))}.bin`);
  if (!refresh) {
    const data = await fs.readFile(file).catch(() => undefined);
    if (data !== undefined) return data;
  }
  const data = await fetchBytes(url, signal);
  await keepFile(file, data);
  return data;
}

/** What `use` makes of a release file's signature, kept (keptBytes): when `use` throws on the kept copy, it gets one
 * read again from the network, since a kept one may be a mirror's error page. */
export async function withKeptSignature<T>(tool: string, url: string, signal: AbortSignal | undefined, use: (signature: Buffer) => T | Promise<T>): Promise<T> {
  try {
    return await use(await keptBytes(tool, url, signal, false));
  } catch (error) {
    if (signal?.aborted) throw error;
    return use(await keptBytes(tool, url, signal, true));
  }
}

/** What `use` makes of a kept file. When the kept copy gives nothing, or is not readable as one (a mirror's error page
 * kept by mistake), the file is read once more from the network. */
export async function keptUsable<T>(tool: string, url: string, signal: AbortSignal | undefined, use: (text: string) => T | undefined): Promise<T | undefined> {
  const kept = await keptText(tool, url, signal, false);
  let readable = true;
  try {
    const value = use(kept);
    if (value !== undefined) return value;
  } catch {
    // Read again below; a fresh copy that still fails says why.
    readable = false;
  }
  let fresh: string;
  try {
    fresh = await keptText(tool, url, signal, true);
  } catch (error) {
    // Offline, a readable copy without the file stays an answer: there is no such download.
    if (readable && !signal?.aborted) return undefined;
    throw error;
  }
  return use(fresh);
}

/** A checksum list as `sha256sum` writes it (`<hex>  <file>` or `<hex> *<file>`, any case): file name to checksum.
 * A file listed twice with two checksums makes the list unusable: neither can be trusted over the other. */
export function parseSums(text: string, hexLength = 64): Map<string, string> {
  const sums = new Map<string, string>();
  const line = new RegExp(`^([0-9a-f]{${hexLength}})\\s+\\*?(\\S+)$`, 'i');
  for (const row of text.split('\n')) {
    const match = line.exec(row.trim());
    if (!match) continue;
    const [, hex, name] = match;
    const known = sums.get(name!);
    if (known !== undefined && known !== hex!.toLowerCase()) throw new Error(`the checksum list names ${JSON.stringify(name)} twice, with two checksums`);
    sums.set(name!, hex!.toLowerCase());
  }
  return sums;
}

const sumLists = new Map<string, Promise<Map<string, string>>>();

/** A release's checksum list (parseSums), kept (keptText) and read once per Portler process unless `refresh`. */
export function keptSums(tool: string, url: string, signal?: AbortSignal, refresh = false, hexLength = 64): Promise<Map<string, string>> {
  let pending = refresh ? undefined : sumLists.get(url);
  if (!pending) {
    pending = keptText(tool, url, signal, refresh).then((text) => parseSums(text, hexLength));
    sumLists.set(url, pending);
    pending.catch(() => sumLists.delete(url));
  }
  return pending;
}

/** The checksum of `file` in the list at `url`. A kept list without it may be a bad answer from earlier: it is read
 * once more before the release counts as having no such file. */
export async function sumOf(tool: string, url: string, file: string, signal?: AbortSignal, hexLength = 64): Promise<string | undefined> {
  return (await keptSums(tool, url, signal, false, hexLength)).get(file) ?? (await keptSums(tool, url, signal, true, hexLength)).get(file);
}
