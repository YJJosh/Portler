/**
 * The .NET SDK: the version list is mise's (mise-versions.jdx.dev); Microsoft's release notes for each channel
 * (release-metadata/<channel>/releases.json) list every SDK's files with their SHA-512.
 */
import { fail, keptText, type Release, type RuntimeTool } from '../tool.ts';
import type { RuntimeTarget } from '../platform.ts';
import { isObject } from '../../util/guards.ts';

const METADATA = 'https://builds.dotnet.microsoft.com/dotnet/release-metadata';

function rid(target: RuntimeTarget): string {
  if (target.os === 'darwin') return `osx-${target.arch}`;
  return `linux-${target.libc === 'musl' ? 'musl-' : ''}${target.arch}`;
}

interface SdkFile {
  url: string;
  sha512: string;
}

/** The SDK `version`'s file for `target` in a channel's releases.json, or undefined. */
function findFile(text: string, version: string, target: RuntimeTarget): SdkFile | undefined {
  const parsed: unknown = JSON.parse(text);
  if (!isObject(parsed) || !Array.isArray(parsed.releases)) throw new Error('the .NET release notes have no list of releases');
  for (const release of parsed.releases) {
    if (!isObject(release)) continue;
    const sdks = [...(Array.isArray(release.sdks) ? release.sdks : []), release.sdk];
    const sdk = sdks.find((entry) => isObject(entry) && entry.version === version);
    if (!isObject(sdk) || !Array.isArray(sdk.files)) continue;
    for (const file of sdk.files) {
      if (
        isObject(file) &&
        file.rid === rid(target) &&
        typeof file.url === 'string' &&
        /^https:\/\/[^/]+\/[\w./+-]+\.tar\.gz$/.test(file.url) &&
        typeof file.hash === 'string' &&
        /^[0-9a-f]{128}$/i.test(file.hash)
      ) {
        return { url: file.url, sha512: file.hash.toLowerCase() };
      }
    }
    return undefined;
  }
  return undefined;
}

export const dotnet: RuntimeTool = {
  name: 'dotnet',
  source: () => 'https://mise-versions.jdx.dev',
  indexUrl() {
    return `${this.source()}/dotnet`;
  },
  validSelector: () => false,
  selectorHelp: 'an SDK version such as 10, 10.0 or 10.0.100',
  parseIndex(text) {
    return text.split('\n').flatMap((line): Release[] => {
      const version = line.trim();
      if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) return [];
      const channel = version.split('.').slice(0, 2).join('.');
      return [
        {
          version,
          lts: false,
          security: false,
          has: () => true,
          async artifacts(target, signal) {
            // The kept notes of a channel miss SDKs released since; they are read again before giving up.
            const url = `${METADATA}/${channel}/releases.json`;
            const file = findFile(await keptText('dotnet', url, signal, false), version, target) ?? findFile(await keptText('dotnet', url, signal, true), version, target);
            if (!file) throw fail('dotnet', version, target);
            return [{ url: file.url, checksum: { algorithm: 'sha512', hex: file.sha512 }, format: 'tar.gz', root: '' }];
          },
        },
      ];
    });
  },
  marksSecurityReleases: false,
  bins: ['dotnet'],
  // The SDK reads ICU for globalization; without it `dotnet` stops at start.
  aptPackages: ['libicu76'],
  env: (dir) => ({ paths: [dir], env: { DOTNET_ROOT: dir }, defaults: {} }),
  // endoflife.date names .NET 5 and later by their major version, .NET Core 3.1 and older by major.minor.
  endOfLife: (version) => {
    const [major, minor] = version.split('.');
    return { product: 'dotnet', cycle: Number(major) >= 5 ? major! : `${major}.${minor}` };
  },
};
