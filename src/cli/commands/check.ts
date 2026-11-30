import { loadConfig } from '../../config/index.ts';
import { auditRuntime, type RuntimeAdvisory, type RuntimeAudit } from '../../runtime/index.ts';
import type { ParsedArgs } from '../args.ts';

const MAX_ADVISORIES_SHOWN = 10;

function advisoryLine(advisory: RuntimeAdvisory): string {
  const fixed = advisory.fixed.length > 0 ? `fixed in ${advisory.fixed.join(', ')}` : 'no fixed version listed';
  return `      ${advisory.id}  ${advisory.severity ? `${advisory.severity}  ` : ''}${fixed}  ${advisory.url}`;
}

/** The lines for one entry, and whether it needs attention (found something, or could not be checked). */
function report(audit: RuntimeAudit, today: string): { lines: string[]; problem: boolean } {
  if (audit.version === undefined) return { lines: [`  ${audit.entry}  not checked: ${audit.error}`], problem: true };
  const lines = [`  ${audit.entry}  ${audit.version}`];
  let problem = false;

  if (audit.advisories === undefined) {
    problem = true;
    lines.push(`    advisories: not checked: ${audit.advisoryError}`);
  } else if (audit.advisories.length === 0) {
    lines.push('    advisories: none known to OSV.dev');
  } else {
    problem = true;
    lines.push(`    advisories: ${audit.advisories.length} known to OSV.dev`);
    lines.push(...audit.advisories.slice(0, MAX_ADVISORIES_SHOWN).map(advisoryLine));
    if (audit.advisories.length > MAX_ADVISORIES_SHOWN) lines.push(`      and ${audit.advisories.length - MAX_ADVISORIES_SHOWN} more on https://osv.dev`);
  }
  if (audit.securityError) {
    problem = true;
    lines.push(`    security release: not checked: ${audit.securityError}`);
  } else if (audit.securityRelease) {
    problem = true;
    lines.push(`    security release: ${audit.securityRelease} has security fixes this version lacks`);
  }

  const eol = audit.endOfLife;
  if (eol === undefined || 'error' in eol) {
    problem = true;
    lines.push(`    end of life: not checked: ${eol?.error ?? 'no lookup'}`);
  } else if (eol.isEol || (eol.eolFrom !== undefined && eol.eolFrom < today)) {
    problem = true;
    lines.push(`    end of life: ${eol.cycle} gets no more fixes${eol.eolFrom ? ` since ${eol.eolFrom}` : ''}`);
  } else {
    lines.push(`    end of life: ${eol.cycle} gets fixes ${eol.eolFrom ? `until ${eol.eolFrom}` : 'with no end date announced'}`);
  }
  return { lines, problem };
}

/** Looks up what portler.yml pins: `runtime` entries on OSV.dev, in their release index and on endoflife.date, and
 * the `end_of_life` dates of services. Returns 1 when something is found or could not be checked, so a clean exit
 * always means a finished check. */
export async function commandCheck(args: ParsedArgs): Promise<number> {
  const config = await loadConfig(process.cwd(), args.file);
  const services = Object.values(config.services);
  const entries = [...new Set([...(config.runtime ?? []), ...services.flatMap((service) => service.runtime ?? [])])];
  const today = new Date().toISOString().slice(0, 10);
  let problems = 0;

  process.stdout.write('Runtimes (advisories from OSV.dev, end of life from endoflife.date)\n');
  if (entries.length === 0) process.stdout.write('  none: portler.yml has no runtime entries\n');
  for (const entry of entries) {
    const { lines, problem } = report(await auditRuntime(entry), today);
    if (problem) problems += 1;
    process.stdout.write(`${lines.join('\n')}\n`);
  }

  process.stdout.write('\nServices (end_of_life dates from presets and portler.yml)\n');
  const dated = services.filter((service) => service.endOfLife);
  if (dated.length === 0) process.stdout.write('  none: no service has an end_of_life date\n');
  for (const service of dated) {
    const { use, date } = service.endOfLife!;
    if (date < today) problems += 1;
    process.stdout.write(`  ${service.name}  ${use ?? 'end_of_life'}  ${date < today ? `no more fixes since ${date}` : `gets fixes until ${date}`}\n`);
  }

  process.stdout.write(
    '\nNot checked: Docker images (docker scout, trivy), your app\'s dependencies (npm audit and the like), ' +
      'and presets without a date. OSV.dev lists most, not all, advisories for Node.js.\n',
  );
  return problems > 0 ? 1 : 0;
}
