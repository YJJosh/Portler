/**
 * Zig from ziglang.org: download/index.json lists each release's files with their SHA-256. Each file also has a
 * minisign signature, checked against the Zig project's key on this machine (a generated image relies on the
 * checksum).
 */
import { fail, type Release, type RuntimeTool } from '../tool.ts';
import { fetchText } from '../http.ts';
import { verifyMinisign } from '../minisign.ts';
import type { RuntimeTarget } from '../platform.ts';
import { isObject } from '../../util/guards.ts';

/** The key on https://ziglang.org/download/. */
const ZIG_KEY = 'RWSGOq2NVecA2UPNdBUZykf1CCb147pkmdtYxgb3Ti+JO/wCYvhbAb/U';

function zigKey(target: RuntimeTarget): string {
  // The Linux builds are static: the same file runs on glibc and musl.
  return `${target.arch === 'arm64' ? 'aarch64' : 'x86_64'}-${target.os === 'darwin' ? 'macos' : 'linux'}`;
}

/** The key signed some Zig file; the name in the signed comment says it is `version` for `target`, not an older one. */
export function checkSignedName(comment: string, version: string, target: RuntimeTarget): void {
  const signed = /(?:^|\t)file:([^\t]+)/.exec(comment)?.[1];
  const [arch, os] = zigKey(target).split('-');
  // Zig 0.14.1 swapped the order: zig-x86_64-linux-0.14.1, zig-linux-x86_64-0.11.0.
  if (signed !== `zig-${arch}-${os}-${version}.tar.xz` && signed !== `zig-${os}-${arch}-${version}.tar.xz`) {
    throw new Error(`the Zig signature is for ${signed ?? 'an unnamed file'}, not Zig ${version} for ${zigKey(target)}; nothing was installed`);
  }
}

export const zig: RuntimeTool = {
  name: 'zig',
  source: () => 'https://ziglang.org/download',
  indexUrl() {
    return `${this.source()}/index.json`;
  },
  validSelector: () => false,
  selectorHelp: 'a version such as 0.14 or 0.14.1',
  parseIndex(text) {
    const parsed: unknown = JSON.parse(text);
    if (!isObject(parsed)) throw new Error('the Zig index is not an object');
    return Object.entries(parsed).flatMap(([version, entry]): Release[] => {
      // `master` is a nightly build that changes every day.
      if (!/^\d+\.\d+\.\d+$/.test(version) || !isObject(entry)) return [];
      const find = (target: RuntimeTarget) => {
        const file = entry[zigKey(target)];
        return isObject(file) &&
          typeof file.tarball === 'string' &&
          /^https:\/\/[^/]+\/[\w./+-]+\.tar\.xz$/.test(file.tarball) &&
          typeof file.shasum === 'string' &&
          /^[0-9a-f]{64}$/.test(file.shasum)
          ? { url: file.tarball, sha256: file.shasum }
          : undefined;
      };
      return [
        {
          version,
          lts: false,
          security: false,
          has: (target) => find(target) !== undefined,
          async artifacts(target) {
            const file = find(target);
            if (!file) throw fail('zig', version, target);
            const name = file.url.slice(file.url.lastIndexOf('/') + 1);
            return [
              {
                url: file.url,
                checksum: { algorithm: 'sha256', hex: file.sha256 },
                format: 'tar.xz',
                root: '*',
                async verify(downloaded, signal) {
                  checkSignedName(await verifyMinisign(downloaded, await fetchText(`${file.url}.minisig`, signal), ZIG_KEY, name), version, target);
                },
              },
            ];
          },
        },
      ];
    });
  },
  marksSecurityReleases: false,
  bins: ['zig'],
  env: (dir) => ({ paths: [dir], env: {}, defaults: {} }),
};
