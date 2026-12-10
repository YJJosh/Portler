/** Go from go.dev: its release list holds every file with its checksum; the files are on dl.google.com. */
import { fail, type RuntimeTool, type Release } from '../tool.ts';
import type { RuntimeTarget } from '../platform.ts';
import { semverOf } from '../versions.ts';
import { isObject } from '../../util/guards.ts';

const GO_ARCH = { x64: 'amd64', arm64: 'arm64' } as const;
/** Where go.dev/dl sends each download. Named here, so a mirror rule for it also works in an image build, where curl
 * follows redirects without Portler's rules. */
const GO_DOWNLOADS = 'https://dl.google.com/go';

export const go: RuntimeTool = {
  name: 'go',
  source: () => 'https://go.dev/dl',
  indexUrl() {
    return `${this.source()}/?mode=json&include=all`;
  },
  validSelector: () => false,
  selectorHelp: 'a version such as 1.27 or 1.27.4',
  parseIndex(text) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('the Go index is not a list');
    return parsed.flatMap((entry): Release[] => {
      if (!isObject(entry) || typeof entry.version !== 'string' || !entry.version.startsWith('go') || !Array.isArray(entry.files)) return [];
      const version = entry.version.slice(2);
      const files: unknown[] = entry.files;
      const find = (target: RuntimeTarget) =>
        files.find(
          (file): file is { filename: string; sha256: string } =>
            isObject(file) &&
            file.kind === 'archive' &&
            file.os === target.os &&
            file.arch === GO_ARCH[target.arch] &&
            typeof file.filename === 'string' &&
            /^[\w.-]+\.tar\.gz$/.test(file.filename) &&
            typeof file.sha256 === 'string' &&
            /^[0-9a-f]{64}$/.test(file.sha256),
        );
      return [
        {
          version,
          lts: false,
          security: false,
          has: (target) => find(target) !== undefined,
          async artifacts(target) {
            const file = find(target);
            if (!file) throw fail('go', version, target);
            return [{ url: `${GO_DOWNLOADS}/${file.filename}`, checksum: { algorithm: 'sha256', hex: file.sha256 }, format: 'tar.gz', root: 'go' }];
          },
        },
      ];
    });
  },
  marksSecurityReleases: false,
  bins: ['bin/go'],
  // GOTOOLCHAIN=local keeps a `toolchain` line in go.mod from fetching another Go than the one asked for.
  env: (dir) => ({ paths: [`${dir}/bin`], env: { GOROOT: dir }, defaults: { GOTOOLCHAIN: 'local' } }),
  // OSV files Go advisories by SemVer: 1.20 is 1.20.0. The standard library and the go command are two packages.
  osv: (version) => {
    const semver = semverOf(version);
    return semver === undefined
      ? []
      : [
          { ecosystem: 'Go', name: 'stdlib', version: semver },
          { ecosystem: 'Go', name: 'toolchain', version: semver },
        ];
  },
  endOfLife: (version) => ({ product: 'go', cycle: version.split('.').slice(0, 2).join('.').replace(/(rc|beta)\d+$/, '') }),
};

