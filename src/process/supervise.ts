import type { ChildProcess } from 'node:child_process';
import { processGroupAlive, processGroupAliveAfterKill } from './pids.ts';
import { signalOwnedProcessGroup } from './shell.ts';

function childExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (typeof code === 'number') return code;
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGTERM') return 143;
  if (signal === 'SIGHUP') return 129;
  return 1;
}

export interface ForegroundTeardownOptions {
  /** Default true: keep this run's services up while another run's service depends on them. */
  keepAdopted?: boolean;
  /** The rollback of a failed startup: a group whose leader this process started is its own (StopOptions.startedHere). */
  startedHere?: boolean;
}

/** Returns this run's services it left running because another run depends on them. */
export type ForegroundTeardown = (options?: ForegroundTeardownOptions) => Promise<string[] | void>;

export interface ForegroundWaitOptions {
  /** True while the other runs' services ours were kept for are alive; polled every `recheckMs` (default 2000). */
  dependentsAlive?: () => Promise<boolean>;
  recheckMs?: number;
}

/**
 * On SIGINT/SIGTERM/SIGHUP or the first child exit, runs `teardown` and resolves with the exit code (non-zero
 * if it throws). Children kept for another run stay attached; each exit or a `dependentsAlive` false
 * re-runs the teardown (only it frees ports). Handlers are off during one, so a second Ctrl-C quits.
 */
export function waitForForegroundServices(
  children: Map<string, ChildProcess>,
  teardown: ForegroundTeardown,
  options: ForegroundWaitOptions = {},
): Promise<number> {
  let phase: 'running' | 'stopping' | 'attached' | 'done' = 'running';

  return new Promise<number>((resolve) => {
    let attachedNames: string[] = [];
    let announced = '';
    let triggerCode = 0;
    const exited = new Set<string>();

    const onSigint = (): void => onSignal('SIGINT', 130);
    const onSigterm = (): void => onSignal('SIGTERM', 143);
    // A closed terminal: services run in their own groups and would outlive it.
    const onSighup = (): void => onSignal('SIGHUP', 129);
    const listen = (): void => {
      process.once('SIGINT', onSigint);
      process.once('SIGTERM', onSigterm);
    };
    // Unlike a second Ctrl-C, a closed terminal is no request to cut a teardown short: SIGHUP stays handled until done.
    process.on('SIGHUP', onSighup);
    let recheck: NodeJS.Timeout | undefined;
    const unlisten = (): void => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      if (recheck) clearInterval(recheck);
      recheck = undefined;
    };
    // Only while attached, and never two questions at once.
    const startRecheck = (): void => {
      const { dependentsAlive } = options;
      if (!dependentsAlive || recheck) return;
      let asking = false;
      recheck = setInterval(() => {
        if (asking || phase !== 'attached') return;
        asking = true;
        dependentsAlive().then(
          (alive) => {
            asking = false;
            if (!alive && phase === 'attached') void settle();
          },
          () => {
            asking = false;
          },
        );
      }, options.recheckMs ?? 2000);
      recheck.unref();
    };

    // Signal listeners do not keep Node running: without a child to wait on (a Kubernetes service
    // without a port has no port-forward) the process would exit before the first Ctrl-C.
    const keepAlive = setInterval(() => {}, 1 << 30);
    const finish = (exitCode: number): void => {
      if (phase === 'done') return;
      phase = 'done';
      unlisten();
      clearInterval(keepAlive);
      process.off('SIGHUP', onSighup);
      resolve(exitCode);
    };

    const runTeardown = async (options: ForegroundTeardownOptions): Promise<string[] | undefined> => {
      try {
        return (await teardown(options)) ?? [];
      } catch (error) {
        process.stderr.write(`[portler] teardown failed: ${(error as Error).message}\n`);
        return undefined;
      }
    };

    const isRunning = (child: ChildProcess | undefined): boolean =>
      child !== undefined && child.exitCode === null && child.signalCode === null;

    // A kept service that exits mid-pass was seen alive, so its entry stays: run again.
    // Each repeat needs a new exit.
    const keepingPasses = async (): Promise<string[] | undefined> => {
      for (;;) {
        const before = new Set(exited);
        const kept = await runTeardown({ keepAdopted: true });
        if (kept === undefined) return undefined;
        if (!kept.some((serviceName) => exited.has(serviceName) && !before.has(serviceName))) return kept;
      }
    };

    const attachOrFinish = (kept: string[] | undefined): void => {
      if (kept === undefined) {
        finish(triggerCode === 0 ? 1 : triggerCode);
        return;
      }
      attachedNames = kept.filter((serviceName) => isRunning(children.get(serviceName)));
      if (attachedNames.length === 0) {
        finish(triggerCode);
        return;
      }

      phase = 'attached';
      // Before the prompt: a Ctrl-C right after it must find the handler.
      listen();
      const names = attachedNames.join(', ');
      if (names !== announced) {
        announced = names;
        const one = attachedNames.length === 1;
        process.stderr.write(
          `[portler] still attached to ${names}: another run depends on ${one ? 'it' : 'them'}, ` +
            `so ${one ? 'its' : 'their'} output continues here until ${one ? 'it stops' : 'they stop'} ` +
            `(portler down ${attachedNames.join(' ')}). Press Ctrl+C to stop ${one ? 'it' : 'them'} now.\n`,
        );
      }
      startRecheck();
    };

    const cleanup = async (exitCode: number): Promise<void> => {
      if (phase !== 'running') return;
      phase = 'stopping';
      triggerCode = exitCode;
      unlisten();
      attachOrFinish(await keepingPasses());
    };

    // A kept service exited, or what it was kept for is gone: tear down again.
    const settle = async (): Promise<void> => {
      phase = 'stopping';
      unlisten();
      attachOrFinish(await keepingPasses());
    };

    const onSignal = (signal: NodeJS.Signals, exitCode: number): void => {
      if (phase === 'running') {
        process.stderr.write(`[portler] received ${signal}, stopping services...\n`);
        void cleanup(exitCode);
        return;
      }
      if (phase !== 'attached') return;
      phase = 'stopping';
      unlisten();
      process.stderr.write(`[portler] received ${signal}, stopping ${attachedNames.join(', ')}...\n`);
      void runTeardown({ keepAdopted: false }).then(() => finish(exitCode));
    };

    listen();

    for (const [serviceName, child] of children) {
      if (!isRunning(child)) {
        exited.add(serviceName);
        const exitCode = childExitCode(child.exitCode, child.signalCode);
        process.stderr.write(`[portler] service "${serviceName}" exited with code ${exitCode}; stopping services...\n`);
        void cleanup(exitCode);
        continue;
      }

      child.once('exit', (code, signal) => {
        exited.add(serviceName);
        if (phase === 'attached' && attachedNames.includes(serviceName)) {
          void settle();
          return;
        }
        if (phase !== 'running') return;
        const exitCode = childExitCode(code, signal);
        process.stderr.write(`[portler] service "${serviceName}" exited with code ${exitCode}; stopping services...\n`);
        void cleanup(exitCode);
      });
    }
  });
}

const OWN_CHILD_GRACE_MS = 10_000;
const OWN_CHILD_KILL_MS = 2_000;
const OWN_CHILD_OUTPUT_MS = 2_000;

/**
 * Stops the process groups of children this process spawned and still holds, without pids.json: SIGTERM, then SIGKILL
 * after `graceMs`. A child not yet reaped keeps its pid, and so its group id, from being reused, so the first signal goes only
 * to a child that has not exited; a group signalled then is followed while it lives on, as `down` follows a group it
 * proved its own. A child that had already exited is never signalled. The output of every child
 * given, exited or not, is read to the end when it can be, then closed, so a leftover holding it cannot keep this
 * process alive. Returns no kept services.
 */
export async function stopOwnChildren(children: Map<string, ChildProcess>, graceMs = OWN_CHILD_GRACE_MS): Promise<string[]> {
  const all = [...children.values()];
  const exited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;
  const outputClosed = (child: ChildProcess): boolean => child.stdio.every((stream) => !stream || stream.closed || stream.destroyed);
  // Resolves once `done` holds for each of `targets`, checked on `event`, or after `ms`.
  const settle = (targets: ChildProcess[], event: 'exit' | 'close', done: (child: ChildProcess) => boolean, ms: number): Promise<void> =>
    new Promise((resolve) => {
      const waiting = targets.filter((child) => !done(child));
      let left = waiting.length;
      if (left === 0) return resolve();
      const timer = setTimeout(resolve, ms);
      for (const child of waiting) {
        child.once(event, () => {
          if (--left > 0) return;
          clearTimeout(timer);
          resolve();
        });
      }
    });
  const running = [...children].filter(([, child]) => child.pid !== undefined && !exited(child));
  // As `provenOurs` in stop.ts: a group signalled while its leader was unreaped stays this run's while it lives on, so
  // what outlives the leader is followed to the end.
  const groupLeft = (child: ChildProcess, afterKill: boolean): boolean =>
    !exited(child) || (afterKill ? processGroupAliveAfterKill(child.pid!) : processGroupAlive(child.pid!));
  const waitGroups = async (targets: ChildProcess[], ms: number, afterKill: boolean): Promise<void> => {
    const deadline = Date.now() + ms;
    await settle(targets, 'exit', exited, ms);
    while (targets.some((child) => groupLeft(child, afterKill)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  const targets = running.map(([, child]) => child);
  if (targets.length > 0) {
    process.stderr.write(`[portler] pids.json no longer records this run; stopping ${running.map(([name]) => name).join(', ')} directly\n`);
    for (const child of targets) signalOwnedProcessGroup(child.pid!, 'SIGTERM');
    await waitGroups(targets, graceMs, false);
    for (const child of targets) if (groupLeft(child, false)) signalOwnedProcessGroup(child.pid!, 'SIGKILL');
    await waitGroups(targets, OWN_CHILD_KILL_MS, true);
  }
  await settle(all, 'close', outputClosed, OWN_CHILD_OUTPUT_MS);
  for (const child of all) for (const stream of child.stdio) stream?.destroy();
  const left = running.filter(([, child]) => groupLeft(child, true)).map(([name]) => name);
  if (left.length > 0) throw new Error(`still running after SIGKILL: ${left.join(', ')}`);
  return [];
}
