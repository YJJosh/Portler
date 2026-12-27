import fs from 'node:fs/promises';
import { serviceLiveness } from '../process/liveness.ts';
import { isPidRunning, isPidsFile, pidsPath, processGroupAlive } from '../process/pids.ts';
import { urlHostForm } from '../share/tailnet.ts';
import type { PidsFile, PidServiceInfo } from '../types/index.ts';

/** Where a service listens now. */
export interface Backend {
  port: number;
  /** Started with `share: false`, or without `--share`. */
  local: boolean;
}

/** Undefined while the service does not run. */
export type FindBackend = (service: string) => Promise<Backend | undefined>;

/** How long one answer of `ps` or `docker inspect` counts; a process that is gone counts at once. */
const LIVENESS_MS = 1_000;
/** A Docker daemon that hangs must not hold requests forever. */
const LIVENESS_TIMEOUT_MS = 5_000;

interface Check {
  /** Undefined while it runs. */
  settledAt?: number;
  /** Whether what it found is still there, asked without a new process. */
  still: () => boolean;
  runs: Promise<boolean>;
}

function isShared(info: PidServiceInfo): boolean {
  return info.share !== undefined && info.url?.includes(`://${urlHostForm(info.share.urlHost)}:`) === true;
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

  const runs = (service: string, info: PidServiceInfo): Promise<boolean> => {
    const key = `${service} ${info.pid} ${info.startedAt}`;
    const last = checks.get(key);
    if (last && (last.settledAt === undefined || (Date.now() - last.settledAt < LIVENESS_MS && last.still()))) return last.runs;
    for (const old of checks.keys()) if (old.startsWith(`${service} `)) checks.delete(old);
    const check: Check = { still: () => true, runs: Promise.resolve(false) };
    let timer: NodeJS.Timeout | undefined;
    check.runs = Promise.race([
      serviceLiveness(projectDir, service, info).then((liveness) => {
        if (liveness.status !== 'running') return false;
        if (liveness.via === 'pid') check.still = () => isPidRunning(info.pid);
        if (liveness.via === 'group') check.still = () => processGroupAlive(info.pid);
        return true;
      }),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), LIVENESS_TIMEOUT_MS);
      }),
    ]).catch(() => false).finally(() => {
      clearTimeout(timer);
      check.settledAt = Date.now();
    });
    checks.set(key, check);
    return check.runs;
  };

  // So that a `.portler` deleted before the first request leaves the entries known.
  void read('');
  return async (service) => {
    const checked = await read(service);
    if (checked?.port === undefined || !(await runs(service, checked))) return undefined;
    // The check can take a while, and `down` or a restart can change the entry meanwhile.
    const info = await read(service);
    if (info?.port === undefined || info.pid !== checked.pid || info.startedAt !== checked.startedAt) return undefined;
    return { port: info.port, local: !isShared(info) };
  };
}
