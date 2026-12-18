import { loadConfig } from '../config/index.ts';
import { ConfigNotFoundError, NoServicesError } from '../config/loader.ts';
import { portlerDir } from '../state/index.ts';
import { adviceOf, withoutAdvice } from '../update/hint.ts';
import { pathExists } from '../util/fs.ts';
import type { PortlerConfig } from '../types/index.ts';

/** `noServices`: portler.yml loaded fine but has no services. */
export type ConfigOrRecord =
  | { config: PortlerConfig; projectDir: string }
  | { config: null; projectDir: string; noServices?: NoServicesError };

/**
 * `down`, `ps` and `clean` must still work when portler.yml is what broke (or is gone): with `.portler/`
 * present they then go by what it records. The project dir is the working directory, as for loadConfig.
 * A portler.yml without services runs nothing, so without `.portler/` there is nothing to show or stop either.
 * `fallback` false (service names given, say): the config error stands.
 */
export async function loadConfigOrRecord(file: string | undefined, command: string, fallback = true): Promise<ConfigOrRecord> {
  const projectDir = process.cwd();
  try {
    return { config: await loadConfig(projectDir, file), projectDir };
  } catch (error) {
    if (!fallback || !(error instanceof Error)) throw error;
    const recorded = await pathExists(portlerDir(projectDir));
    const noServices = error instanceof NoServicesError ? { noServices: error } : {};
    if (!recorded && error instanceof NoServicesError) return { config: null, projectDir, ...noServices };
    if (!recorded) throw error;
    // This folder is a project of its own (its .portler/): the portler.yml above it is another one's.
    const why = error instanceof NoServicesError || error instanceof ConfigNotFoundError ? error.fact : withoutAdvice(error.message);
    process.stderr.write(`[portler] warning: ${why}; "${command}" goes by .portler/ alone${adviceOf(error.message)}\n`);
    return { config: null, projectDir, ...noServices };
  }
}
