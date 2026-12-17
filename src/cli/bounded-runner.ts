// The command runner of `ps --all` and `volumes --all`: a hung Docker daemon or cluster must not hold up the list,
// and Ctrl-C must not leave a lookup running.
import os from 'node:os';
import { runCommand, type CommandResult, type CommandRunner } from '../util/exec.ts';

/** What a result says of a command that did not answer in time. */
export const DEADLINE_TEXT = 'did not answer within';

// After a lookup is stopped, how long it may take to end: runCommand sends SIGKILL after 2 s, but a helper in another
// process group that holds its pipes keeps them open.
const END_GRACE_MS = 3_000;

const active = new Set<AbortController>();
let interrupted: NodeJS.Signals | undefined;
let listening = false;
let abandoned = false;

function exitCodeOf(signal: NodeJS.Signals): number {
  return 128 + (os.constants.signals[signal] ?? 1);
}

// runCommand starts each lookup in a process group of its own, which a terminal's Ctrl-C does not reach: stop them
// here, then exit as the signal would have, at the latest END_GRACE_MS later.
function listenForInterrupts(): void {
  if (listening) return;
  listening = true;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (interrupted !== undefined) return;
      interrupted = signal;
      if (active.size === 0) process.exit(exitCodeOf(signal));
      for (const controller of active) controller.abort(signal === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
      setTimeout(() => process.exit(exitCodeOf(signal)), END_GRACE_MS);
    });
  }
}

/** A lookup was given up while its output pipes stayed open: they would keep Node from exiting. */
export function abandonedLookups(): boolean {
  return abandoned;
}

function failed(stderr: string): CommandResult {
  return { code: -1, stdout: '', stderr };
}

/**
 * Runs commands that give up after `ms`, as a failed result (code -1) instead of an error. `shared`: one deadline for
 * every command of this runner, counted from its first command (a project's cluster lookups take several kubectl
 * calls). `stopAfterMiss`: once one command missed its deadline, later ones are not started (the engine is stuck).
 * `deadline`: makes the signal that ends a command after `ms` (tests end it when they choose, not by the clock).
 */
export function runnerWithDeadline(
  ms: number,
  options: { shared?: boolean; stopAfterMiss?: boolean; deadline?: (ms: number) => AbortSignal } = {},
  run: CommandRunner = runCommand,
): CommandRunner {
  const makeDeadline = options.deadline ?? ((after: number) => AbortSignal.timeout(after));
  let sharedDeadline: AbortSignal | undefined;
  let missed = false;
  return async (command, args, input) => {
    if (interrupted !== undefined) return failed(`${command} was not started: interrupted`);
    if (missed) return failed(`${command} was not asked: an earlier lookup ${DEADLINE_TEXT} ${ms / 1000} s`);
    listenForInterrupts();
    const deadline = options.shared ? (sharedDeadline ??= makeDeadline(ms)) : makeDeadline(ms);
    const controller = new AbortController();
    active.add(controller);
    const signal = AbortSignal.any([deadline, controller.signal]);
    let giveUp: NodeJS.Timeout | undefined;
    const stopped = new Promise<'stopped'>((resolve) => {
      signal.addEventListener('abort', () => (giveUp = setTimeout(() => resolve('stopped'), END_GRACE_MS)), { once: true });
    });
    try {
      const result = await Promise.race([run(command, args, input, signal), stopped]);
      if (result !== 'stopped') return result;
      abandoned = true;
      throw signal.reason;
    } catch (error) {
      if (!signal.aborted) throw error;
      if (!deadline.aborted) return failed(`${command} was interrupted`);
      if (options.stopAfterMiss) missed = true;
      return failed(`${command} ${DEADLINE_TEXT} ${ms / 1000} s`);
    } finally {
      clearTimeout(giveUp);
      active.delete(controller);
      if (interrupted !== undefined && active.size === 0) process.exit(exitCodeOf(interrupted));
    }
  };
}
