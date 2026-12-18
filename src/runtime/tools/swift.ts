/**
 * Swift from swift.org: api/v1/install/releases.json lists the releases and the Linux distributions each is built
 * for. A build is for one distribution, and swift.org publishes no checksum for it, only an OpenPGP signature, which
 * is checked against Swift's release keys (pgp-keys.ts). Linux with glibc only: macOS has Swift with Xcode.
 */
import fs from 'node:fs';
import { fetchBytes } from '../http.ts';
import { assertKnownSigner, pinnedKeys, verifyDetached, type PgpKey } from '../pgp.ts';
import { SWIFT_RELEASE_KEYS } from '../pgp-keys.ts';
import { hostTarget, targetName, type RuntimeTarget } from '../platform.ts';
import { fail, NoDownloadError, type Release, type RuntimeTool } from '../tool.ts';
import { isObject } from '../../util/guards.ts';

/** A Linux build: `ubuntu24.04` in file names, `ubuntu2404` in folder names. */
interface Platform {
  token: string;
  dir: string;
  archs: string[];
}

const UBUNTU_CODENAMES: Record<string, string> = { focal: '20.04', jammy: '22.04', noble: '24.04', resolute: '26.04' };
const TOKEN = /^[a-z]+\d+(\.\d+)?$/;

const keys = new Map<string, PgpKey[]>();

/** The builds each release has, by machine (`ubuntu22.04`, `amazonlinux2`), for the error that names them. */
const builds = new WeakMap<Release, (target: RuntimeTarget) => string[]>();

function platformOf(entry: unknown): Platform | undefined {
  if (!isObject(entry) || entry.platform !== 'Linux' || typeof entry.name !== 'string' || !Array.isArray(entry.archs)) return undefined;
  // Only UBI names its folder ("dir": "ubi9"); the others are the name without spaces.
  const token = typeof entry.dir === 'string' ? entry.dir : entry.name.toLowerCase().replace(/\s+/g, '');
  if (!TOKEN.test(token)) return undefined;
  return { token, dir: token.replace('.', ''), archs: entry.archs.filter((arch): arch is string => typeof arch === 'string') };
}

function osRelease(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (match) fields[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, '$2');
  }
  return fields;
}

/** The build this machine needs, as swift.org names it (`ubuntu24.04`): PORTLER_SWIFT_PLATFORM, else /etc/os-release.
 * Undefined when neither names one; it goes into folder names, so only such a name counts. */
export function hostPlatform(env: NodeJS.ProcessEnv = process.env, files = ['/etc/os-release', '/usr/lib/os-release']): string | undefined {
  const chosen = env.PORTLER_SWIFT_PLATFORM?.trim();
  if (chosen) return TOKEN.test(chosen) ? chosen : undefined;
  let text: string | undefined;
  for (const file of files) {
    try {
      text = fs.readFileSync(file, 'utf8');
      break;
    } catch {
      // The next one, as os-release(5) says.
    }
  }
  if (text === undefined) return undefined;
  const token = fromOsRelease(text);
  return token !== undefined && TOKEN.test(token) ? token : undefined;
}

function fromOsRelease(text: string): string | undefined {
  const { ID: id = '', VERSION_ID: version = '', ID_LIKE: like = '', UBUNTU_CODENAME: codename = '' } = osRelease(text);
  const major = version.split('.')[0]!;
  if (id === 'ubuntu') return `ubuntu${version}`;
  if (id === 'debian') return `debian${major}`;
  if (id === 'fedora') return `fedora${major}`;
  if (id === 'amzn') return `amazonlinux${major}`;
  // Swift 5 had builds of its own for CentOS 7 and 8.
  if (id === 'centos' && Number(major) <= 8) return `centos${major}`;
  if (['rhel', 'centos', 'rocky', 'almalinux', 'ol'].includes(id)) return `ubi${major}`;
  // Linux Mint, Pop!_OS and others built on an Ubuntu release, and Raspbian and others on a Debian one.
  const likes = like.split(/\s+/);
  if (likes.includes('ubuntu')) return UBUNTU_CODENAMES[codename] ? `ubuntu${UBUNTU_CODENAMES[codename]}` : undefined;
  if (likes.includes('debian') && /^\d{1,2}$/.test(major)) return `debian${major}`;
  return undefined;
}

const isHost = (target: RuntimeTarget) => targetName(target) === targetName(hostTarget());
const onHost = (target: RuntimeTarget) => isHost(target) && target.os === 'linux' && target.libc !== 'musl';

// has() asks for every platform of every release; the machine does not change while Portler runs.
const hosts = new Map<string, string | undefined>();
function thisPlatform(): string | undefined {
  const key = process.env.PORTLER_SWIFT_PLATFORM ?? '';
  if (!hosts.has(key)) hosts.set(key, hostPlatform());
  return hosts.get(key);
}

/** The official image for a selector: Docker Hub tags Swift by major.minor or full version, never by major alone. */
function swiftImage(selector: string): string {
  if (/^\d+\.\d+(\.\d+)?$/.test(selector)) return `swift:${selector}`;
  return /^\d+$/.test(selector) ? `a swift:${selector}.<minor> tag` : 'swift:latest';
}

export const swift: RuntimeTool = {
  name: 'swift',
  source: () => 'https://download.swift.org',
  indexUrl: () => 'https://www.swift.org/api/v1/install/releases.json',
  validSelector: () => false,
  selectorHelp: 'a version such as 6, 6.0 or 6.0.3',
  parseIndex(text) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('the Swift release list is not a list');
    const base = this.source();
    return parsed.flatMap((entry): Release[] => {
      if (!isObject(entry) || typeof entry.name !== 'string' || !/^\d+(\.\d+){1,2}$/.test(entry.name) || !Array.isArray(entry.platforms)) return [];
      const version = entry.name;
      const platforms = entry.platforms.map(platformOf).filter((platform) => platform !== undefined);
      const arch = (target: RuntimeTarget) => (target.arch === 'arm64' ? 'aarch64' : 'x86_64');
      const release: Release = {
        version,
        lts: false,
        security: false,
        // On this machine, only a build for its distribution counts, so `swift@6` is the newest 6 there is one of.
        has: (target) =>
          target.os === 'linux' &&
          target.libc !== 'musl' &&
          platforms.some((platform) => platform.archs.includes(arch(target)) && (!isHost(target) || platform.token === thisPlatform())),
        async artifacts(target, signal) {
          if (target.os !== 'linux' || target.libc === 'musl') throw fail('swift', version, target);
          // A build is for one distribution, and only this machine's is known.
          if (!isHost(target)) throw new NoDownloadError(`swift ${version} has a build per Linux distribution; Portler only knows this machine's`);
          const wanted = thisPlatform();
          const platform = platforms.find((candidate) => candidate.token === wanted && candidate.archs.includes(arch(target)));
          if (!platform) {
            const offered = platforms.filter((candidate) => candidate.archs.includes(arch(target))).map((candidate) => candidate.token);
            throw new NoDownloadError(
              `swift ${version} has no build for ${wanted ?? 'this Linux distribution'} on ${target.arch}; swift.org builds it for ${offered.join(', ') || 'no Linux'}. Set PORTLER_SWIFT_PLATFORM to one of them to use that build`,
            );
          }
          const suffix = target.arch === 'arm64' ? '-aarch64' : '';
          const stem = `swift-${version}-RELEASE-${platform.token}${suffix}`;
          const url = `${base}/swift-${version}-release/${platform.dir}${suffix}/swift-${version}-RELEASE/${stem}.tar.gz`;
          // Each major version has its own key; a key of another one does not count.
          const major = version.split('.')[0]!;
          if (!keys.has(major)) keys.set(major, pinnedKeys(Object.hasOwn(SWIFT_RELEASE_KEYS, major) ? SWIFT_RELEASE_KEYS[major]! : []));
          const releaseKeys = keys.get(major)!;
          // Read first, so a file Portler cannot check is not downloaded (about 1 GB).
          const signature = await fetchBytes(`${url}.sig`, signal);
          assertKnownSigner(signature, releaseKeys, `${stem}.tar.gz`);
          return [
            {
              url,
              format: 'tar.gz',
              // The signature covers the file, not its name: the folder in it says it is this build.
              root: stem,
              async verify(file) {
                await verifyDetached(file, signature, releaseKeys, `${stem}.tar.gz`);
              },
            },
          ];
        },
      };
      builds.set(release, (target) => platforms.filter((platform) => platform.archs.includes(arch(target))).map((platform) => platform.token));
      return [release];
    });
  },
  marksSecurityReleases: false,
  bins: ['usr/bin/swift'],
  signedOnly: true,
  variant: (target) => (onHost(target) ? thisPlatform() : undefined),
  noBuild(target, release) {
    if (!onHost(target)) return undefined;
    const chosen = process.env.PORTLER_SWIFT_PLATFORM?.trim();
    if (chosen && !TOKEN.test(chosen)) return `PORTLER_SWIFT_PLATFORM is ${JSON.stringify(chosen)}, not a build name such as ubuntu24.04`;
    const offered = release ? builds.get(release)?.(target) : undefined;
    const pick = offered === undefined ? 'a build it has, such as ubuntu24.04' : offered.length > 0 ? `a build it has: ${offered.join(', ')}` : undefined;
    const why = `swift.org has no build of it for ${thisPlatform() ?? 'this Linux distribution'}`;
    // A build for another distribution can need other library versions than this one has.
    return pick ? `${why}. Set PORTLER_SWIFT_PLATFORM to ${pick} (it may need libraries of that distribution)` : `${why}, nor for any other Linux on ${target.arch}`;
  },
  unsupported(target) {
    if (target.os === 'darwin') {
      return 'Portler installs swift on Linux only, and on macOS Swift comes with Xcode, so on this machine a swift entry works only for services that run in Docker with their own image (such as swift:latest)';
    }
    if (target.libc === 'musl') return 'swift.org has no build for musl Linux (such as Alpine); use a glibc distribution, or an image such as swift:latest';
    return undefined;
  },
  imageLimit: (selector) =>
    `a generated image cannot install swift yet, as swift.org publishes no checksum an image build could check; give the service its own image (such as ${swiftImage(selector)}), or run it without Docker or Kubernetes mode`,
  env: (dir) => ({ paths: [`${dir}/usr/bin`], env: {}, defaults: {} }),
};
