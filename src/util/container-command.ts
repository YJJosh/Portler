// Words a shell runs itself, which `exec` cannot replace the shell with, and words that start a compound command.
const SHELL_WORDS = new Set([
  '.', ':', '[', '[[', '{', '!', 'alias', 'bg', 'break', 'builtin', 'case', 'cd', 'command', 'continue', 'declare', 'do',
  'done', 'elif', 'else', 'esac', 'eval', 'exec', 'exit', 'export', 'fc', 'fg', 'fi', 'for', 'function', 'getopts', 'hash',
  'if', 'in', 'jobs', 'let', 'local', 'popd', 'pushd', 'read', 'readonly', 'return', 'select', 'set', 'shift', 'shopt',
  'source', 'then', 'time', 'times', 'trap', 'type', 'typeset', 'ulimit', 'umask', 'unalias', 'unset', 'until', 'wait',
  'while',
]);

/** Whether `command` is one simple command: no `;`, `&`, `|`, parentheses or line break outside quotes and `$(...)`,
 * where `>&` and `<&` (as in `2>&1`) are redirections. */
function isSimple(command: string): boolean {
  let quote: string | undefined;
  let substitution = 0;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;
    if (quote) {
      if (char === quote) quote = undefined;
      else if (char === '\\' && quote === '"') i += 1;
      continue;
    }
    if (char === '\\') i += 1;
    else if (char === "'" || char === '"') quote = char;
    else if (char === '$' && command[i + 1] === '(') {
      substitution += 1;
      i += 1;
    } else if (substitution > 0) {
      if (char === '(') substitution += 1;
      else if (char === ')') substitution -= 1;
    } else if (char === '&' && (command[i - 1] === '>' || command[i - 1] === '<')) continue;
    else if (';&|()\r\n'.includes(char)) return false;
  }
  return quote === undefined && substitution === 0;
}

/**
 * The `command` of a container service, for `sh -lc`. A single simple command gets `exec` in front, so the app
 * replaces the shell and gets the stop signal (SIGTERM) itself, as it does without Docker; a shell that waits for it
 * would die of the signal, or as PID 1 ignore it, and the app would be killed without a chance to shut down. Anything
 * else stays as written (several commands, a builtin, `VAR=value` or a redirection first, a first word the shell has
 * to expand): put `exec` before its last command to get the same.
 */
export function containerShellCommand(command: string): string {
  const trimmed = command.trim();
  if (trimmed === '' || !isSimple(trimmed)) return command;
  const first = trimmed.split(/\s+/, 1)[0]!;
  if (SHELL_WORDS.has(first) || /[=<>'"\\$`*?[{}~!]/.test(first)) return command;
  return `exec ${trimmed}`;
}
