// Parse and verify Cloudler-style release manifests (`deploy.json`) for `portler compose render --release`.
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { VERSION } from '../constants.ts';
import { slug } from '../config/naming.ts';
import { UnknownConfigError, updateAdvice } from '../update/hint.ts';
import { pathExists } from '../util/fs.ts';
import { isObject } from '../util/guards.ts';

const SHA256_HEX = /^[a-f0-9]{64}$/;
const IMAGE_DIGEST = /^sha256:[a-f0-9]{64}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
// Matches Cloudler's deploymentManifestSchema limit (256 KiB).
const MAX_EMBEDDED_CONFIG_BYTES = 262_144;

export interface ReleaseImage {
  repository?: string;
  tag?: string;
  digest: string;
  /** Immutable digest-pinned image reference (`repository@sha256:...`). */
  ref: string;
}

export interface ReleaseSource {
  kind?: string;
  repository?: string;
  ref?: string;
  commit?: string;
}

export interface ReleasePortlerSection {
  path?: string;
  minVersion?: string;
  config?: string;
  sha256?: string;
}

export interface ReleaseManifest {
  schemaVersion: 1;
  kind?: string;
  name: string;
  version?: string;
  source?: ReleaseSource;
  portler: ReleasePortlerSection;
  images: Record<string, ReleaseImage>;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(value: string): ParsedSemver | undefined {
  const match = SEMVER.exec(value);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

/** SemVer 2.0 comparison: -1 if a < b, 0 if equal, 1 if a > b. Throws if either string is not valid SemVer. */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left) throw new Error(`invalid semver "${a}"`);
  if (!right) throw new Error(`invalid semver "${b}"`);

  for (const field of ['major', 'minor', 'patch'] as const) {
    if (left[field] !== right[field]) return left[field] < right[field] ? -1 : 1;
  }

  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;

  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const l = left.prerelease[index];
    const r = right.prerelease[index];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const lNum = /^\d+$/.test(l);
    const rNum = /^\d+$/.test(r);
    if (lNum && rNum) return Number(l) < Number(r) ? -1 : 1;
    if (lNum !== rNum) return lNum ? -1 : 1;
    return l < r ? -1 : 1;
  }

  return 0;
}

/** Fail-closed SHA-256 check for `portler.config` or an external `portler.yml` (raw bytes or UTF-8 string). */
export function verifyPortlerConfigSha256(configData: string | Uint8Array, expectedSha256: string, label = 'portler.config'): void {
  if (!SHA256_HEX.test(expectedSha256)) {
    throw new Error(`${label} sha256 must be a 64-character lowercase hex digest`);
  }

  const hash = createHash('sha256');
  if (typeof configData === 'string') hash.update(configData, 'utf8');
  else hash.update(configData);
  const actual = hash.digest('hex');
  if (!timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expectedSha256, 'utf8'))) {
    throw new Error(`${label} sha256 mismatch: expected ${expectedSha256}, got ${actual}`);
  }
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${field} must be a non-empty string`);
  return value;
}

function parseReleaseImage(raw: unknown, serviceName: string, label: string): ReleaseImage {
  const field = `${label}: images.${serviceName}`;
  if (!isObject(raw)) throw new Error(`${field} must be an object`);

  const digest = raw.digest;
  if (typeof digest !== 'string' || !IMAGE_DIGEST.test(digest)) {
    throw new Error(`${field}.digest must be a sha256 digest (sha256:<64 hex chars>)`);
  }

  const ref = raw.ref;
  if (typeof ref !== 'string' || ref.trim() === '' || /[\s$]/.test(ref)) {
    throw new Error(`${field}.ref must be a non-empty image reference without whitespace or "$"`);
  }
  const suffix = `@${digest}`;
  if (!ref.endsWith(suffix)) {
    throw new Error(`${field}.ref "${ref}" must end with "${suffix}"`);
  }
  const refPrefix = ref.slice(0, -suffix.length);
  if (refPrefix === '' || refPrefix.includes('@')) {
    throw new Error(`${field}.ref "${ref}" must include an image repository before "${suffix}"`);
  }

  const repository = optionalNonEmptyString(raw.repository, `${field}.repository`);
  if (repository !== undefined && ref !== `${repository}@${digest}`) {
    throw new Error(`${field}.ref must equal "${repository}@${digest}", got "${ref}"`);
  }

  const tag = optionalNonEmptyString(raw.tag, `${field}.tag`);
  return {
    ...(repository === undefined ? {} : { repository }),
    ...(tag === undefined ? {} : { tag }),
    digest,
    ref,
  };
}

/** Validates a parsed `deploy.json` object, including the SHA-256 of any embedded `portler.config`. */
export function parseReleaseManifest(raw: unknown, label = 'release manifest'): ReleaseManifest {
  if (!isObject(raw)) throw new Error(`${label} must be a JSON object`);

  if (raw.schemaVersion !== 1) {
    const newer = typeof raw.schemaVersion === 'number' && raw.schemaVersion > 1;
    throw new (newer ? UnknownConfigError : Error)(`${label}: unsupported schemaVersion ${JSON.stringify(raw.schemaVersion)} (expected 1)`);
  }

  const name = optionalNonEmptyString(raw.name, `${label}: name`);
  if (name === undefined) throw new Error(`${label}: name is required`);

  const kind = optionalNonEmptyString(raw.kind, `${label}: kind`);
  const version = optionalNonEmptyString(raw.version, `${label}: version`);

  let source: ReleaseSource | undefined;
  if (raw.source !== undefined) {
    if (!isObject(raw.source)) throw new Error(`${label}: source must be an object`);
    source = {
      ...(optionalNonEmptyString(raw.source.kind, `${label}: source.kind`) ? { kind: raw.source.kind as string } : {}),
      ...(optionalNonEmptyString(raw.source.repository, `${label}: source.repository`) ? { repository: raw.source.repository as string } : {}),
      ...(optionalNonEmptyString(raw.source.ref, `${label}: source.ref`) ? { ref: raw.source.ref as string } : {}),
      ...(optionalNonEmptyString(raw.source.commit, `${label}: source.commit`) ? { commit: raw.source.commit as string } : {}),
    };
  }

  if (!isObject(raw.portler)) throw new Error(`${label}: portler must be an object`);
  const portlerPath = optionalNonEmptyString(raw.portler.path, `${label}: portler.path`);
  const minVersion = optionalNonEmptyString(raw.portler.minVersion, `${label}: portler.minVersion`);
  if (minVersion !== undefined && !parseSemver(minVersion)) {
    throw new Error(`${label}: portler.minVersion must be a semantic version (e.g. 0.3.0), got "${minVersion}"`);
  }

  let sha256: string | undefined;
  if (raw.portler.sha256 !== undefined) {
    if (typeof raw.portler.sha256 !== 'string' || !SHA256_HEX.test(raw.portler.sha256)) {
      throw new Error(`${label}: portler.sha256 must be a 64-character lowercase hex digest`);
    }
    sha256 = raw.portler.sha256;
  }

  let config: string | undefined;
  if (raw.portler.config !== undefined) {
    if (typeof raw.portler.config !== 'string' || raw.portler.config.trim() === '') {
      throw new Error(`${label}: portler.config must be a non-empty YAML string`);
    }
    if (Buffer.byteLength(raw.portler.config, 'utf8') > MAX_EMBEDDED_CONFIG_BYTES) {
      throw new Error(`${label}: portler.config exceeds the maximum size of ${MAX_EMBEDDED_CONFIG_BYTES} bytes`);
    }
    if (sha256 === undefined) {
      throw new Error(`${label}: portler.sha256 is required when portler.config is embedded`);
    }
    verifyPortlerConfigSha256(raw.portler.config, sha256, `${label}: portler.config`);
    config = raw.portler.config;
  }

  if (!isObject(raw.images)) throw new Error(`${label}: images must be an object`);
  const images = Object.create(null) as Record<string, ReleaseImage>;
  for (const [serviceName, entry] of Object.entries(raw.images)) {
    if (serviceName.trim() === '') throw new Error(`${label}: images contains an empty service name`);
    images[serviceName] = parseReleaseImage(entry, serviceName, label);
  }

  return {
    schemaVersion: 1,
    ...(kind === undefined ? {} : { kind }),
    name,
    ...(version === undefined ? {} : { version }),
    ...(source === undefined ? {} : { source }),
    portler: {
      ...(portlerPath === undefined ? {} : { path: portlerPath }),
      ...(minVersion === undefined ? {} : { minVersion }),
      ...(config === undefined ? {} : { config }),
      ...(sha256 === undefined ? {} : { sha256 }),
    },
    images,
  };
}

export function assertReleaseMinVersion(manifest: ReleaseManifest, currentVersion = VERSION): void {
  const minVersion = manifest.portler.minVersion;
  if (minVersion !== undefined && compareSemver(currentVersion, minVersion) < 0) {
    throw new Error(`release manifest "${manifest.name}" requires Portler >= ${minVersion}, but this is Portler ${currentVersion}. ${updateAdvice()}`);
  }
}

/** Reads, parses and verifies a `deploy.json` file from disk. */
export async function loadReleaseManifest(releasePath: string, cwd = process.cwd()): Promise<{ path: string; manifest: ReleaseManifest }> {
  const resolved = path.resolve(cwd, releasePath);
  if (!(await pathExists(resolved))) {
    throw new Error(`release manifest not found: ${resolved}`);
  }

  const text = await fs.readFile(resolved, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`release manifest ${path.basename(resolved)} is not valid JSON: ${(error as Error).message}`);
  }

  const manifest = parseReleaseManifest(raw, path.basename(resolved));
  return { path: resolved, manifest };
}

/** Derives a safe `--`-free project slug from `deploy.json`'s `name` for volume scoping when `portler.yml` has no `name:`. */
export function releaseProjectName(rawName: string): string {
  const normalized = slug(rawName).replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  return normalized || 'project';
}
