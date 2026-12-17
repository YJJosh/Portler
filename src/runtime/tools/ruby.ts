/**
 * Ruby as mise installs it without compiling: the builds of github.com/jdx/ruby. Its git tags (one request to the
 * repository's ref list) name the builds: `4.0.10`, rebuilt as `4.0.10-2`; Portler takes the newest build. Each build's
 * `.intoto.jsonl` provenance names every file with its SHA-256.
 */
import { fail, keptUsable, noMuslBuilds, type Release, type RuntimeTool } from '../tool.ts';
import type { RuntimeTarget } from '../platform.ts';
import { isObject } from '../../util/guards.ts';

const REPO = 'https://github.com/jdx/ruby';

/** The build's name for a machine; there is none for musl or Intel Macs. */
function platform(target: RuntimeTarget): string | undefined {
  if (target.os === 'darwin') return target.arch === 'arm64' ? 'macos' : undefined;
  if (target.libc === 'musl') return undefined;
  return target.arch === 'arm64' ? 'arm64_linux' : 'x86_64_linux';
}

/** File name to SHA-256 from an in-toto provenance file: one DSSE envelope per line, its payload a statement with subjects. */
export function provenanceDigests(text: string): Map<string, string> {
  const digests = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const bundle: unknown = JSON.parse(line);
    const envelope = isObject(bundle) && isObject(bundle.dsseEnvelope) ? bundle.dsseEnvelope : bundle;
    if (!isObject(envelope) || typeof envelope.payload !== 'string') continue;
    const statement: unknown = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));
    if (!isObject(statement) || !Array.isArray(statement.subject)) continue;
    for (const subject of statement.subject) {
      if (isObject(subject) && typeof subject.name === 'string' && isObject(subject.digest) && typeof subject.digest.sha256 === 'string' && /^[0-9a-f]{64}$/.test(subject.digest.sha256)) {
        const known = digests.get(subject.name);
        if (known !== undefined && known !== subject.digest.sha256) throw new Error(`the provenance names ${subject.name} with two different checksums`);
        digests.set(subject.name, subject.digest.sha256);
      }
    }
  }
  return digests;
}

export const ruby: RuntimeTool = {
  name: 'ruby',
  unsupported: (target) =>
    noMuslBuilds('ruby')(target) ??
    (target.os === 'darwin' && target.arch === 'x64' ? "ruby has no builds for Intel Macs, only for Apple silicon; use the system's ruby without an entry for it" : undefined),
  source: () => REPO,
  indexUrl() {
    return `${this.source()}.git/info/refs?service=git-upload-pack`;
  },
  validSelector: () => false,
  selectorHelp: 'a version such as 3, 3.4 or 3.4.5',
  parseIndex(text) {
    // `<sha> refs/tags/4.0.10-2`, each line with its pkt-line length in front.
    const builds = new Map<string, { tag: string; rebuild: number }>();
    for (const match of text.matchAll(/ refs\/tags\/((\d+\.\d+\.\d+(?:-preview\d+|-rc\d+)?)(?:-(\d+))?)$/gm)) {
      const [, tag, version, rebuild] = match;
      const known = builds.get(version!);
      const number = rebuild === undefined ? 0 : Number(rebuild);
      if (!known || number > known.rebuild) builds.set(version!, { tag: tag!, rebuild: number });
    }
    if (builds.size === 0) throw new Error('the Ruby build list has no versions');
    return [...builds].map(
      ([version, { tag }]): Release => ({
        version,
        lts: false,
        security: false,
        has: (target) => platform(target) !== undefined,
        async artifacts(target, signal) {
          const name = platform(target);
          if (!name) throw fail('ruby', version, target);
          const file = `ruby-${version}.${name}.tar.gz`;
          const sha256 = await keptUsable('ruby', `${REPO}/releases/download/${tag}/ruby-${version}.intoto.jsonl`, signal, (text) => provenanceDigests(text).get(file));
          if (!sha256) throw fail('ruby', version, target);
          return [{ url: `${REPO}/releases/download/${tag}/${file}`, checksum: { algorithm: 'sha256', hex: sha256 }, format: 'tar.gz', root: '*' }];
        },
      }),
    );
  },
  marksSecurityReleases: false,
  bins: ['bin/ruby'],
  env: (dir) => ({ paths: [`${dir}/bin`], env: {}, defaults: {} }),
  // Ruby's tags are v3_4_9 up to 3.x and v4.0.10 from 4.0.
  osv: (version) => [
    { ecosystem: 'GIT', name: 'https://github.com/ruby/ruby', version, tag: `v${Number.parseInt(version, 10) >= 4 ? version : version.replace(/[.-]/g, '_')}` },
  ],
  endOfLife: (version) => ({ product: 'ruby', cycle: version.split('.').slice(0, 2).join('.') }),
};
