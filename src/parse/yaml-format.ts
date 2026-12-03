// Block-style YAML writer for the plain objects Portler generates (Kubernetes manifests).

// Plain scalars start with a letter, `_`, or `/` so digits, dates, YAML indicators
// (`@`, `-`, `.`, `+`, `?`, `:`), and YAML 1.1/1.2 typed keywords are always quoted.
const SAFE_PLAIN = /^[A-Za-z_/][A-Za-z0-9_./@:+-]*$/;
const LOOKS_TYPED = /^(?:true|false|null|~|yes|no|on|off|y|n)$/i;

function formatScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string') throw new Error(`cannot serialize ${typeof value} to YAML`);

  if (SAFE_PLAIN.test(value) && !LOOKS_TYPED.test(value) && !value.endsWith(':')) return value;
  // Single-quoted YAML cannot safely preserve control chars or Unicode line breaks (NEL/LS/PS); JSON style can.
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029"\\]/.test(value)) {
    return JSON.stringify(value).replaceAll(
      /[\x7f-\x9f\u2028\u2029]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
  }
  return `'${value.replaceAll("'", "''")}'`;
}

function isScalar(value: unknown): boolean {
  return value === null || value === undefined || typeof value !== 'object';
}

function writeValue(value: unknown, indent: number, lines: string[]): void {
  const pad = ' '.repeat(indent);

  if (Array.isArray(value)) {
    for (const item of value) {
      if (isScalar(item)) {
        lines.push(`${pad}- ${formatScalar(item)}`);
        continue;
      }

      // Compact layout: "- " goes on the item's first line.
      const itemLines: string[] = [];
      writeValue(item, indent + 2, itemLines);
      if (itemLines.length === 0) {
        lines.push(`${pad}- ${Array.isArray(item) ? '[]' : '{}'}`);
        continue;
      }
      itemLines[0] = `${pad}- ${itemLines[0]!.slice(indent + 2)}`;
      lines.push(...itemLines);
    }
    return;
  }

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) continue;

    if (isScalar(entry)) {
      lines.push(`${pad}${formatScalar(key)}: ${formatScalar(entry)}`);
    } else if (Array.isArray(entry) && entry.length === 0) {
      lines.push(`${pad}${formatScalar(key)}: []`);
    } else if (!Array.isArray(entry) && Object.keys(entry as object).length === 0) {
      lines.push(`${pad}${formatScalar(key)}: {}`);
    } else {
      lines.push(`${pad}${formatScalar(key)}:`);
      writeValue(entry, indent + 2, lines);
    }
  }
}

export function formatYaml(document: unknown): string {
  if (isScalar(document)) return `${formatScalar(document)}\n`;

  const lines: string[] = [];
  writeValue(document, 0, lines);
  return `${lines.join('\n')}\n`;
}

export function formatYamlDocuments(documents: unknown[]): string {
  return documents.map((document) => `---\n${formatYaml(document)}`).join('');
}
