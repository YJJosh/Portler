/** Version numbers as the upstream indexes write them, without a `v` or `go` prefix: 24.11.0, 1.27.4, 1.20, 1.21rc2. */

interface ParsedVersion {
  numbers: number[];
  /** Text after the numbers: `rc2`, `-alpha.1`. Empty for a stable release. */
  pre: string;
}

function parse(version: string): ParsedVersion | undefined {
  const match = /^(\d+(?:\.\d+)*)(.*)$/.exec(version);
  if (!match) return undefined;
  return { numbers: match[1]!.split('.').map(Number), pre: match[2]! };
}

/** Numbers first (1.20 equals 1.20.0), then a stable release before a prerelease of the same numbers. */
export function compareVersions(a: string, b: string): number {
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return a.localeCompare(b);
  for (let i = 0; i < Math.max(left.numbers.length, right.numbers.length); i += 1) {
    const diff = (left.numbers[i] ?? 0) - (right.numbers[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === '') return 1;
  if (right.pre === '') return -1;
  return left.pre.localeCompare(right.pre);
}

/** A selector that names one release: three numbers, or a prerelease. `24` and Go's `1.20` are prefixes. */
export function isExact(selector: string): boolean {
  const parsed = parse(selector);
  return parsed !== undefined && (parsed.numbers.length >= 3 || parsed.pre !== '');
}

export function isStable(version: string): boolean {
  return parse(version)?.pre === '';
}

/** `24` matches every stable 24.x.y and `1.2` every stable 1.2.x but not 1.20; a full version or a prerelease matches only itself. */
export function matchesSelector(version: string, selector: string): boolean {
  if (version === selector) return true;
  const wanted = parse(selector);
  const actual = parse(version);
  if (!wanted || !actual || wanted.pre !== '' || actual.pre !== '') return false;
  if (wanted.numbers.length > actual.numbers.length) {
    // go1.20 is the first 1.20 release: a selector 1.20.0 means it.
    return wanted.numbers.every((part, i) => part === (actual.numbers[i] ?? 0));
  }
  return wanted.numbers.every((part, i) => part === actual.numbers[i]);
}

export function newest(versions: readonly string[]): string | undefined {
  return [...versions].sort(compareVersions).at(-1);
}

/** `24.11.0` for OSV, which compares SemVer as the Go vulnerability database writes it: 1.20 → 1.20.0, 1.21rc2 → 1.21.0-rc.2. */
export function semverOf(version: string): string | undefined {
  const parsed = parse(version);
  if (!parsed || parsed.numbers.length > 3) return undefined;
  const core = [...parsed.numbers, 0, 0].slice(0, 3).join('.');
  if (parsed.pre === '') return core;
  if (parsed.pre.startsWith('-')) return `${core}${parsed.pre}`;
  return `${core}-${parsed.pre.replace(/^([a-z]+)(\d+)$/, '$1.$2')}`;
}
