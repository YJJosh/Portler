/**
 * Apache Maven from Maven Central, where the Maven wrapper gets it too: maven-metadata.xml lists the releases, each
 * archive has its SHA-512 in a `.sha512` file next to it and an OpenPGP signature (`.asc`) by a Maven release manager
 * (pgp-keys.ts). Maven runs on Java: list `java@…` next to it, or it uses the shell's.
 */
import { assertKnownSigner, pinnedKeys, verifyDetached, type PgpKey } from '../pgp.ts';
import { MAVEN_RELEASE_KEYS } from '../pgp-keys.ts';
import { keptUsable, withKeptSignature, type Release, type RuntimeTool } from '../tool.ts';
import { compareVersions } from '../versions.ts';

const CENTRAL = 'https://repo.maven.apache.org/maven2';
const ARTIFACT = `${CENTRAL}/org/apache/maven/apache-maven`;
/** Central has a `.sha512` from 3.9.1 on (older releases only SHA-1 and MD5), and 3.6 and older are signed with DSA keys,
 * which pgp.ts does not check. 3.8 and older get no more fixes. */
const OLDEST = '3.9.1';
const VERSION = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)-\d+)?$/;
/** Prereleases Central has no `.sha512` for. */
const WITHOUT_SHA512 = new Set(['4.0.0-alpha-2', '4.0.0-alpha-3', '4.0.0-alpha-4']);

let keys: PgpKey[] | undefined;

/** The checksum in the `.sha512` file of `file`: the hex alone, or one line as `sha512sum` writes it for that file. */
export function sha512Of(text: string, file: string): string | undefined {
  const match = /^([0-9a-f]{128})(?:[ \t]+\*?(\S+))?$/i.exec(text.trim());
  if (!match || (match[2] !== undefined && match[2] !== file)) return undefined;
  return match[1]!.toLowerCase();
}

export const maven: RuntimeTool = {
  name: 'maven',
  source: () => CENTRAL,
  indexUrl: () => `${ARTIFACT}/maven-metadata.xml`,
  validSelector: () => false,
  selectorHelp: `a version such as 3, 3.9 or 3.9.9 (${OLDEST} and later), or a prerelease such as 4.0.0-rc-7`,
  parseIndex(text) {
    if (!/<artifactId>\s*apache-maven\s*<\/artifactId>/.test(text)) throw new Error('the Maven release list is not the metadata of apache-maven');
    return [...text.matchAll(/<version>\s*([^<\s]+)\s*<\/version>/g)].flatMap(([, version]): Release[] => {
      if (!VERSION.test(version!) || compareVersions(version!, OLDEST) < 0 || WITHOUT_SHA512.has(version!)) return [];
      const file = `apache-maven-${version}-bin.tar.gz`;
      const url = `${ARTIFACT}/${version}/${file}`;
      return [
        {
          version: version!,
          lts: false,
          security: false,
          // Java code: the same file for every machine.
          has: () => true,
          async artifacts(_target, signal) {
            const sha512 = await keptUsable('maven', `${url}.sha512`, signal, (text) => sha512Of(text, file));
            if (!sha512) throw new Error(`${url}.sha512 holds no SHA-512 checksum of ${file}`);
            keys ??= pinnedKeys(MAVEN_RELEASE_KEYS);
            // Read first, so a file signed by a key this Portler does not know is not downloaded.
            await withKeptSignature('maven', `${url}.asc`, signal, (signature) => assertKnownSigner(signature, keys!, file));
            return [
              {
                url,
                checksum: { algorithm: 'sha512', hex: sha512 },
                format: 'tar.gz',
                // A signature covers the file, not its name: the folder in it says it is this release.
                root: `apache-maven-${version}`,
                async verify(downloaded, verifySignal) {
                  await withKeptSignature('maven', `${url}.asc`, verifySignal, (signature) => verifyDetached(downloaded, signature, keys!, file));
                },
              },
            ];
          },
        },
      ];
    });
  },
  marksSecurityReleases: false,
  bins: ['bin/mvn'],
  needs: 'java',
  // mvn works out its own home; MAVEN_HOME is for tools that look for it (the Maven Invoker, IDEs), which would
  // otherwise find a Maven the shell set.
  env: (dir) => ({ paths: [`${dir}/bin`], env: { MAVEN_HOME: dir }, defaults: {} }),
  osv: (version) => [{ ecosystem: 'Maven', name: 'org.apache.maven:maven-core', version }],
  // endoflife.date lists released lines only.
  endOfLife: (version) => (version.includes('-') ? undefined : { product: 'apache-maven', cycle: version.split('.').slice(0, 2).join('.') }),
};
