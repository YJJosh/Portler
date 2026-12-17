/**
 * Gradle from services.gradle.org, where the Gradle wrapper gets it too: versions/all lists every release with the
 * SHA-256 of its `-bin` zip, and each zip has an OpenPGP signature (`.asc`) by Gradle's release key (pgp-keys.ts).
 * Gradle runs on Java: list `java@…` next to it, or it uses the shell's.
 */
import { assertKnownSigner, parseSignature, pinnedKeys, verifyDetached, type PgpKey } from '../pgp.ts';
import { GRADLE_RELEASE_KEYS } from '../pgp-keys.ts';
import { withKeptSignature, type Release, type RuntimeTool } from '../tool.ts';
import { isObject } from '../../util/guards.ts';

const SERVICES = 'https://services.gradle.org';
/** Where the wrapper downloads from. The zips redirect on to github.com/gradle/gradle-distributions. */
const DISTRIBUTIONS = `${SERVICES}/distributions`;
const VERSION = /^\d+(?:\.\d+)+(?:-(?:rc|milestone)-\d+[a-z]?)?$/;

let pinned: PgpKey[] | undefined;
const keys = (): PgpKey[] => (pinned ??= pinnedKeys(GRADLE_RELEASE_KEYS));

/** Gradle's key before its current one, revoked as superseded at this time (Unix seconds): its signatures made before
 * then stay valid, as OpenPGP treats such a revocation, and none made after count. */
const RETIRED_KEY = '1BD97A6A154E7810EE0BC832E2F38302C8075E3D';
const RETIRED_AT = 1786190400;

export function madeByRetiredKeyTooLate(fingerprint: string, created: number): boolean {
  return fingerprint === RETIRED_KEY && created >= RETIRED_AT;
}

/** Throws unless a Gradle release key made `signature` over `file` (a path or its bytes), and the retired one only
 * before it was retired. */
export async function verifyGradleSignature(file: string | Buffer, signature: Buffer, name: string): Promise<void> {
  const key = await verifyDetached(file, signature, keys(), name);
  if (madeByRetiredKeyTooLate(key.fingerprint, parseSignature(signature).issuers.created!)) {
    throw new Error(`${name} is signed by ${RETIRED_KEY}, which Gradle retired before this signature was made; nothing was installed`);
  }
}

export const gradle: RuntimeTool = {
  name: 'gradle',
  source: () => SERVICES,
  indexUrl: () => `${SERVICES}/versions/all`,
  validSelector: () => false,
  selectorHelp: 'a version such as 9, 8.14 or 8.14.3',
  parseIndex(text) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('the Gradle release list is not a list');
    return parsed.flatMap((entry): Release[] => {
      // Nightly and snapshot builds change; a release marked broken is withdrawn.
      if (!isObject(entry) || entry.snapshot !== false || entry.nightly !== false || entry.releaseNightly === true || entry.broken === true) return [];
      const { version, checksum } = entry;
      if (typeof version !== 'string' || !VERSION.test(version) || typeof checksum !== 'string' || !/^[0-9a-f]{64}$/.test(checksum)) return [];
      const file = `gradle-${version}-bin.zip`;
      const url = `${DISTRIBUTIONS}/${file}`;
      // The checksum is the list's for this file only.
      if (entry.downloadUrl !== url) return [];
      return [
        {
          version,
          lts: false,
          security: false,
          // Java code: the same file for every machine.
          has: () => true,
          async artifacts(_target, signal) {
            // Read first, so a zip signed by a key this Portler does not know is not downloaded.
            await withKeptSignature('gradle', `${url}.asc`, signal, (signature) => assertKnownSigner(signature, keys(), file));
            return [
              {
                url,
                checksum: { algorithm: 'sha256', hex: checksum },
                format: 'zip',
                // A signature covers the file, not its name: the folder in it says it is this release.
                root: `gradle-${version}`,
                async verify(downloaded, verifySignal) {
                  await withKeptSignature('gradle', `${url}.asc`, verifySignal, (signature) => verifyGradleSignature(downloaded, signature, file));
                },
              },
            ];
          },
        },
      ];
    });
  },
  marksSecurityReleases: false,
  bins: ['bin/gradle'],
  needs: 'java',
  // gradle works out its own home; GRADLE_HOME is for tools that look for it, which would otherwise find a Gradle the
  // shell set. GRADLE_USER_HOME, its cache, stays the user's.
  env: (dir) => ({ paths: [`${dir}/bin`], env: { GRADLE_HOME: dir }, defaults: {} }),
  osv: (version) => [{ ecosystem: 'Maven', name: 'org.gradle:gradle-core', version }],
  // endoflife.date starts at Gradle 1.
  endOfLife: (version) => (version.startsWith('0.') ? undefined : { product: 'gradle', cycle: version.split(/[.-]/)[0]! }),
};
