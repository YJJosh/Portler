import { olderLogPath } from '../process/logs.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { DEFAULT_HEALTHCHECK_INTERVAL_MS, DEFAULT_HEALTHCHECK_TIMEOUT_MS } from '../constants.ts';
import { resolveServiceCwd } from '../config/index.ts';
import { localUrl, resolveEnvValue, shellCommandOf, type ResolveOptions } from '../env/index.ts';
import { usesTcp } from '../ports/transport.ts';
import { shellQuote } from '../process/docker.ts';
import { containerEngineCommand } from '../process/engine.ts';
import type { Assignments, EnvMap, HealthcheckConfig, PortlerConfig, ServiceAssignment, ServiceConfig } from '../types/index.ts';

/** Docker's port proxy accepts, then closes, connections while nothing listens in the container, so a connection
 * counts once it stays open this long or the peer sends data (the proxy never does). */
export const DOCKER_TCP_HOLD_MS = 200;

export function isTcpReady(host: string, port: number, timeoutMs = 1_000, holdMs = 0, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let holdTimer: NodeJS.Timeout | undefined;
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const socket = net.createConnection({ host, port });
    const finish = (ready: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(holdTimer);
      signal?.removeEventListener('abort', abort);
      socket.destroy();
      resolve(ready);
    };
    const abort = (): void => finish(false);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    socket.setTimeout(Math.max(1, timeoutMs));
    socket.on('connect', () => {
      if (holdMs <= 0) return finish(true);
      socket.setTimeout(0);
      // Data proves a real listener even if it then hangs up. The listener also
      // drains the socket, so a silent close is noticed rather than buffered.
      socket.once('data', () => finish(true));
      // A silent peer must stay open for the whole hold, inside this attempt's
      // deadline; with less time left it only gets the rest to send data.
      const remaining = deadline - Date.now();
      const fullHoldFits = remaining > holdMs;
      // Re-check the deadline on fire: a blocked event loop can delay the timer.
      holdTimer = setTimeout(() => finish(fullHoldFits && Date.now() <= deadline), Math.min(holdMs, Math.max(1, remaining)));
    });
    socket.on('end', () => finish(false));
    socket.on('close', () => finish(false));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

function isHttpReady(url: string, timeoutMs: number, accept?: number[], signal?: AbortSignal): Promise<boolean> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return Promise.resolve(false);
  }
  // node:http, not fetch: fetch refuses ports that browsers block (6000, 10080 and others), which a service may use.
  const get = target.protocol === 'https:' ? https.get : target.protocol === 'http:' ? http.get : undefined;
  if (!get) return Promise.resolve(false);
  return new Promise((resolve) => {
    // A 3xx is an answer: never followed to another host. The timeout keeps a server that never responds from
    // outlasting the healthcheck.
    // agent: false: one connection per probe, closed after it, not a kept-alive one. The headers fetch sent: a dev
    // server's history fallback, for one, answers `/` only to a request that accepts something.
    const request = get(target, { agent: false, headers: { accept: '*/*', 'user-agent': 'portler' }, signal: AbortSignal.any([AbortSignal.timeout(Math.max(1, timeoutMs)), ...(signal ? [signal] : [])]) }, (response) => {
      const status = response.statusCode ?? 0;
      request.destroy();
      resolve(accept ? accept.includes(status) : status >= 200 && status < 400);
    });
    // A 101 hands the socket over and a close before any answer calls neither callback above.
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve(accept?.includes(response.statusCode ?? 0) ?? false);
    });
    request.on('error', () => resolve(false));
    request.on('close', () => resolve(false));
  });
}

function isCommandReady(command: string, cwd: string, env: EnvMap, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      stdio: 'ignore',
      // Its own process group, so a timeout kills the probe's children too.
      detached: true,
    });

    const finish = (ready: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(ready);
    };

    const abort = (): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // It exited between the timeout and the signal.
        }
      } else {
        child.kill('SIGKILL');
      }
      finish(false);
    };
    const timer = setTimeout(abort, Math.max(1, timeoutMs));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();

    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
  });
}

export function defaultHealthcheck(service: ServiceConfig, assignment: ServiceAssignment | undefined): HealthcheckConfig {
  // A UDP-only port cannot be probed without speaking the app's protocol.
  const type = !assignment || service.port === undefined || !usesTcp(service) ? 'none' : 'tcp';
  return { type, timeoutMs: DEFAULT_HEALTHCHECK_TIMEOUT_MS, intervalMs: DEFAULT_HEALTHCHECK_INTERVAL_MS };
}

async function checkReady(
  config: PortlerConfig,
  service: ServiceConfig,
  env: EnvMap,
  assignments: Assignments,
  assignment: ServiceAssignment | undefined,
  healthcheck: HealthcheckConfig,
  attemptTimeoutMs: number,
  tcpHoldMs: number,
  signal?: AbortSignal,
  resolve: ResolveOptions = {},
): Promise<boolean> {
  switch (healthcheck.type) {
    case 'none':
      return true;
    case 'tcp':
      if (!assignment) return true;
      return isTcpReady(assignment.host, assignment.port, attemptTimeoutMs, tcpHoldMs, signal);
    case 'http': {
      const url = healthcheck.url ? resolveEnvValue(healthcheck.url, assignments, resolve) : assignment && localUrl(assignment);
      if (!url) return true;
      return isHttpReady(url, attemptTimeoutMs, healthcheck.accept, signal);
    }
    case 'command': {
      if (!healthcheck.command) throw new Error(`service "${service.name}" healthcheck command is missing`);
      // The presets check a database with `docker exec ${self.container} ...`; that runs on the configured engine.
      const resolved = resolveEnvValue(healthcheck.command, assignments, resolve).replace(/^(\s*)docker(?=\s+exec\s)/, (_, lead: string) => lead + shellQuote(containerEngineCommand()));
      const { command, env: carried } = shellCommandOf(resolved, healthcheck.command);
      return isCommandReady(command, resolveServiceCwd(config, service), { ...env, ...carried }, attemptTimeoutMs, signal);
    }
  }
}

function describeHealthcheck(
  healthcheck: HealthcheckConfig,
  assignment: ServiceAssignment | undefined,
  assignments: Assignments,
  resolve: ResolveOptions = {},
): string {
  switch (healthcheck.type) {
    case 'tcp':
      return assignment ? `tcp check on ${assignment.host}:${assignment.port}` : 'tcp check';
    case 'http': {
      // A URL that reads a secret (`?token=${self.token}`) is shown as written, not resolved.
      let secret = false;
      const resolved = healthcheck.url
        ? resolveEnvValue(healthcheck.url, assignments, { ...resolve, onSecret: () => { secret = true; } })
        : assignment && localUrl(assignment);
      const url = secret ? healthcheck.url : resolved;
      return url ? `http check on ${url}` : 'http check';
    }
    case 'command':
      return healthcheck.command ? `command check "${healthcheck.command}"` : 'command check';
    default:
      return 'readiness check';
  }
}

/** `logFile` undefined means the output went to this terminal. */
export function logLocationHint(serviceName: string, logFile: string | undefined): string {
  return logFile === undefined
    ? `Check the "[${serviceName}]" log lines above for the cause`
    : `Check ${logFile} (or "portler logs ${serviceName}") for the cause`;
}

const PORTLER_ERROR_PREFIX = '[portler] error: ';
const MAX_LOG_REASONS = 3;
const MAX_LOG_REASON_LENGTH = 500;
const LOG_READ_CHUNK = 64 * 1024;
const LOG_TAIL_BYTES = 1024 * 1024;

/** The last few `[portler] error:` lines of a detached service's log (truncated on every start). Reads only the last MiB
 * present when the scan starts, so a long build or a still-appending process cannot make it slow or endless. */
export function portlerErrorsInLog(logFile: string): string[] {
  let fd: number;
  try {
    fd = openSync(logFile, 'r');
  } catch {
    return [];
  }
  const reasons: string[] = [];
  const keep = PORTLER_ERROR_PREFIX.length + MAX_LOG_REASON_LENGTH;
  let line = '';
  let cut = false;
  const append = (piece: string) => {
    if (line.length + piece.length <= keep) {
      line += piece;
    } else {
      line += piece.slice(0, keep - line.length);
      cut = true;
    }
  };
  const endLine = () => {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (text.startsWith(PORTLER_ERROR_PREFIX)) {
      const reason = text.slice(PORTLER_ERROR_PREFIX.length).trim();
      if (reason !== '') reasons.push(cut ? `${reason}…` : reason);
      if (reasons.length > MAX_LOG_REASONS) reasons.shift();
    }
    line = '';
    cut = false;
  };
  try {
    const end = fstatSync(fd).size;
    // Start one byte early and drop through the first newline, so a partial first line is skipped.
    let position = end > LOG_TAIL_BYTES ? end - LOG_TAIL_BYTES - 1 : 0;
    let skipping = position > 0;
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.alloc(LOG_READ_CHUNK);
    while (position < end) {
      const read = readSync(fd, buffer, 0, Math.min(buffer.length, end - position), position);
      if (read === 0) break;
      position += read;
      const text = decoder.write(buffer.subarray(0, read));
      let from = 0;
      if (skipping) {
        const newline = text.indexOf('\n');
        if (newline === -1) continue;
        skipping = false;
        from = newline + 1;
      }
      for (let newline = text.indexOf('\n', from); newline !== -1; newline = text.indexOf('\n', from)) {
        append(text.slice(from, newline));
        endLine();
        from = newline + 1;
      }
      append(text.slice(from));
    }
    if (!skipping) {
      append(decoder.end());
      endLine();
    }
    return reasons;
  } catch {
    return reasons;
  } finally {
    closeSync(fd);
  }
}

const TAIL_LINES = 5;
const TAIL_READ_BYTES = 8 * 1024;
const TAIL_LINE_LENGTH = 300;

/** The last `count` non-empty lines of a detached service's log, each cut to TAIL_LINE_LENGTH. Empty when unreadable. */
export function lastLogLines(logFile: string, count = TAIL_LINES): string[] {
  const lines = lastLinesOf(logFile, count);
  // A log that was full a moment ago starts empty; its lines are in the older file.
  return lines.length < count ? [...lastLinesOf(olderLogPath(logFile), count - lines.length), ...lines] : lines;
}

function lastLinesOf(logFile: string, count: number): string[] {
  let fd: number;
  try {
    fd = openSync(logFile, 'r');
  } catch {
    return [];
  }
  try {
    const end = fstatSync(fd).size;
    const start = Math.max(0, end - TAIL_READ_BYTES);
    const buffer = Buffer.alloc(end - start);
    const read = readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.subarray(0, read).toString('utf8').split(/\r?\n/);
    // A cut first line is only a piece of a line.
    if (start > 0) lines.shift();
    return lines
      .map((line) => line.trimEnd())
      .filter((line) => line.trim() !== '')
      .slice(-count)
      .map((line) => (line.length > TAIL_LINE_LENGTH ? `${line.slice(0, TAIL_LINE_LENGTH)}…` : line));
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
}

/** How a child ended, for an error: "exit code 3" or "signal SIGKILL"; undefined while it runs or when unknown. */
export function exitStatus(child: { exitCode: number | null; signalCode: NodeJS.Signals | null }): string | undefined {
  if (child.exitCode !== null) return `exit code ${child.exitCode}`;
  if (child.signalCode !== null) return `signal ${child.signalCode}`;
  return undefined;
}

/** `what` follows the service name ("exited (exit code 3) before …"). Names the `[portler] error:` lines of a detached
 * log, or else its last lines, and where the full output is. */
export function serviceExitedError(serviceName: string, what: string, logFile: string | undefined, hint = ''): Error {
  // "The same command": a bare `up <name>` would drop the stack's mode and flags.
  const full = `The full output is in ${logFile} (or "portler logs ${serviceName}"); fix that, then run the same command again.`;
  const reasons = logFile === undefined ? [] : portlerErrorsInLog(logFile);
  if (reasons.length > 0) return new Error(`service "${serviceName}" ${what}: ${reasons.join(' ')} ${full}`);
  const tail = logFile === undefined ? [] : lastLogLines(logFile);
  if (tail.length > 0) return new Error(`service "${serviceName}" ${what}${hint}. The last lines of its log:\n${tail.map((line) => `  ${line}`).join('\n')}\n${full}`);
  return new Error(`service "${serviceName}" ${what}. ${logLocationHint(serviceName, logFile)}${hint}, then run the same command again.`);
}

function exitedError(service: ServiceConfig, logFile: string | undefined): Error {
  // A generated image is built before the service starts, so its build cannot be what exited here.
  const buildHint = service.docker?.build && !service.docker.build.generated ? ' (this includes "docker build" failures)' : '';
  return serviceExitedError(service.name, 'exited before it became ready', logFile, buildHint);
}

/** Polls the healthcheck. Throws on its timeout, when the child exits first, or on abort. */
export async function waitForServiceReady(
  config: PortlerConfig,
  service: ServiceConfig,
  env: EnvMap,
  assignments: Assignments,
  assignment: ServiceAssignment | undefined,
  childHasExited: () => boolean,
  /** How long a TCP connection must stay open to count; see DOCKER_TCP_HOLD_MS. */
  tcpHoldMs = 0,
  /** The detached log file of the service, named in errors; undefined when its output is on this terminal. */
  logFile?: string,
  signal?: AbortSignal,
  /** How references in the healthcheck resolve; they are read on this machine, with the service as `self`. */
  resolveOptions: ResolveOptions = {},
  /** When the timeout starts (ms since the epoch): the service's spawn, so an image pull before it counts too. */
  startedAt = Date.now(),
): Promise<void> {
  signal?.throwIfAborted();
  const resolve: ResolveOptions = { config, viewer: 'host', self: service.name, ...resolveOptions };
  const healthcheck = service.healthcheck ?? defaultHealthcheck(service, assignment);
  if (healthcheck.type === 'none') return;

  // A url that resolved to no http(s) URL with a host (`${api.host}:${api.port}`) never passes: say so now.
  if (healthcheck.type === 'http' && healthcheck.url) {
    let secret = false;
    const url = resolveEnvValue(healthcheck.url, assignments, { ...resolve, onSecret: () => { secret = true; } });
    if (!/^https?:\/\/[^/]/i.test(url) || !URL.canParse(url)) {
      // One that reads a secret is shown as written, not resolved.
      throw new Error(
        `service "${service.name}": healthcheck.url "${healthcheck.url}" resolved to ${secret ? 'a value' : `"${url}"`}, which is not a full http:// or https:// URL, ` +
          `so no check can reach it. Give one such as "http://localhost:${service.port === undefined ? '8080' : '$' + '{self.port}'}/health".`,
      );
    }
  }
  process.stdout.write(`[portler] waiting for ${service.name} to be ready (${healthcheck.type})...\n`);

  // At least one check: a container that took the whole timeout to start may be ready at once.
  for (let first = true; first || Date.now() - startedAt <= healthcheck.timeoutMs; first = false) {
    signal?.throwIfAborted();
    if (childHasExited()) throw exitedError(service, logFile);

    const remainingMs = Math.max(first ? Math.min(healthcheck.timeoutMs, 1_000) : 1, healthcheck.timeoutMs - (Date.now() - startedAt));
    const ready = await checkReady(config, service, env, assignments, assignment, healthcheck, remainingMs, tcpHoldMs, signal, resolve);
    // A probe can pass after the process died (Docker's proxy keeps accepting), so the exit wins.
    signal?.throwIfAborted();
    if (childHasExited()) throw exitedError(service, logFile);
    if (ready) {
      process.stdout.write(`[portler] ${service.name} is ready\n`);
      return;
    }

    const remainingAfterCheck = healthcheck.timeoutMs - (Date.now() - startedAt);
    if (remainingAfterCheck > 0) await delay(Math.min(healthcheck.intervalMs, remainingAfterCheck), undefined, { signal });
  }

  throw new Error(
    `service "${service.name}" was not ready after ${Math.round(healthcheck.timeoutMs / 1000)}s ` +
      `(${describeHealthcheck(healthcheck, assignment, assignments, resolve)}). ` +
      `If the service just needs more time, raise services.${service.name}.healthcheck.timeout_ms; otherwise fix the check or the service.`,
  );
}
