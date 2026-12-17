import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';

export interface Column {
  header: string;
  /** Shrinks first when the terminal is narrow, down to `min`. */
  flexible?: boolean;
  min?: number;
  /** Dropped, from the right, when the table still does not fit. */
  optional?: boolean;
}

const GAP = 2;

/** Column widths that fit `width`; a width of 0 drops the column. `prefix` is the selection marker's width. */
export function fitColumns(columns: readonly Column[], rows: readonly string[][], width: number, prefix = 2): number[] {
  const widths = columns.map((column, index) => Math.max(visibleWidth(column.header), ...rows.map((row) => visibleWidth(row[index] ?? ''))));
  const total = (): number => prefix + widths.reduce((sum, w) => sum + (w > 0 ? w + GAP : 0), 0) - GAP;
  for (let index = columns.length - 1; index >= 0 && total() > width; index -= 1) {
    const min = columns[index]!.min ?? 8;
    if (!columns[index]!.flexible || widths[index]! <= min) continue;
    widths[index] = Math.max(min, widths[index]! - (total() - width));
  }
  for (let index = columns.length - 1; index >= 0 && total() > width; index -= 1) {
    if (columns[index]!.optional) widths[index] = 0;
  }
  return widths;
}

/** One table line: cells padded to their widths and cut with `ellipsis`; `style` colors a cell after it is cut. */
export function tableLine(
  cells: readonly string[],
  widths: readonly number[],
  style?: (index: number, text: string) => string,
  ellipsis = '…',
): string {
  const parts: string[] = [];
  cells.forEach((cell, index) => {
    const w = widths[index] ?? 0;
    if (w <= 0) return;
    const cut = truncateToWidth(cell, w, ellipsis);
    const padded = cut + ' '.repeat(Math.max(0, w - visibleWidth(cut)));
    parts.push(style ? style(index, padded) : padded);
  });
  return parts.join(' '.repeat(GAP)).trimEnd();
}

/** The first row to show so `selected` stays in a window of `height` rows. */
export function windowStart(selected: number, count: number, height: number, previous: number): number {
  if (height <= 0 || count <= height) return 0;
  let start = Math.min(previous, count - height);
  if (selected < start) start = selected;
  if (selected >= start + height) start = selected - height + 1;
  return Math.max(0, start);
}
