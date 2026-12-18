// Styles for the screens. NO_COLOR (https://no-color.org) drops colors; bold, dim and inverse stay, so the
// selection still shows. Without a UTF-8 locale (a bare SSH session), tmux prints "_" for "…", so ASCII stands in.
export interface Theme {
  /** "…", or "~" without a UTF-8 locale. */
  ellipsis: string;
  /** Before a project whose checkouts show, and one whose are hidden. */
  unfolded: string;
  folded: string;
  /** The line above a dialog: "─", or "-". */
  rule: string;
  bold(text: string): string;
  dim(text: string): string;
  inverse(text: string): string;
  green(text: string): string;
  red(text: string): string;
  yellow(text: string): string;
  cyan(text: string): string;
}

function sgr(open: string, close: string): (text: string) => string {
  return (text) => (text ? `\x1b[${open}m${text}\x1b[${close}m` : text);
}

// The first of these that is set decides, as for the C library.
export function isUtf8Locale(env: NodeJS.ProcessEnv): boolean {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
  return /utf-?8/i.test(locale);
}

export function makeTheme(env: NodeJS.ProcessEnv = process.env): Theme {
  const color = !env.NO_COLOR;
  const utf8 = isUtf8Locale(env);
  const plain = (text: string): string => text;
  return {
    ellipsis: utf8 ? '…' : '~',
    unfolded: utf8 ? '▾' : '-',
    folded: utf8 ? '▸' : '+',
    rule: utf8 ? '─' : '-',
    bold: sgr('1', '22'),
    dim: sgr('2', '22'),
    inverse: sgr('7', '27'),
    green: color ? sgr('32', '39') : plain,
    red: color ? sgr('31', '39') : plain,
    yellow: color ? sgr('33', '39') : plain,
    cyan: color ? sgr('36', '39') : plain,
  };
}

/** No styles at all, for tests that compare text. */
export const PLAIN_THEME: Theme = {
  ellipsis: '…',
  unfolded: '▾',
  folded: '▸',
  rule: '-',
  bold: (text) => text,
  dim: (text) => text,
  inverse: (text) => text,
  green: (text) => text,
  red: (text) => text,
  yellow: (text) => text,
  cyan: (text) => text,
};

export function stateColor(theme: Theme, state: string): (text: string) => string {
  if (state === 'running') return theme.green;
  if (state === 'gone' || state === 'dead') return theme.red;
  if (state === 'unknown') return theme.yellow;
  return theme.dim;
}
