/**
 * Java: mise's JVM list per machine (mise-java.jdx.dev/jvm/ga/<os>/<arch>.json) names every vendor's builds with their
 * download and checksum; the files come from each vendor. A version is `<vendor>-<version>` (`temurin-21.0.9+10.0.LTS`);
 * a selector without a vendor means Eclipse Temurin.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fail, type Artifact, type Release, type RuntimeTool } from '../tool.ts';
import type { Checksum } from '../http.ts';
import type { RuntimeTarget } from '../platform.ts';
import { compareVersions, matchesSelector, type VersionScheme } from '../versions.ts';
import { isObject } from '../../util/guards.ts';

const DEFAULT_VENDOR = 'temurin';

/** `temurin-21.0.9+10.0.LTS` → temurin, 21.0.9+10.0.LTS. Vendors may have a dash (`graalvm-community`); versions start with a digit. */
function splitId(id: string): { vendor: string; version: string } {
  const match = /^([a-z][a-z-]*?)-(\d.*)$/.exec(id);
  return match ? { vendor: match[1]!, version: match[2]! } : { vendor: DEFAULT_VENDOR, version: id };
}

/** `8u302` is how Java 8 names 8.0.302, in selectors and in some vendors' versions (`liberica-8u514+5`). */
function numeric(version: string): string {
  return version.replace(/^(\d+)u(\d+)/, '$1.0.$2');
}

function selectorOf(selector: string): { vendor: string; version: string } {
  const { vendor, version } = splitId(selector);
  return { vendor, version: numeric(version) };
}

/** `21.0.9` of `21.0.9+10.0.LTS`, of Semeru's `11.0.15+10_openj9-0.32.0` or of `8u514+5`. */
function core(version: string): string {
  const normal = numeric(version);
  return /^\d+(?:\.\d+)*/.exec(normal)?.[0] ?? normal;
}

function compareBuild(a: string, b: string): number {
  // What follows the version: `+10.0.LTS`, JetBrains' `-b1504.12`, Red Hat's `-b09_1`.
  const numbers = (version: string) => numeric(version).slice(core(version).length).split(/\D+/).filter(Boolean).map(Number);
  const left = numbers(a);
  const right = numbers(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? -1) - (right[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

export const JAVA_VERSIONS: VersionScheme = {
  compare(a, b) {
    const left = splitId(a);
    const right = splitId(b);
    if (left.vendor !== right.vendor) return left.vendor.localeCompare(right.vendor);
    return compareVersions(core(left.version), core(right.version)) || compareBuild(left.version, right.version);
  },
  // A version with its build (`+10`); without one, a vendor may have rebuilt the same version.
  isExact: (selector) => selectorOf(selector).version.includes('+'),
  isStable: () => true,
  matches(id, selector) {
    const release = splitId(id);
    const wanted = selectorOf(selector);
    if (release.vendor !== wanted.vendor) return false;
    if (numeric(release.version) === wanted.version) return true;
    // By whole numbers, as mise does, whatever their count: Corretto's 21.0.9.10.1 is a 21.0.9.
    if (!/^\d+(?:\.\d+)*$/.test(wanted.version)) return false;
    const have = core(release.version).split('.');
    return wanted.version.split('.').every((part, i) => have[i] !== undefined && Number(part) === Number(have[i]));
  },
};

const ALGORITHMS = ['sha256', 'sha512', 'sha1'] as const;

interface Build {
  url: string;
  checksum: Checksum;
  format: 'tar.gz' | 'tar.xz' | 'zip';
  /** When the list got it: a vendor may publish a fixed file under the same version (Microsoft's `-1`). */
  created: string;
}

/** Files the list gives the same id as the plain JDK: JetBrains' DCEVM build and Liberica NIK's smaller core. */
const isVariant = (build: Build) => /_dcevm|-vm-core-/.test(build.url.slice(build.url.lastIndexOf('/')));

function better(a: Build, b: Build): boolean {
  if (isVariant(a) !== isVariant(b)) return isVariant(b);
  if (a.format !== b.format) return a.format === 'tar.gz' || (a.format === 'tar.xz' && b.format === 'zip');
  const strength = (build: Build) => ALGORITHMS.indexOf(build.checksum.algorithm as (typeof ALGORITHMS)[number]);
  if (strength(a) !== strength(b)) return strength(a) < strength(b);
  return a.created > b.created;
}

/** One list entry as a build Portler can install, or undefined: a JDK without extras, with a usable checksum. */
function buildOf(entry: unknown, musl: boolean): { id: string; build: Build } | undefined {
  if (!isObject(entry) || entry.image_type !== 'jdk' || typeof entry.vendor !== 'string' || typeof entry.version !== 'string') return undefined;
  const features = Array.isArray(entry.features) ? entry.features : [];
  // Only the plain build: JavaFX, CRaC, Lite and the like change what the JDK holds.
  if (features.length !== (musl ? 1 : 0) || (musl && features[0] !== 'musl')) return undefined;
  if (entry.file_type !== 'tar.gz' && entry.file_type !== 'tar.xz' && entry.file_type !== 'zip') return undefined;
  if (typeof entry.url !== 'string' || !/^https:\/\/[^/\s]+\/\S+$/.test(entry.url)) return undefined;
  // md5 and none prove nothing; such a build is left out.
  const checksum = typeof entry.checksum === 'string' ? /^(sha256|sha512|sha1):([0-9a-f]+)$/i.exec(entry.checksum) : null;
  const lengths = { sha256: 64, sha512: 128, sha1: 40 } as const;
  const algorithm = checksum?.[1]!.toLowerCase() as keyof typeof lengths | undefined;
  if (!checksum || !algorithm || checksum[2]!.length !== lengths[algorithm]) return undefined;
  const id = `${entry.vendor}-${entry.version}`;
  // The id names an install folder and goes into a generated Dockerfile.
  if (!/^[a-z][a-z-]*-\d[\w.+-]*$/.test(id) || id.includes('..')) return undefined;
  return { id, build: { url: entry.url, checksum: { algorithm, hex: checksum[2]!.toLowerCase() }, format: entry.file_type, created: typeof entry.created_at === 'string' ? entry.created_at : '' } };
}

function osName(target: RuntimeTarget): string {
  return target.os === 'darwin' ? 'macosx' : 'linux';
}

/** Where a macOS JDK keeps its home: `Contents/Home` at the top, or in the one `*.jdk` folder (Zulu). */
function macHome(dir: string): string {
  const direct = path.join(dir, 'Contents', 'Home');
  if (fs.existsSync(path.join(direct, 'bin', 'java'))) return direct;
  for (const name of fs.readdirSync(dir)) {
    const nested = path.join(dir, name, 'Contents', 'Home');
    if (fs.existsSync(path.join(nested, 'bin', 'java'))) return nested;
  }
  return dir;
}

export const java: RuntimeTool = {
  name: 'java',
  source: () => 'https://mise-java.jdx.dev/jvm/ga',
  indexUrl(target) {
    return `${this.source()}/${osName(target)}/${target.arch === 'arm64' ? 'aarch64' : 'x86_64'}.json`;
  },
  validSelector: (selector) => /^(?:[a-z][a-z-]*-)?\d[\w.+-]*$/.test(selector) && !selector.includes('..'),
  selectorHelp: 'a version such as 21, 21.0 or 21.0.9 (Eclipse Temurin), or a vendor and version such as corretto-21, zulu-17 or temurin-21.0.9+10.0.LTS',
  versions: JAVA_VERSIONS,
  parseIndex(text) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('the Java list is not a list');
    // The list is for one machine; musl builds are marked, glibc ones are not.
    const builds = new Map<string, { glibc?: Build; musl?: Build }>();
    for (const entry of parsed) {
      for (const musl of [false, true]) {
        const found = buildOf(entry, musl);
        if (!found) continue;
        const known = builds.get(found.id) ?? {};
        const kind = musl ? 'musl' : 'glibc';
        const current = known[kind];
        if (!current || better(found.build, current)) known[kind] = found.build;
        builds.set(found.id, known);
      }
    }
    return [...builds].map(
      ([version, byLibc]): Release => ({
        version,
        lts: false,
        security: false,
        has: (target) => (target.libc === 'musl' ? byLibc.musl : byLibc.glibc) !== undefined,
        async artifacts(target) {
          const build = target.libc === 'musl' ? byLibc.musl : byLibc.glibc;
          if (!build) throw fail('java', version, target);
          const artifact: Artifact = { url: build.url, checksum: build.checksum, format: build.format, root: '*' };
          return [artifact];
        },
      }),
    );
  },
  marksSecurityReleases: false,
  bins: ['bin/java'],
  home: (dir) => (process.platform === 'darwin' ? macHome(dir) : dir),
  env: (dir) => ({ paths: [`${dir}/bin`], env: { JAVA_HOME: dir }, defaults: {} }),
  endOfLife: (version) => {
    const { vendor, version: number } = splitId(version);
    const products: Record<string, string> = {
      temurin: 'eclipse-temurin',
      corretto: 'amazon-corretto',
      zulu: 'azul-zulu',
      microsoft: 'microsoft-build-of-openjdk',
      redhat: 'redhat-build-of-openjdk',
      sapmachine: 'sapmachine',
      liberica: 'bellsoft-liberica',
      oracle: 'oracle-jdk',
      semeru: 'ibm-semeru-runtime',
      dragonwell: 'alibaba-dragonwell',
      openjdk: 'openjdk-builds-from-oracle',
    };
    const product = Object.hasOwn(products, vendor) ? products[vendor] : undefined;
    return product === undefined ? undefined : { product, cycle: core(number).split('.')[0]! };
  },
};
