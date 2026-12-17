/**
 * Gradle from services.gradle.org, where the Gradle wrapper gets it too: versions/all lists every release with the
 * SHA-256 of its `-bin` zip, and each zip has an OpenPGP signature (`.asc`) by Gradle's release key (pgp-keys.ts).
 * Gradle runs on Java: list `java@…` next to it, or it uses the shell's.
 */
import { fetchBytes } from '../http.ts';
import { pinnedKeys, verifyDetached, type PgpKey } from '../pgp.ts';
import { GRADLE_RELEASE_KEYS } from '../pgp-keys.ts';
import { type Release, type RuntimeTool } from '../tool.ts';
import { isObject } from '../../util/guards.ts';

const SERVICES = 'https://services.gradle.org';
/** Where the wrapper downloads from. The zips redirect on to github.com/gradle/gradle-distributions. */
const DISTRIBUTIONS = `${SERVICES}/distributions`;
const VERSION = /^\d+(?:\.\d+)+(?:-(?:rc|milestone)-\d+[a-z]?)?$/;

let keys: PgpKey[] | undefined;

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
          async artifacts() {
            return [
              {
                url,
                checksum: { algorithm: 'sha256', hex: checksum },
                format: 'zip',
                // A signature covers the file, not its name: the folder in it says it is this release.
                root: `gradle-${version}`,
                async verify(downloaded, signal) {
                  keys ??= pinnedKeys(GRADLE_RELEASE_KEYS);
                  await verifyDetached(downloaded, await fetchBytes(`${url}.asc`, signal), keys, file);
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
  endOfLife: (version) => ({ product: 'gradle', cycle: version.split(/[.-]/)[0]! }),
};
