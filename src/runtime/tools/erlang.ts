/**
 * Erlang/OTP from prebuilt releases, as mise and setup-beam install it: on Linux the Hex.pm builds for Ubuntu 22.04
 * (builds.hex.pm/builds/otp/[arm64/]ubuntu-22.04/builds.txt lists each build with its SHA-256), which run on that
 * Ubuntu, Debian 12 and anything newer; on macOS the Erlang Ecosystem Foundation's builds (github.com/erlef/otp_builds),
 * whose sigstore bundle names each file's SHA-256.
 */
import { fail, keptUsable, noMuslBuilds, type Release, type RuntimeTool } from '../tool.ts';
import type { RuntimeTarget } from '../platform.ts';
import { provenanceDigests } from './ruby.ts';

const HEX = 'https://builds.hex.pm/builds/otp';
const ERLEF = 'https://github.com/erlef/otp_builds';

function hexPath(target: RuntimeTarget): string {
  return `${HEX}/${target.arch === 'arm64' ? 'arm64/' : ''}ubuntu-22.04`;
}

const VERSION = /^(\d+(?:\.\d+)*(?:-rc\d+)?)$/;

const NO_CHECKSUM = 'Hex.pm lists its Linux build without a checksum, so Portler does not install it';

/** `OTP-28.1 <commit> <date> <sha256>`. A build without a checksum (older releases) is listed as a release Portler
 * cannot install, so the error says so instead of calling the version unknown. */
function hexReleases(text: string): Release[] {
  return text.split('\n').flatMap((line): Release[] => {
    const [ref, , , sha256] = line.trim().split(/\s+/);
    const version = ref?.startsWith('OTP-') ? ref.slice(4) : undefined;
    if (!version || !VERSION.test(version)) return [];
    if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) {
      return [
        {
          version,
          lts: false,
          security: false,
          has: () => false,
          unchecked: (target) => (target.os === 'linux' && target.libc !== 'musl' ? NO_CHECKSUM : undefined),
          async artifacts(target) {
            throw fail('erlang', version, target);
          },
        },
      ];
    }
    return [
      {
        version,
        lts: false,
        security: false,
        // The list is for one Linux machine; musl has none.
        has: (target) => target.os === 'linux' && target.libc !== 'musl',
        async artifacts(target) {
          if (target.os !== 'linux' || target.libc === 'musl') throw fail('erlang', version, target);
          return [{ url: `${hexPath(target)}/OTP-${version}.tar.gz`, checksum: { algorithm: 'sha256', hex: sha256 }, format: 'tar.gz', root: `OTP-${version}` }];
        },
      },
    ];
  });
}

/** The git tags of erlef/otp_builds (`OTP-28.1`), each a release with a build per Mac. */
function erlefReleases(text: string): Release[] {
  return [...text.matchAll(/ refs\/tags\/OTP-(\S+)$/gm)].flatMap(([, version]): Release[] => {
    if (!VERSION.test(version!)) return [];
    return [
      {
        version: version!,
        lts: false,
        security: false,
        has: (target) => target.os === 'darwin',
        async artifacts(target, signal) {
          if (target.os !== 'darwin') throw fail('erlang', version!, target);
          const file = `otp-${target.arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin.tar.gz`;
          const base = `${ERLEF}/releases/download/OTP-${version}`;
          // The bundle names its one subject `otp.tar.gz`.
          const sha256 = await keptUsable('erlang', `${base}/${file}.sigstore`, signal, (text) => {
            const digests = [...provenanceDigests(text).values()];
            return digests.length === 1 ? digests[0] : undefined;
          });
          if (!sha256) throw fail('erlang', version!, target);
          return [{ url: `${base}/${file}`, checksum: { algorithm: 'sha256', hex: sha256 }, format: 'tar.gz', root: '' }];
        },
      },
    ];
  });
}

export const erlang: RuntimeTool = {
  name: 'erlang',
  unsupported: noMuslBuilds('erlang'),
  source: () => HEX,
  indexUrl(target) {
    return target.os === 'darwin' ? `${ERLEF}.git/info/refs?service=git-upload-pack` : `${hexPath(target)}/builds.txt`;
  },
  validSelector: () => false,
  selectorHelp: 'a version such as 28, 28.1 or 28.1.1',
  parseIndex(text) {
    return text.includes('refs/tags/') ? erlefReleases(text) : hexReleases(text);
  },
  marksSecurityReleases: false,
  bins: ['bin/erl', 'bin/erlc'],
  // The Linux builds come unset: their Install script writes bin/ and the boot files. `-cross` installs into the
  // current folder for the folder named, which does not exist yet.
  setup: (target) => (target.os === 'linux' ? ['Install', '-cross', '-minimal', '{dir}'] : undefined),
  env: (dir) => ({ paths: [`${dir}/bin`], env: {}, defaults: {} }),
  osv: (version) => [{ ecosystem: 'GIT', name: 'https://github.com/erlang/otp', version: `OTP-${version}`, tag: `OTP-${version}` }],
  endOfLife: (version) => ({ product: 'erlang', cycle: version.split('.')[0]! }),
};
