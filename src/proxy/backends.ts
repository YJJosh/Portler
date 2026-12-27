import fs from 'node:fs/promises';
import { serviceLiveness } from '../process/liveness.ts';
import { isPidRunning, isPidsFile, pidsPath } from '../process/pids.ts';
import type { PidsFile, PidServiceInfo } from '../types/index.ts';

/** The port `service` listens on now, or undefined while it does not run. */
export type BackendPort = (service: string) => Promise<number | undefined>;

/** How long one answer of `ps` or `docker inspect` counts; a pid that is gone counts at once. */
const LIVENESS_MS = 1_000;

/**
 * Reads pids.json for every request: once a service stopped, its port is free for any other program. While the file is
 * missing or unreadable, the entries it last held count.
 */
export function recordedBackends(projectDir: string): BackendPort {
  const checks = new Map<string, { startedAt: string; pid: number; at: number; viaPid: boolean; runs: Promise<boolean> }>();
  let services: PidsFile['services'] = {};

  const runs = (service: string, info: PidServiceInfo): Promise<boolean> => {
    const last = checks.get(service);
    const fresh = last !== undefined && last.pid === info.pid && last.startedAt === info.startedAt && Date.now() - last.at < LIVENESS_MS;
    if (fresh && (!last.viaPid || isPidRunning(info.pid))) return last.runs;
    const check = { startedAt: info.startedAt, pid: info.pid, at: Date.now(), viaPid: false, runs: Promise.resolve(false) };
    check.runs = serviceLiveness(projectDir, service, info).then(
      (liveness) => {
        check.viaPid = liveness.status === 'running' && liveness.via === 'pid';
        return liveness.status === 'running';
      },
      () => false,
    );
    checks.set(service, check);
    return check.runs;
  };

  return async (service) => {
    try {
      const pids: unknown = JSON.parse(await fs.readFile(pidsPath(projectDir), 'utf8'));
      if (isPidsFile(pids) && pids.project === projectDir) services = pids.services;
    } catch {
      // Missing or unreadable: see above.
    }
    const info = Object.hasOwn(services, service) ? services[service] : undefined;
    return info?.port !== undefined && (await runs(service, info)) ? info.port : undefined;
  };
}
