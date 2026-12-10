import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { projectStatePath, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from '../state/index.ts';

export function logsDir(projectDir: string): string {
  return projectStatePath(projectDir, 'logs');
}

export function serviceLogPath(projectDir: string, serviceName: string): string {
  return path.join(logsDir(projectDir), `${serviceName}.log`);
}

/**
 * Renames a new inode over the old log, so followers detect even a quick restart and the path
 * never goes missing. The caller owns the returned descriptor.
 */
export function openServiceLog(filePath: string): number {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: PRIVATE_DIR_MODE });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  // Owner-only: services print secrets (connection strings, tokens) to their logs.
  const fd = openSync(tempPath, 'wx', PRIVATE_FILE_MODE);
  try {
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

/**
 * Emits whole lines with a `[service]` prefix; `flush` emits a trailing partial line. A lone `\r` (a progress bar
 * redrawing its line) also ends a line.
 */
export function createLinePrinter(serviceName: string, output: NodeJS.WritableStream): LinePrinter {
  let buffer = '';
  const prefix = `[${serviceName}]`;
  // A character split across two chunks (two polls of a log file) is decoded once both halves are in.
  let decoder = new StringDecoder('utf8');
  // A `\r` at the end of the buffer waits for the next chunk: it may be the first half of `\r\n`.
  const lineEnd = /\r\n|\r(?!$)|\n/g;

  return {
    write(chunk: Buffer | string): boolean {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let ready = true;
      let start = 0;
      lineEnd.lastIndex = 0;
      for (let match = lineEnd.exec(buffer); match !== null; match = lineEnd.exec(buffer)) {
        const line = buffer.slice(start, match.index);
        start = lineEnd.lastIndex;
        if (line.length > 0 || match[0] !== '\r') ready = output.write(`${prefix} ${line}\n`);
      }
      buffer = buffer.slice(start);
      if (buffer.length > MAX_PARTIAL_LINE) {
        ready = output.write(`${prefix} ${buffer.replace(/\r$/, '')}\n`);
        buffer = '';
      }
      return ready;
    },
    flush(): void {
      buffer += decoder.end();
      decoder = new StringDecoder('utf8');
      buffer = buffer.replace(/\r$/, '');
      if (buffer.length > 0) {
        output.write(`${prefix} ${buffer}\n`);
        buffer = '';
      }
    },
  };
}

// Streams paused until their output drains. One listener per output, however many services share it.
const waitingOnDrain = new WeakMap<NodeJS.WriteStream, Set<NodeJS.ReadableStream>>();

function resumeOnDrain(output: NodeJS.WriteStream, stream: NodeJS.ReadableStream): void {
  let waiting = waitingOnDrain.get(output);
  if (!waiting) {
    const paused = new Set<NodeJS.ReadableStream>();
    const resumeAll = (): void => {
      for (const entry of paused) entry.resume();
      paused.clear();
    };
    output.on('drain', resumeAll);
    // Node emits no 'drain' after a write error (a reader that closed the pipe); later output is dropped.
    output.on('close', resumeAll);
    waitingOnDrain.set(output, paused);
    waiting = paused;
  }
  stream.pause();
  waiting.add(stream);
}

/** Waits for a slow reader, as an inherited pipe would, so a stalled one holds back the service, not Portler's memory. */
export function prefixStream(serviceName: string, stream: NodeJS.ReadableStream, output: NodeJS.WriteStream): void {
  const printer = createLinePrinter(serviceName, output);

  stream.on('data', (chunk: Buffer | string) => {
    if (output.destroyed) return;
    if (!printer.write(chunk)) resumeOnDrain(output, stream);
  });
  stream.on('end', () => {
    if (!output.destroyed) printer.flush();
  });
}
