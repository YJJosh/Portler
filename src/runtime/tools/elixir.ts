/**
 * Elixir from the Hex.pm builds (builds.hex.pm/builds/elixir/builds.txt lists each with its SHA-256). `1.18.4` is the
 * build for the oldest Erlang/OTP it supports, which runs on the newer ones it supports too; `1.18.4-otp-27` is the
 * build for OTP 27. Hex.pm has some releases (1.19.0) only as builds per OTP: the plain version is then the build for
 * the oldest of them. Elixir runs on Erlang: list `erlang@…` next to it.
 */
import { fail, type Release, type RuntimeTool } from '../tool.ts';

const BUILDS = 'https://builds.hex.pm/builds/elixir';

function build(version: string, file: string, sha256: string): Release {
  return {
    version,
    lts: false,
    security: false,
    // A zip of compiled Erlang code: the same file for every machine.
    has: () => true,
    async artifacts(target) {
      if (!sha256) throw fail('elixir', version, target);
      return [{ url: `${BUILDS}/v${file}.zip`, checksum: { algorithm: 'sha256', hex: sha256 }, format: 'zip', root: '' }];
    },
  };
}

/** The Erlang/OTP major versions Hex.pm has a build of Elixir `version` for (`1.18.4-otp-27` names its own), oldest
 * first; empty when it lists none. */
export function elixirOtpBuilds(releases: readonly Release[], version: string): number[] {
  const base = version.replace(/-otp-\d+$/, '');
  return releases.flatMap((release) => {
    const match = /-otp-(\d+)$/.exec(release.version);
    return match && release.version === `${base}-otp-${match[1]}` ? [Number(match[1])] : [];
  }).sort((a, b) => a - b);
}

/**
 * Why Elixir `version` cannot run on Erlang/OTP `otp` (a major version), from the builds Hex.pm lists; undefined when
 * it can, or when the list does not tell. The oldest OTP is the release's own oldest build (its plain build is made
 * with that one). The newest is the newest build of any release in its line: Hex.pm made no `-otp-28` build of 1.18.5
 * and later, which run on OTP 28 as 1.18.4 does. Without `checkNewest` (an old list, which may predate builds for a newer
 * OTP) only the oldest is checked.
 */
export function elixirOtpMismatch(releases: readonly Release[], version: string, otp: number, erlangEntry: string, checkNewest = true): string | undefined {
  const builds = elixirOtpBuilds(releases, version);
  const builtFor = /-otp-(\d+)$/.exec(version)?.[1];
  const base = version.replace(/-otp-\d+$/, '');
  if (builtFor !== undefined && otp < Number(builtFor)) {
    return `elixir ${version} is built for Erlang/OTP ${builtFor}, and ${erlangEntry} is OTP ${otp}: list erlang@${builtFor}${builds.includes(otp) ? `, or elixir@${base}-otp-${otp}` : ''}`;
  }
  if (builds.length === 0) return undefined;
  const line = /^\d+\.\d+\./.exec(base)?.[0];
  const inLine = releases.flatMap((release) => {
    const match = /^(\d+\.\d+\.\d+)-otp-(\d+)$/.exec(release.version);
    return match && line !== undefined && match[1]!.startsWith(line) ? [Number(match[2])] : [];
  });
  const oldest = Math.max(builds[0]!, Number(builtFor ?? 0));
  const newest = Math.max(oldest, ...builds, ...inLine);
  if (otp >= oldest && (otp <= newest || !checkNewest)) return undefined;
  return `elixir ${builtFor === undefined ? base : version} runs on Erlang/OTP ${oldest === newest ? oldest : `${oldest} to ${newest}`}, and ${erlangEntry} is OTP ${otp}: list an erlang in that range, or another elixir`;
}

export const elixir: RuntimeTool = {
  name: 'elixir',
  source: () => BUILDS,
  indexUrl() {
    return `${this.source()}/builds.txt`;
  },
  validSelector: () => false,
  selectorHelp: 'a version such as 1, 1.18 or 1.18.4, or a build for one Erlang/OTP such as 1.18.4-otp-27',
  parseIndex(text) {
    const releases = text.split('\n').flatMap((line): Release[] => {
      const [ref, , , sha256] = line.trim().split(/\s+/);
      // A branch build (`v1.18`, `main`) changes; only tagged releases.
      const match = /^v(\d+\.\d+\.\d+(?:-rc\.\d+)?(?:-otp-\d+)?)$/.exec(ref ?? '');
      if (!match || !sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return [];
      return [build(match[1]!, match[1]!, sha256)];
    });
    // A release with builds per OTP only: its plain version is the build for the oldest, as Hex.pm's plain builds are.
    const plain = new Set(releases.map((release) => release.version));
    const oldest = new Map<string, { otp: number; release: Release }>();
    for (const release of releases) {
      const match = /^(.+)-otp-(\d+)$/.exec(release.version);
      if (!match || plain.has(match[1]!)) continue;
      const otp = Number(match[2]);
      if (!oldest.has(match[1]!) || otp < oldest.get(match[1]!)!.otp) oldest.set(match[1]!, { otp, release });
    }
    for (const [version, { release }] of oldest) {
      releases.push({ ...release, version, artifacts: (target, signal) => release.artifacts(target, signal) });
    }
    return releases;
  },
  marksSecurityReleases: false,
  bins: ['bin/elixir', 'bin/mix', 'bin/iex'],
  needs: 'erlang',
  // Elixir expects UTF-8 file names; without a UTF-8 locale (a slim image has none set) Erlang assumes latin1.
  env: (dir) => ({ paths: [`${dir}/bin`], env: {}, defaults: { ELIXIR_ERL_OPTIONS: '+fnu' } }),
  endOfLife: (version) => ({ product: 'elixir', cycle: version.split('.').slice(0, 2).join('.') }),
};
