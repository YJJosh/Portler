// Words a shell runs itself, which `exec` cannot replace the shell with, and words that start a compound command.
const SHELL_WORDS = new Set([
  '.', ':', '[', '[[', '{', '!', 'alias', 'bg', 'break', 'case', 'cd', 'command', 'continue', 'do', 'done', 'elif', 'else',
  'esac', 'eval', 'exec', 'exit', 'export', 'fc', 'fg', 'fi', 'for', 'function', 'getopts', 'hash', 'if', 'in', 'jobs',
  'local', 'read', 'readonly', 'return', 'select', 'set', 'shift', 'source', 'then', 'time', 'times', 'trap', 'type',
  'ulimit', 'umask', 'unalias', 'unset', 'until', 'wait', 'while',
]);

/**
 * The `command` of a container service, for `sh -lc`. A single simple command gets `exec` in front, so the app
 * replaces the shell and gets the stop signal (SIGTERM) itself, as it does without Docker; a shell that waits for it
 * would die of the signal, or as PID 1 ignore it, and the app would be killed without a chance to shut down. Anything
 * the shell has to keep running for (`;`, `&&`, a pipe, `&`, a line break, a builtin, `VAR=value` or a redirection
 * first) stays as written: put `exec` before its last command to get the same.
 */
export function containerShellCommand(command: string): string {
  const trimmed = command.trim();
  if (trimmed === '' || /[;&|\r\n]/.test(trimmed) || trimmed.includes('()')) return command;
  const first = trimmed.split(/\s+/, 1)[0]!;
  // A redirection first (`>log node w.js`) hides the command word, which may be a builtin or an assignment.
  if (SHELL_WORDS.has(first) || first.includes('=') || /^[({!]/.test(first) || /^\d*[<>]/.test(first)) return command;
  return `exec ${trimmed}`;
}
