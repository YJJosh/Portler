import { loadConfig } from '../config/index.ts';
import { portlerDir } from '../state/index.ts';
import { pathExists } from '../util/fs.ts';
import type { PortlerConfig } from '../types/index.ts';

export type ConfigOrRecord = { config: PortlerConfig; projectDir: string } | { config: null; projectDir: string };

/**
 * `down`, `ps` and `clean` must still work when portler.yml is what broke (or is gone): with `.portler/`
 * present they then go by what it records. The project dir is the working directory, as for loadConfig.
 * `fallback` false (service names given, say): the config error stands.
 */
export async function loadConfigOrRecord(file: string | undefined, command: string, fallback = true): Promise<ConfigOrRecord> {
  const projectDir = process.cwd();
  try {
    return { config: await loadConfig(projectDir, file), projectDir };
  } catch (error) {
    if (!fallback || !(error instanceof Error) || !(await pathExists(portlerDir(projectDir)))) throw error;
    process.stderr.write(`[portler] warning: ${error.message}; "${command}" goes by .portler/ alone\n`);
    return { config: null, projectDir };
  }
}
