import type { Assignments, PortTransport } from '../types/index.ts';
import { displayWidth, padToWidth } from '../util/text-width.ts';

/** `indent` goes before every line, the dashes too. Columns line up by display width, so wide (CJK) text does too. */
export function printTable(headers: string[], rows: string[][], indent = ''): void {
  const widths = headers.map((header, column) => Math.max(displayWidth(header), ...rows.map((row) => displayWidth(row[column] ?? ''))));
  const line = (cells: string[]): string =>
    cells
      .map((cell, column) => (column === cells.length - 1 ? cell : padToWidth(cell, widths[column]!)))
      .join('  ')
      .trimEnd();

  process.stdout.write(`${indent}${line(headers)}\n`);
  process.stdout.write(`${indent}${line(widths.map((width) => '-'.repeat(width)))}\n`);
  for (const row of rows) process.stdout.write(`${indent}${line(row)}\n`);
}

/** `19132/udp` or `7777/tcp+udp`, plain for TCP. The URL column says http:// for
 * UDP too, so only this column shows the transport. */
export function portLabel(port: number, transport: PortTransport | undefined): string {
  return transport === undefined || transport === 'tcp' ? String(port) : `${port}/${transport}`;
}

export function printPortTable(assignments: Assignments, serviceNames?: string[]): void {
  const names = serviceNames?.length ? serviceNames : Object.keys(assignments);
  const rows = names
    .filter((name) => assignments[name])
    .map((name) => {
      const assignment = assignments[name]!;
      return [name, portLabel(assignment.port, assignment.transport), assignment.url];
    });

  if (rows.length === 0) {
    process.stdout.write('[portler] no assigned ports\n');
    return;
  }

  printTable(['SERVICE', 'PORT', 'URL'], rows);
}

/** `--json` output: one JSON value on stdout. Messages and warnings stay on stderr. */
export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
