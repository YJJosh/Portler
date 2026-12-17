/**
 * Deno: the version list is mise's (mise-versions.jdx.dev), the files are on the project's GitHub releases, each with
 * a `.sha256sum` beside it. Releases before 2.0.1 have none, so Portler does not install them.
 */
import { fail, noMuslBuilds, sumOf, type Release, type RuntimeTool } from '../tool.ts';
import type { RuntimeTarget } from '../platform.ts';
import { compareVersions } from '../versions.ts';

const RELEASES = 'https://github.com/denoland/deno/releases/download';
const FIRST_WITH_CHECKSUMS = '2.0.1';

function denoFile(target: RuntimeTarget): string {
  const arch = target.arch === 'arm64' ? 'aarch64' : 'x86_64';
  return `deno-${arch}-${target.os === 'darwin' ? 'apple-darwin' : 'unknown-linux-gnu'}.zip`;
}

export const deno: RuntimeTool = {
  name: 'deno',
  unsupported: noMuslBuilds('deno'),
  source: () => 'https://mise-versions.jdx.dev',
  indexUrl() {
    return `${this.source()}/deno`;
  },
  validSelector: () => false,
  selectorHelp: `a version such as 2, 2.5 or 2.5.0 (${FIRST_WITH_CHECKSUMS} or later)`,
  parseIndex(text) {
    return text.split('\n').flatMap((line): Release[] => {
      const version = line.trim();
      // Older releases have no checksums: left out, so `check` and `up` agree on what there is.
      if (!/^\d+\.\d+\.\d+$/.test(version) || compareVersions(version, FIRST_WITH_CHECKSUMS) < 0) return [];
      return [
        {
          version,
          lts: false,
          security: false,
          // Deno publishes no musl build.
          has: (target) => target.libc !== 'musl',
          async artifacts(target, signal) {
            if (target.libc === 'musl') throw fail('deno', version, target);
            const file = denoFile(target);
            const sha256 = await sumOf('deno', `${RELEASES}/v${version}/${file}.sha256sum`, file, signal);
            if (!sha256) throw fail('deno', version, target);
            return [{ url: `${RELEASES}/v${version}/${file}`, checksum: { algorithm: 'sha256', hex: sha256 }, format: 'zip', root: '' }];
          },
        },
      ];
    });
  },
  marksSecurityReleases: false,
  bins: ['deno'],
  env: (dir) => ({ paths: [dir], env: {}, defaults: {} }),
  // Deno's own advisories are filed under its crate; the repository's under GIT.
  osv: (version) => [
    { ecosystem: 'GIT', name: 'https://github.com/denoland/deno', version, tag: `v${version}` },
    { ecosystem: 'crates.io', name: 'deno', version },
  ],
  endOfLife: (version) => ({ product: 'deno', cycle: version.split('.').slice(0, 2).join('.') }),
};
