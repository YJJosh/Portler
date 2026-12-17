// The command runner of `ps --all` and `volumes --all`: a hung Docker daemon or cluster must not hold up the list,
// and Ctrl-C must not leave a lookup running.
import os from 'node:os';
import { runCommand, type CommandRunner } from '../util/exec.ts';

/** What a result says of a command that did not answer in time. */
export const DEADLINE_TEXT = 'did not answer within';

const active = new Set<AbortController>();
let interrupted: NodeJS.Signals | undefined;
let listening = false;

function exitCodeOf(signal: NodeJS.Signals): number {
  return 128 + (os.constants.signals[signal] ?? 1);
}

// runCommand starts each lookup in a process group of its own, which a terminal's Ctrl-C does not reach: stop them
// here (SIGKILL follows after 2 s), then exit as the signal would have.
function listenForInterrupts(): void {
  if (listening) return;
  listening = true;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      interrupted ??= signal;
      if (active.size === 0) process.exit(exitCodeOf(signal));
      for (const controller of active) controller.abort(signal === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
    });
  }
}

/**
 * Runs commands that give up after `ms`, as a failed result (code -1) instead of an error. `shared`: one deadline for
 * every command of this runner, counted from its first command (a project's cluster lookups take several kubectl calls).
 */
export function runnerWithDeadline(ms: number, options: { shared?: boolean } = {}, run: CommandRunner = runCommand): CommandRunner {
  let sharedDeadline: AbortSignal | undefined;
  return async (command, args, input) => {
    listenForInterrupts();
    const deadline = options.shared ? (sharedDeadline ??= AbortSignal.timeout(ms)) : AbortSignal.timeout(ms);
    const controller = new AbortController();
    active.add(controller);
    const signal = AbortSignal.any([deadline, controller.signal]);
    try {
      return await run(command, args, input, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      return { code: -1, stdout: '', stderr: deadline.aborted ? `${command} ${DEADLINE_TEXT} ${ms / 1000} s` : `${command} was interrupted` };
    } finally {
      active.delete(controller);
      if (interrupted !== undefined && active.size === 0) process.exit(exitCodeOf(interrupted));
    }
  };
}
