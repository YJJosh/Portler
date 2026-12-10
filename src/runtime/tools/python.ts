/**
 * Python as python-build-standalone (Astral) builds it, as mise and uv install it: mise's list per machine
 * (mise-versions.jdx.dev/tools/python-precompiled-<triple>.gz) names every build, the files and each build's
 * SHA256SUMS are on the project's GitHub releases. One Python version is often rebuilt; Portler takes the newest build.
 */
import { fail, sumOf, type Release, type RuntimeTool } from '../tool.ts';
import type { RuntimeTarget } from '../platform.ts';

const RELEASES = 'https://github.com/astral-sh/python-build-standalone/releases/download';

function triple(target: RuntimeTarget): string {
  const arch = target.arch === 'arm64' ? 'aarch64' : 'x86_64';
  return target.os === 'darwin' ? `${arch}-apple-darwin` : `${arch}-unknown-linux-${target.libc === 'musl' ? 'musl' : 'gnu'}`;
}

interface Build {
  tag: string;
  file: string;
  stripped: boolean;
}

export const python: RuntimeTool = {
  name: 'python',
  source: () => 'https://mise-versions.jdx.dev/tools',
  indexUrl(target) {
    return `${this.source()}/python-precompiled-${triple(target)}.gz`;
  },
  validSelector: () => false,
  selectorHelp: 'a version such as 3, 3.13 or 3.13.5',
  parseIndex(text) {
    // `cpython-3.13.5+20250612-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz`; debug, freethreaded and
    // x86_64_v3 builds have other names and stay out.
    const line = /^cpython-(\d+\.\d+\.\d+(?:(?:a|b|rc)\d+)?)\+(\d{8})-([a-z0-9_]+-[a-z]+-[a-z]+(?:-[a-z]+)?)-install_only(_stripped)?\.tar\.gz$/;
    const builds = new Map<string, Map<string, Build>>();
    for (const row of text.split('\n')) {
      const match = line.exec(row.trim());
      if (!match) continue;
      const [file, version, tag, machine, stripped] = match;
      const byMachine = builds.get(version!) ?? new Map<string, Build>();
      builds.set(version!, byMachine);
      const known = byMachine.get(machine!);
      // The newest build; within one build the stripped file, which leaves out debug symbols.
      if (!known || tag! > known.tag || (tag === known.tag && stripped && !known.stripped)) byMachine.set(machine!, { tag: tag!, file: file!, stripped: Boolean(stripped) });
    }
    return [...builds].map(
      ([version, byMachine]): Release => ({
        version,
        lts: false,
        security: false,
        has: (target) => byMachine.has(triple(target)),
        async artifacts(target, signal) {
          const build = byMachine.get(triple(target));
          if (!build) throw fail('python', version, target);
          const sha256 = await sumOf('python', `${RELEASES}/${build.tag}/SHA256SUMS`, build.file, signal);
          if (!sha256) throw fail('python', version, target);
          return [{ url: `${RELEASES}/${build.tag}/${build.file}`, checksum: { algorithm: 'sha256', hex: sha256 }, format: 'tar.gz', root: 'python' }];
        },
      }),
    );
  },
  marksSecurityReleases: false,
  bins: ['bin/python3'],
  env: (dir) => ({ paths: [`${dir}/bin`], env: {}, defaults: {} }),
  osv: (version) => [{ ecosystem: 'GIT', name: 'https://github.com/python/cpython', version, tag: `v${version}` }],
  endOfLife: (version) => ({ product: 'python', cycle: version.split('.').slice(0, 2).join('.') }),
};
