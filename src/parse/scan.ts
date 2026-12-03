// Quote-aware scanning shared by the YAML and dotenv parsers.

// A quote opens a span only after one of these, so the apostrophe in `msg: it's fine # note` stays literal.
const QUOTE_OPENER_PREDECESSORS = /[\s:=,[{(-]/;

function opensQuotedSpan(input: string, index: number): boolean {
  if (index === 0) return true;
  return QUOTE_OPENER_PREDECESSORS.test(input[index - 1]!);
}

/** -1 when nothing matches. `predicate` never sees quoted characters or the quotes themselves. */
export function findUnquoted(input: string, predicate: (char: string, index: number) => boolean): number {
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;

    if (quote) {
      if (quote === '"' && char === '\\' && !escaped) {
        escaped = true;
        continue;
      }

      // YAML writes a quote inside single quotes as `''` (formatYaml does too).
      if (quote === "'" && char === "'" && input[index + 1] === "'") {
        index += 1;
        continue;
      }

      if (char === quote && !escaped) quote = null;
      escaped = false;
      continue;
    }

    if ((char === '"' || char === "'") && opensQuotedSpan(input, index)) {
      quote = char;
      continue;
    }

    if (predicate(char, index)) return index;
  }

  return -1;
}

/** Strip an unquoted trailing `# comment` (only when the `#` starts the line or follows whitespace) and trim the end. */
export function stripComment(input: string): string {
  const index = findUnquoted(input, (char, at) => char === '#' && (at === 0 || /\s/.test(input[at - 1] ?? '')));
  return (index === -1 ? input : input.slice(0, index)).trimEnd();
}

/** Unquote a `"..."` value, tolerating invalid escapes by falling back to a plain slice. */
export function unquoteDoubleQuoted(value: string): string {
  try {
    // `\$` and `\``, as a shell reads them inside double quotes (formatDotEnv writes them); `\\` pairs stay for JSON.
    return JSON.parse(value.replaceAll(/\\([\\$`])/g, (escape, char: string) => (char === '\\' ? escape : char))) as string;
  } catch {
    return value.slice(1, -1);
  }
}
