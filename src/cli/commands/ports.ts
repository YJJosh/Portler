import { loadConfig } from '../../config/index.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { readState } from '../../state/index.ts';
import type { ParsedArgs } from '../args.ts';
import { printJson, printPortTable } from '../table.ts';

export async function commandPorts(args: ParsedArgs): Promise<number> {
  const config = await loadConfig(process.cwd(), args.file);
  const state = await readState(config.projectDir);
  const proxyAssignment = config.proxy ? state?.services[PROXY_SERVICE_NAME] : undefined;

  if (args.json) {
    const services = Object.entries(state?.services ?? {}).map(([name, assignment]) => ({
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

  printPortTable(state.services);
  if (proxyAssignment) process.stdout.write(`[portler] project url: ${proxyAssignment.url}\n`);

  return 0;
}
