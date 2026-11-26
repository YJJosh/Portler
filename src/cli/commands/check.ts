import { loadConfig } from '../../config/index.ts';
import { auditRuntime, type RuntimeAdvisory } from '../../runtime/index.ts';
import type { ParsedArgs } from '../args.ts';

const MAX_ADVISORIES_SHOWN = 10;

function advisoryLine(advisory: RuntimeAdvisory): string {
  const fixed = advisory.fixed.length > 0 ? `fixed in ${advisory.fixed.join(', ')}` : 'no fixed version listed';
  return `    ${advisory.id}  ${advisory.severity ?? 'severity unknown'}  ${fixed}${advisory.url ? `  ${advisory.url}` : ''}`;
}

/** Looks up what portler.yml pins: `runtime` entries in OSV.dev through `mise audit`, and `end_of_life` dates.
 * Returns 1 when something is found or could not be checked, so a clean exit always means a finished check. */
export async function commandCheck(args: ParsedArgs): Promise<number> {
  const config = await loadConfig(process.cwd(), args.file);
  const services = Object.values(config.services);
  const tools = [...new Set([...(config.runtime ?? []), ...services.flatMap((service) => service.runtime ?? [])])];
  let problems = 0;

  process.stdout.write('Runtimes (known advisories, from OSV.dev through "mise audit")\n');
  if (tools.length === 0) process.stdout.write('  none: portler.yml has no runtime entries\n');
  // One lookup per entry: mise reports the resolved version, which does not say which entry it came from.
  for (const tool of tools) {
    try {
      const audit = await auditRuntime([tool]);
      if (audit.unchecked.length > 0) {
        problems += 1;
        process.stdout.write(`  ${tool}  not checked: mise has no advisory source for this tool\n`);
      } else if (audit.advisories.length === 0) {
        process.stdout.write(`  ${tool}  no known advisories\n`);
      } else {
        problems += 1;
        const versions = [...new Set(audit.advisories.map((advisory) => advisory.version))].join(', ');
        process.stdout.write(`  ${tool}  ${audit.advisories.length} ${audit.advisories.length === 1 ? 'advisory' : 'advisories'} for ${versions}\n`);
        for (const advisory of audit.advisories.slice(0, MAX_ADVISORIES_SHOWN)) process.stdout.write(`${advisoryLine(advisory)}\n`);
        if (audit.advisories.length > MAX_ADVISORIES_SHOWN) {
          process.stdout.write(`    and ${audit.advisories.length - MAX_ADVISORIES_SHOWN} more: mise audit ${tool}\n`);
        }
      }
    } catch (error) {
      problems += 1;
      process.stdout.write(`  ${tool}  not checked: ${(error as Error).message}\n`);
    }
  }

  process.stdout.write('\nEnd of life (dates from presets and end_of_life)\n');
  const dated = services.filter((service) => service.endOfLife);
  if (dated.length === 0) process.stdout.write('  none: no service has an end_of_life date\n');
  const today = new Date().toISOString().slice(0, 10);
  for (const service of dated) {
    const { use, date } = service.endOfLife!;
    if (date <= today) problems += 1;
    process.stdout.write(`  ${service.name}  ${use ?? 'end_of_life'}  ${date > today ? `gets fixes until ${date}` : `no more fixes since ${date}`}\n`);
  }

  process.stdout.write(
    '\nNot checked: Docker images (docker scout, trivy), your app\'s dependencies (npm audit and the like), ' +
      'and presets without a date.\n',
  );
  return problems > 0 ? 1 : 0;
}
