import { spawn } from 'node:child_process';
import { closeSync, writeSync } from 'node:fs';
import path from 'node:path';
import { openServiceLog, prefixStream } from '../process/index.ts';
import { stopChildOnAbort } from '../util/exec.ts';

export { runCommand } from '../util/exec.ts';
export type { CommandResult, CommandRunner } from '../util/exec.ts';

// Build args and env values can hold secrets: an error names the key, never the value.
const VALUE_FLAGS = new Set(['--build-arg', '-e', '--env']);

export function commandLine(command: string, args: string[]): string {
  return [command, ...args.map((arg, index) => (VALUE_FLAGS.has(args[index - 1] ?? '') ? arg.replace(/=.*$/s, '=***') : arg))].join(' ');
}

/**
 * Stream output with a `[prefix]` per line; rejects on a non-zero exit. An aborted `signal` stops the process group and
 * rejects once it has exited, so a cancelled apply is over before a rollback deletes what it applied.
 */
export function runStreaming(
  command: string,
  args: string[],
  prefix: string,
  cwd?: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
  /** Says from the end of the output why the command failed; undefined keeps the plain "command failed". */
  explain?: (output: string) => string | undefined,
  /** Changes each printed line; `explain` still gets the output as the command wrote it. */
  rewrite?: (line: string) => string,
  /** A file that gets the whole output as the command wrote it (owner-only, a new file each run); a failure names it. */
  rawLog?: string,
): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, detached: signal !== undefined, stdio: ['ignore', 'pipe', 'pipe'] });
    const cleanup = stopChildOnAbort(child, signal);

    if (child.stdout) prefixStream(prefix, child.stdout, process.stdout, signal, rewrite);
    if (child.stderr) prefixStream(prefix, child.stderr, process.stderr, signal, rewrite);
    // Best effort: a log that cannot be written does not fail the command, and the error then does not name it.
    let raw: number | undefined;
    if (rawLog !== undefined) {
      try {
        raw = openServiceLog(rawLog);
      } catch {
        raw = undefined;
      }
    }
    let rawComplete = raw !== undefined;
    const keepRaw = (chunk: Buffer): void => {
      if (raw === undefined || !rawComplete) return;
      try {
        // Written as it comes, so nothing waits in memory for a slow disk.
        for (let at = 0; at < chunk.length; ) at += writeSync(raw, chunk, at);
      } catch {
        rawComplete = false;
      }
    };
    child.stdout?.on('data', keepRaw);
    child.stderr?.on('data', keepRaw);
    const rawDone = (): void => {
      if (raw === undefined) return;
      try {
        closeSync(raw);
      } catch {
        rawComplete = false;
      }
      raw = undefined;
    };
    const rawNote = (): string => (rawComplete && rawLog !== undefined ? `. The whole output, as the build printed it: ${path.relative(cwd ?? process.cwd(), rawLog)}` : '');
    let output = '';
    if (explain) {
      const keep = (chunk: Buffer | string): void => {
        output = (output + chunk.toString()).slice(-65536);
      };
      child.stdout?.on('data', keep);
      child.stderr?.on('data', keep);
    }

    child.on('error', (error) => {
      rawDone();
      void cleanup().then(() => reject(new Error(`failed to run ${command}: ${error.message}`)), reject);
    });
    child.on('close', (code) => {
      rawDone();
      void cleanup().then(() => {
        if (signal?.aborted) reject(signal.reason);
        else if (code === 0) resolve();
        else reject(new Error(`${explain?.(output) ?? `command failed (exit ${code ?? 'signal'}): ${commandLine(command, args)}`}${rawNote()}`));
      }, reject);
    });
  });
}

/** Trimmed stdout; rejects on a non-zero exit. `signal` as for runStreaming. */
export function captureOutput(command: string, args: string[], signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: signal !== undefined, stdio: ['ignore', 'pipe', 'pipe'] });
    const cleanup = stopChildOnAbort(child, signal);
    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    child.on('error', (error) => {
      void cleanup().then(() => reject(new Error(`failed to run ${command}: ${error.message}`)), reject);
    });
    child.on('close', (code) => {
      void cleanup().then(() => {
        if (signal?.aborted) reject(signal.reason);
        else if (code === 0) resolve(stdout.trim());
        else reject(new Error(`command failed (exit ${code ?? 'signal'}): ${commandLine(command, args)}\n${stderr.trim()}`));
      }, reject);
    });
  });
}
