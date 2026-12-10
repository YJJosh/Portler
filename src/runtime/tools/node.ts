/** Node.js from nodejs.org/dist: index.json lists the releases and their builds, each release's SHASUMS256.txt the checksums. */
import { fail, sumOf, type RuntimeTool, type Release } from '../tool.ts';
import type { RuntimeTarget } from '../platform.ts';
import { isObject } from '../../util/guards.ts';

// The index lists builds by these names (`osx-arm64-tar`, `linux-x64-musl`); the file is named by the second form.
function nodeBuild(target: RuntimeTarget): { listed: string; file: string } {
  if (target.os === 'darwin') return { listed: `osx-${target.arch}-tar`, file: `darwin-${target.arch}` };
  const suffix = target.libc === 'musl' ? '-musl' : '';
  return { listed: `linux-${target.arch}${suffix}`, file: `linux-${target.arch}${suffix}` };
}

export const node: RuntimeTool = {
  name: 'node',
  source: () => 'https://nodejs.org/dist',
  indexUrl() {
    return `${this.source()}/index.json`;
  },
  validSelector: (selector) => selector === 'lts',
  selectorHelp: 'a version such as 24, 24.11 or 24.11.0, or lts',
  parseIndex(text) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('the Node.js index is not a list');
    const base = this.source();
    return parsed.flatMap((entry): Release[] => {
      if (!isObject(entry) || typeof entry.version !== 'string' || !/^v\d/.test(entry.version) || !Array.isArray(entry.files)) return [];
      const version = entry.version.slice(1);
      const files = new Set(entry.files.filter((file): file is string => typeof file === 'string'));
      return [
        {
          version,
          lts: Boolean(entry.lts),
          security: entry.security === true,
          has: (target) => files.has(nodeBuild(target).listed),
          async artifacts(target, signal) {
            const file = `node-v${version}-${nodeBuild(target).file}`;
            const sha256 = await sumOf('node', `${base}/v${version}/SHASUMS256.txt`, `${file}.tar.gz`, signal);
            if (!sha256) throw fail('node', version, target);
            return [{ url: `${base}/v${version}/${file}.tar.gz`, checksum: { algorithm: 'sha256', hex: sha256 }, format: 'tar.gz', root: file }];
          },
        },
      ];
    });
  },
  named: (selector, releases) => (selector === 'lts' ? releases.filter((release) => release.lts) : undefined),
  marksSecurityReleases: true,
  bins: ['bin/node'],
  // Node.js 25 and later link libatomic.so.1, which the slim image lacks.
  aptPackages: ['libatomic1'],
  env: (dir) => ({ paths: [`${dir}/bin`], env: {}, defaults: {} }),
  osv: (version) => [{ ecosystem: 'GIT', name: 'https://github.com/nodejs/node', version, tag: `v${version}` }],
  endOfLife: (version) => ({ product: 'nodejs', cycle: version.split('.')[0]! }),
};

