/** Node.js from nodejs.org/dist: index.json lists the releases and their builds, each release's SHASUMS256.txt the
 * checksums, which count only once SHASUMS256.txt.sig shows a Node.js releaser signed them. */
import { pinnedKeys, verifyDetached, type PgpKey } from '../pgp.ts';
import { NODE_RELEASE_KEYS } from '../pgp-keys.ts';
import { fail, keptBytes, keptText, parseSums, type RuntimeTool, type Release } from '../tool.ts';
import type { RuntimeTarget } from '../platform.ts';
import { isObject } from '../../util/guards.ts';

let keys: PgpKey[] | undefined;
const sumLists = new Map<string, Promise<Map<string, string>>>();

/** The release's checksums, signed by a Node.js releaser. A kept copy that fails the check, or lacks `file`, is read
 * once more from the network; a failed download is not tried again. */
async function signedSums(url: string, file: string, signal?: AbortSignal): Promise<string | undefined> {
  let checking = false;
  const read = async (refresh: boolean): Promise<Map<string, string>> => {
    checking = false;
    const text = await keptText('node', url, signal, refresh);
    const signature = await keptBytes('node', `${url}.sig`, signal, refresh).catch((error: Error) => {
      if (!/ answered 404\b/.test(error.message)) throw error;
      throw new Error(`${error.message}: this Node.js release is not signed (as none before 6.9 is), and Portler does not install it`);
    });
    checking = true;
    keys ??= pinnedKeys(NODE_RELEASE_KEYS);
    await verifyDetached(Buffer.from(text, 'utf8'), signature, keys, url);
    return parseSums(text);
  };
  let pending = sumLists.get(url);
  if (!pending) {
    pending = read(false).catch((error: unknown) => {
      if (signal?.aborted || !checking) throw error;
      return read(true);
    });
    sumLists.set(url, pending);
    pending.catch(() => sumLists.delete(url));
  }
  const sums = await pending;
  if (sums.has(file)) return sums.get(file);
  const fresh = read(true);
  sumLists.set(url, fresh);
  fresh.catch(() => sumLists.delete(url));
  return (await fresh).get(file);
}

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
            const sha256 = await signedSums(`${base}/v${version}/SHASUMS256.txt`, `${file}.tar.gz`, signal);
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

