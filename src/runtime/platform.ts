/** The machines a runtime download is for: Linux (glibc or musl) and macOS, on x64 and arm64. */

export interface RuntimeTarget {
  os: 'linux' | 'darwin';
  arch: 'x64' | 'arm64';
  /** Linux only: musl (Alpine) needs builds of its own. */
  libc?: 'glibc' | 'musl';
}

/** `linux-x64`, `linux-x64-musl`, `darwin-arm64`: the suffix of an install folder. */
export function targetName(target: RuntimeTarget): string {
  return `${target.os}-${target.arch}${target.libc === 'musl' ? '-musl' : ''}`;
}

function isMusl(): boolean {
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return report?.header?.glibcVersionRuntime === undefined;
}

let host: RuntimeTarget | undefined;

/** This machine. Throws on a system no runtime download exists for here. */
export function hostTarget(): RuntimeTarget {
  if (host) return host;
  const os = process.platform;
  const arch = process.arch;
  if ((os !== 'linux' && os !== 'darwin') || (arch !== 'x64' && arch !== 'arm64')) {
    throw new Error(`runtime downloads work on Linux and macOS, on x64 and arm64; this machine is ${os}-${arch}`);
  }
  host = os === 'linux' ? { os, arch, libc: isMusl() ? 'musl' : 'glibc' } : { os, arch };
  return host;
}

/** Every machine a runtime download can be for, as `portler lock` records them. */
export const ALL_TARGETS: readonly RuntimeTarget[] = [
  { os: 'linux', arch: 'x64', libc: 'glibc' },
  { os: 'linux', arch: 'arm64', libc: 'glibc' },
  { os: 'linux', arch: 'x64', libc: 'musl' },
  { os: 'linux', arch: 'arm64', libc: 'musl' },
  { os: 'darwin', arch: 'x64' },
  { os: 'darwin', arch: 'arm64' },
];

/** The two Linux machines a generated image is built for, by Debian's architecture name. */
export const IMAGE_TARGETS = { amd64: { os: 'linux', arch: 'x64', libc: 'glibc' }, arm64: { os: 'linux', arch: 'arm64', libc: 'glibc' } } as const satisfies Record<
  string,
  RuntimeTarget
>;
