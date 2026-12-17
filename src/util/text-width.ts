/** Text as a terminal lays it out: East Asian wide and full-width characters take two columns, combining marks none. */

// East Asian Wide (W) and Fullwidth (F) blocks, as wcwidth counts them; emoji blocks too.
const WIDE: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3],
  [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1],
  [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea],
  [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b],
  [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55],
  [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xa960, 0xa97f],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6],
  [0x16fe0, 0x16fe4], [0x17000, 0x18cd5], [0x1b000, 0x1b2fb], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e], [0x1f191, 0x1f19a], [0x1f200, 0x1f251], [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff],
  [0x1f7e0, 0x1f7eb], [0x1f90c, 0x1f9ff], [0x1fa70, 0x1faff], [0x20000, 0x2fffd], [0x30000, 0x3fffd],
];

const ZERO = /^[\p{Mn}\p{Me}\p{Cf}]$/u;

function charWidth(char: string): number {
  const code = char.codePointAt(0)!;
  if (ZERO.test(char)) return 0;
  for (const [start, end] of WIDE) {
    if (code < start) break;
    if (code <= end) return 2;
  }
  return 1;
}

/** How many terminal columns `text` takes. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) width += charWidth(char);
  return width;
}

/** `text` with spaces after it up to `width` columns. */
export function padToWidth(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)));
}

/** The start of `text` that fits `width` columns. */
function head(chars: readonly string[], width: number): string {
  let used = 0;
  let out = '';
  for (const char of chars) {
    if (used + charWidth(char) > width) break;
    used += charWidth(char);
    out += char;
  }
  return out;
}

/** `text` cut to `max` columns with `…` at the end; as it is when it fits. */
export function fitEnd(text: string, max: number): string {
  if (displayWidth(text) <= max) return text;
  return `${head([...text], max - 1)}…`;
}

/** `text` cut to `max` columns with `…` in the middle, keeping more of the end (a path's last folders). */
export function fitMiddle(text: string, max: number): string {
  if (displayWidth(text) <= max) return text;
  const chars = [...text];
  const start = head(chars, Math.floor((max - 1) / 3));
  const end = head([...chars].reverse(), max - 1 - displayWidth(start));
  return `${start}…${[...end].reverse().join('')}`;
}
