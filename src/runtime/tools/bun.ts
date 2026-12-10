/**
 * Bun: the version list is mise's (mise-versions.jdx.dev), the files and each release's SHASUMS256.txt are on the
 * project's GitHub releases.
 */
import { fail, sumOf, type Release, type RuntimeTool } from '../tool.ts';
import type { RuntimeTarget } from '../platform.ts';

const RELEASES = 'https://github.com/oven-sh/bun/releases/download';

// x64 always takes the baseline build: it runs on every x64 CPU, so the same file works on this machine and in an
// image that runs on another, and one version has one file per machine.
function bunFile(target: RuntimeTarget): string {
  const arch = target.arch === 'arm64' ? 'aarch64' : 'x64';
  const musl = target.libc === 'musl' ? '-musl' : '';
  return `bun-${target.os}-${arch}${musl}${target.arch === 'x64' ? '-baseline' : ''}`;
}

export const bun: RuntimeTool = {
  name: 'bun',
  source: () => 'https://mise-versions.jdx.dev',
  indexUrl() {
    return `${this.source()}/bun`;
  },
  validSelector: () => false,
  selectorHelp: 'a version such as 1, 1.2 or 1.2.20',
  parseIndex(text) {
    return text.split('\n').flatMap((line): Release[] => {
      const version = line.trim();
      if (!/^\d+\.\d+\.\d+$/.test(version)) return [];
      return [
        {
          version,
          lts: false,
          security: false,
          // Only the checksum list says which machines a release has: musl came with 1.1.35.
          has: () => true,
          async artifacts(target, signal) {
            const file = bunFile(target);
            const sha256 = await sumOf('bun', `${RELEASES}/bun-v${version}/SHASUMS256.txt`, `${file}.zip`, signal);
            if (!sha256) throw fail('bun', version, target);
            return [{ url: `${RELEASES}/bun-v${version}/${file}.zip`, checksum: { algorithm: 'sha256', hex: sha256 }, format: 'zip', root: file }];
          },
        },
      ];
    });
  },
  marksSecurityReleases: false,
  bins: ['bun'],
  links: { bunx: 'bun' },
  env: (dir) => ({ paths: [dir], env: {}, defaults: {} }),
  // Some of Bun's advisories are filed under its npm package; the repository's under GIT.
  osv: (version) => [
    { ecosystem: 'GIT', name: 'https://github.com/oven-sh/bun', version, tag: `bun-v${version}` },
    { ecosystem: 'npm', name: 'bun', version },
  ],
  endOfLife: (version) => ({ product: 'bun', cycle: version.split('.')[0]! }),
};
