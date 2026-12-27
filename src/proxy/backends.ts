import fs from 'node:fs/promises';
import { serviceLiveness } from '../process/liveness.ts';
import { runCommand } from '../util/exec.ts';
import { isPidAlive, isPidRunning, isPidsFile, pidsPath, processGroupAlive } from '../process/pids.ts';
import { urlHostForm } from '../share/tailnet.ts';
import type { PidsFile, PidServiceInfo } from '../types/index.ts';

/** Where a service listens now. */
export interface Backend {
  port: number;
  /** Started with `share: false`, or without `--share`. Undefined when an older Portler's entry leaves it open. */
  local?: boolean;
}

/** Undefined while the service does not run. */
export type FindBackend = (service: string) => Promise<Backend | undefined>;

/** How long one answer of `ps` or `docker inspect` counts; a process that is gone counts at once. */
const LIVENESS_MS = 1_000;
/** A Docker daemon that hangs must not hold requests forever. */
const LIVENESS_TIMEOUT_MS = 5_000;

// On macOS isPidAlive starts a `ps`, and launchd leaves no zombies.
const stillAlive = process.platform === 'darwin' ? isPidRunning : isPidAlive;

interface Check {
  /** Undefined while it runs. */
  settledAt?: number;
  /** Whether what it found is still there, asked without a new process. */
  still: () => boolean;
  runs: Promise<boolean>;
}

function isLocal(info: PidServiceInfo): boolean | undefined {
  if (info.shared !== undefined) return !info.shared;
  // An older Portler's entry: a shared service has the shared URL, but `url_host` can give a local one the same.
  return info.share !== undefined && info.url?.includes(`://${urlHostForm(info.share.urlHost)}:`) ? undefined : true;
}

/**
 * Reads pids.json for every request: once a service stopped, its port is free for any other program. While the file is
 * missing or unreadable, the entries it last held count.
 */
export function recordedBackends(projectDir: string): FindBackend {
  const checks = new Map<string, Check>();
  let services: PidsFile['services'] = {};

  const read = async (service: string): Promise<PidServiceInfo | undefined> => {
    try {
      const pids: unknown = JSON.parse(await fs.readFile(pidsPath(projectDir), 'utf8'));
      if (isPidsFile(pids) && pids.project === projectDir) services = pids.services;
    } catch {
      // Missing or unreadable: see above.
    }
    return Object.hasOwn(services, service) ? services[service] : undefined;
  };

  const checkOf = (service: string, info: PidServiceInfo): Check => {
    const key = `${service} ${info.pid} ${info.startedAt}`;
    const last = checks.get(key);
    if (last && (last.settledAt === undefined || (Date.now() - last.settledAt < LIVENESS_MS && last.still()))) return last;
    for (const old of checks.keys()) if (old.startsWith(`${service} `)) checks.delete(old);
    const check: Check = { still: () => true, runs: Promise.resolve(false) };
    const signal = AbortSignal.timeout(LIVENESS_TIMEOUT_MS);
    check.runs = serviceLiveness(projectDir, service, info, (command, args, input) => runCommand(command, args, input, signal)).then((liveness) => {
      if (liveness.status !== 'running') return false;
      if (liveness.via === 'pid') check.still = () => stillAlive(info.pid);
      if (liveness.via === 'group') check.still = () => processGroupAlive(info.pid);
      return true;
    }).catch(() => false).finally(() => {
      check.settledAt = Date.now();
    });
    checks.set(key, check);
    return check;
  };

  // So that a `.portler` deleted before the first request leaves the entries known.
  void read('');
  return async (service) => {
    const checked = await read(service);
    if (checked?.port === undefined) return undefined;
    const check = checkOf(service, checked);
    if (!(await check.runs)) return undefined;
    // The check can take a while, and `down` or a restart can change the entry meanwhile.
    const info = await read(service);
    if (info?.port === undefined || info.pid !== checked.pid || info.startedAt !== checked.startedAt || !check.still()) return undefined;
    return { port: info.port, local: isLocal(info) };
  };
}
