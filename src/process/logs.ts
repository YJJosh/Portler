import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, fstatSync, mkdirSync, openSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { projectStatePath, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from '../state/index.ts';

export function logsDir(projectDir: string): string {
  return projectStatePath(projectDir, 'logs');
}

export function serviceLogPath(projectDir: string, serviceName: string): string {
  return path.join(logsDir(projectDir), `${serviceName}.log`);
}

const MAX_LOG_BYTES = 10 * 1024 * 1024;
const LIMIT_CHECK_SECONDS = 5;

/** The full log that `limitServiceLog` moved aside: the lines before those in the log itself. */
export function olderLogPath(filePath: string): string {
  return `${filePath}.1`;
}

// $1 the process group that writes the log, $2 the log, $3 its inode, $4 its limit in 512-byte blocks, $5 seconds
// between two looks. It works through a hard link of its own: a new run can take the name $2 at any moment, and its log
// must stay as it is. `mv` puts the finished copy in place, so nobody reads half of one; without the `rm` it would move
// into the folder a link there names. A copy that fails (a full disk) still empties the log.
const LIMIT_SCRIPT = `ours() { [ "$(find "$1" -inum "$2" 2>/dev/null)" ]; }
own="$2.$3"
while kill -0 "-$1" 2>/dev/null && ours "$2" "$3"; do
  if [ "$(find "$2" -size "+$4" 2>/dev/null)" ]; then
    ln "$2" "$own"
    if ours "$own" "$3"; then
      copy=$(mktemp "$2.XXXXXX") && cp "$own" "$copy" && ours "$2" "$3" && rm -f "$2.1" && mv -f "$copy" "$2.1" || rm -f "$copy"
      : > "$own"
    fi
    rm -f "$own"
  fi
  sleep "$5"
done`;

/**
 * Keeps the log of a detached process group (`logFd`, opened by `openServiceLog`) at about `maxBytes`, and as much again
 * in `olderLogPath`. The group writes to a plain file, so nothing here can block it; the process this starts outlives
 * Portler and ends with the group, or once a new run replaces the file. Lines written during the copy can be lost.
 */
export function limitServiceLog(groupId: number, filePath: string, logFd: number, maxBytes = MAX_LOG_BYTES, checkSeconds = LIMIT_CHECK_SECONDS): void {
  const inode = String(fstatSync(logFd, { bigint: true }).ino);
  const args = [String(groupId), filePath, inode, String(Math.ceil(maxBytes / 512)), String(checkSeconds)];
  const child = spawn('/bin/sh', ['-c', LIMIT_SCRIPT, 'portler-log-limit', ...args], { cwd: '/', detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

/**
 * Renames a new inode over the old log, so followers detect even a quick restart and the path
 * never goes missing. Appends, so the log can be emptied while it is written. The caller owns the returned descriptor.
 */
export function openServiceLog(filePath: string): number {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: PRIVATE_DIR_MODE });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  // Owner-only: services print secrets (connection strings, tokens) to their logs.
  const fd = openSync(tempPath, 'ax', PRIVATE_FILE_MODE);
  try {
    rmSync(olderLogPath(filePath), { force: true });
    renameSync(tempPath, filePath);
    return fd;
  } catch (error) {
    closeSync(fd);
    unlinkSync(tempPath);
    throw error;
  }
}

export interface LinePrinter {
  /** False once `output` asks the writer to wait for 'drain'. */
  write(chunk: Buffer | string): boolean;
  flush(): void;
}

// A longer line (or a progress bar that never ends one) is printed in pieces, so the buffer stays bounded.
const MAX_PARTIAL_LINE = 64 * 1024;
const CR = 0x0d;
const LF = 0x0a;

/**
 * Emits whole lines with a `[service]` prefix; `flush` emits a trailing partial line. A run of `\r` before `\n` is
 * part of that line end; a run without `\n` (a progress bar redrawing its line) also ends a line.
 */
/** `rewrite` changes each whole line before it is printed (not a piece of a line too long to wait for). */
export function createLinePrinter(serviceName: string, output: NodeJS.WritableStream, rewrite: (line: string) => string = (line) => line): LinePrinter {
  const prefix = `[${serviceName}]`;
  // A character split across two chunks (two polls of a log file) is decoded once both halves are in.
  let decoder = new StringDecoder('utf8');
  // Only new text is scanned; the line so far is kept in pieces.
  let partial: string[] = [];
  let partialLength = 0;
  // A `\r` run at the end of a chunk may belong to a `\r\n`; a run counts as one `\r`.
  let pendingCr = false;
  // Part of this line went out as a piece: its line end alone prints no empty line.
  let continued = false;
  const lineBreak = /[\r\n]/g;

  return {
    write(chunk: Buffer | string): boolean {
      const text = (pendingCr ? '\r' : '') + (typeof chunk === 'string' ? chunk : decoder.write(chunk));
      pendingCr = false;
      let ready = true;
      let start = 0;
      let kept = text.length;
      lineBreak.lastIndex = 0;
      for (let match = lineBreak.exec(text); match !== null; match = lineBreak.exec(text)) {
        let next = match.index;
        while (text.charCodeAt(next) === CR) next += 1;
        if (next === text.length) {
          pendingCr = true;
          kept = match.index;
          break;
        }
        const newline = text.charCodeAt(next) === LF;
        if (newline) next += 1;
        const line = partial.join('') + text.slice(start, match.index);
        if (line.length > 0 || (newline && !continued)) ready = output.write(`${prefix} ${continued ? line : rewrite(line)}\n`);
        partial = [];
        partialLength = 0;
        continued = false;
        start = next;
        lineBreak.lastIndex = next;
      }
      const rest = text.slice(start, kept);
      if (rest.length > 0) {
        partial.push(rest);
        partialLength += rest.length;
      }
      if (partialLength > MAX_PARTIAL_LINE) {
        ready = output.write(`${prefix} ${partial.join('')}\n`);
        partial = [];
        partialLength = 0;
        continued = true;
      }
      return ready;
    },
    flush(): void {
      const line = partial.join('') + decoder.end();
      decoder = new StringDecoder('utf8');
      partial = [];
      partialLength = 0;
      pendingCr = false;
      const wasContinued = continued;
      continued = false;
      if (line.length > 0) output.write(`${prefix} ${wasContinued ? line : rewrite(line)}\n`);
    },
  };
}

// Streams paused until their output drains. One set of listeners per output, however many services share it.
const waitingOnDrain = new WeakMap<NodeJS.WriteStream, Set<NodeJS.ReadableStream>>();
// Outputs whose reader is gone. Node emits no 'drain' after a write error, and stdout stays undestroyed after EPIPE.
const closedOutputs = new WeakSet<NodeJS.WriteStream>();

function pausedOn(output: NodeJS.WriteStream): Set<NodeJS.ReadableStream> {
  const known = waitingOnDrain.get(output);
  if (known) return known;
  const paused = new Set<NodeJS.ReadableStream>();
  const resumeAll = (): void => {
    for (const entry of paused) entry.resume();
    paused.clear();
  };
  const close = (): void => {
    closedOutputs.add(output);
    resumeAll();
  };
  output.on('drain', resumeAll);
  output.on('error', close);
  output.on('close', close);
  waitingOnDrain.set(output, paused);
  return paused;
}

/**
 * Waits for a slow reader, as an inherited pipe would, so a stalled one holds back the service, not Portler's memory.
 * Once the reader is gone, the rest of the stream is read and dropped. After `signal` aborts, it never waits: what
 * the stopped command still prints is dropped while the reader is behind, so the caller's wait for 'close' ends.
 */
export function prefixStream(serviceName: string, stream: NodeJS.ReadableStream, output: NodeJS.WriteStream, signal?: AbortSignal, rewrite?: (line: string) => string): void {
  const printer = createLinePrinter(serviceName, output, rewrite);
  const paused = pausedOn(output);
  const open = (): boolean => !output.destroyed && !closedOutputs.has(output);

  stream.on('data', (chunk: Buffer | string) => {
    if (!open() || (signal?.aborted && output.writableNeedDrain)) return;
    if (printer.write(chunk) || !open() || signal?.aborted) return;
    stream.pause();
    paused.add(stream);
  });
  stream.on('end', () => {
    if (open()) printer.flush();
  });
  const stopWaiting = (): void => {
    paused.delete(stream);
    stream.resume();
  };
  signal?.addEventListener('abort', stopWaiting, { once: true });
  // One signal serves every step of an `up k8s` run.
  stream.on('close', () => signal?.removeEventListener('abort', stopWaiting));
}
