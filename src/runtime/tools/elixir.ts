/**
 * Elixir from the Hex.pm builds (builds.hex.pm/builds/elixir/builds.txt lists each with its SHA-256). `1.18.4` is the
 * build for the oldest Erlang/OTP it supports, which runs on every newer one; `1.18.4-otp-27` is the build for OTP 27.
 * Elixir runs on Erlang: list `erlang@…` next to it.
 */
import { fail, type Release, type RuntimeTool } from '../tool.ts';

const BUILDS = 'https://builds.hex.pm/builds/elixir';

export const elixir: RuntimeTool = {
  name: 'elixir',
  source: () => BUILDS,
  indexUrl() {
    return `${this.source()}/builds.txt`;
  },
  validSelector: () => false,
  selectorHelp: 'a version such as 1, 1.18 or 1.18.4, or a build for one Erlang/OTP such as 1.18.4-otp-27',
  parseIndex(text) {
    return text.split('\n').flatMap((line): Release[] => {
      const [ref, , , sha256] = line.trim().split(/\s+/);
      // A branch build (`v1.18`, `main`) changes; only tagged releases.
      const match = /^v(\d+\.\d+\.\d+(?:-rc\.\d+)?(?:-otp-\d+)?)$/.exec(ref ?? '');
      if (!match || !sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return [];
      const version = match[1]!;
      return [
        {
          version,
          lts: false,
          security: false,
          // A zip of compiled Erlang code: the same file for every machine.
          has: () => true,
          async artifacts(target) {
            if (!sha256) throw fail('elixir', version, target);
            return [{ url: `${BUILDS}/v${version}.zip`, checksum: { algorithm: 'sha256', hex: sha256 }, format: 'zip', root: '' }];
          },
        },
      ];
    });
  },
  marksSecurityReleases: false,
  bins: ['bin/elixir', 'bin/mix', 'bin/iex'],
  needs: 'erlang',
  // Elixir expects UTF-8 file names; without a UTF-8 locale (a slim image has none set) Erlang assumes latin1.
  env: (dir) => ({ paths: [`${dir}/bin`], env: {}, defaults: { ELIXIR_ERL_OPTIONS: '+fnu' } }),
  endOfLife: (version) => ({ product: 'elixir', cycle: version.split('.').slice(0, 2).join('.') }),
};
