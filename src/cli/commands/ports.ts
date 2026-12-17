import { loadConfig } from '../../config/index.ts';
import { servicesToAllocate } from '../../ports/allocate.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { readPids } from '../../process/index.ts';
import { readState } from '../../state/index.ts';
import type { ParsedArgs } from '../args.ts';
import { printJson, printPortTable } from '../table.ts';

export async function commandPorts(args: ParsedArgs): Promise<number> {
  const config = await loadConfig(process.cwd(), args.file);
  const state = await readState(config.projectDir);
  // In a copy of a folder whose services run, readPids says so; a copied state.json reads as none.
  if (!state) await readPids(config.projectDir);
  const proxyAssignment = config.proxy ? state?.services[PROXY_SERVICE_NAME] : undefined;
  // state.json keeps a service removed from portler.yml until the next `up`; only the file's services are listed.
  const declared = new Set(servicesToAllocate(config).map((service) => service.name));
  const assignments = Object.fromEntries(Object.entries(state?.services ?? {}).filter(([name]) => declared.has(name)));

  if (args.json) {
    const services = Object.entries(assignments).map(([name, assignment]) => ({
      name,
      port: assignment.port,
      transport: assignment.transport ?? 'tcp',
      url: assignment.url,
    }));
    printJson({ services, projectUrl: proxyAssignment?.url ?? null });
    return 0;
  }

  if (!state) {
    process.stdout.write('[portler] no state yet. Run "portler up" or "portler env" first.\n');
    return 0;
  }

  printPortTable(assignments);
  if (proxyAssignment) process.stdout.write(`[portler] project url: ${proxyAssignment.url}\n`);

  return 0;
}
