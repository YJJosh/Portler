import { loadConfig } from '../../config/index.ts';
import { auditRuntime, projectLock, type RuntimeAdvisory, type RuntimeAudit } from '../../runtime/index.ts';
import { splitEntry } from '../../runtime/tools.ts';
import type { ParsedArgs } from '../args.ts';
import { printJson } from '../table.ts';
import { printable } from '../../util/terminal.ts';

const MAX_ADVISORIES_SHOWN = 10;

function advisoryLine(advisory: RuntimeAdvisory): string {
  const fixed = advisory.fixed.length > 0 ? `fixed in ${advisory.fixed.join(', ')}` : 'no fixed version listed';
  return `      ${advisory.id}  ${advisory.severity ? `${advisory.severity}  ` : ''}${fixed}  ${advisory.url}`;
}

/** The lines for one entry, whether it found something, and whether a lookup could not be made. */
function report(audit: RuntimeAudit, today: string): { lines: string[]; found: boolean; unchecked: boolean } {
  if (audit.version === undefined) return { lines: [`  ${audit.entry}  not checked: ${audit.error}`], found: false, unchecked: true };
  const lines = [`  ${audit.entry}  ${audit.version}`];
  let found = false;
  let unchecked = false;

  if (audit.advisoriesNotCovered) {
    lines.push('    advisories: not covered: OSV.dev has no advisories for this tool');
  } else if (audit.advisories === undefined) {
    unchecked = true;
    lines.push(`    advisories: not checked: ${audit.advisoryError}`);
  } else if (audit.advisories.length === 0) {
    lines.push('    advisories: none known to OSV.dev');
  } else {
    found = true;
    lines.push(`    advisories: ${audit.advisories.length} known to OSV.dev`);
    lines.push(...audit.advisories.slice(0, MAX_ADVISORIES_SHOWN).map(advisoryLine));
    if (audit.advisories.length > MAX_ADVISORIES_SHOWN) lines.push(`      and ${audit.advisories.length - MAX_ADVISORIES_SHOWN} more on https://osv.dev`);
  }
  if (audit.commitError) {
    unchecked = true;
    lines.push(`    advisories by commit: not checked: ${audit.commitError}`);
  }
  if (audit.securityError) {
    unchecked = true;
    lines.push(`    security release: not checked: ${audit.securityError}`);
  } else if (audit.securityRelease) {
    found = true;
    lines.push(`    security release: ${audit.securityRelease} has security fixes this version lacks`);
  }

  const eol = audit.endOfLife;
  if (eol === undefined) {
    lines.push('    end of life: not covered: endoflife.date has no entry for this tool or build');
  } else if ('error' in eol) {
    unchecked = true;
    lines.push(`    end of life: not checked: ${eol.error}`);
  } else if (ended(eol, today)) {
    found = true;
    lines.push(`    end of life: ${eol.cycle} gets no more fixes${eol.eolFrom ? ` since ${eol.eolFrom}` : ''}`);
  } else {
    lines.push(`    end of life: ${eol.cycle} gets fixes ${eol.eolFrom ? `until ${eol.eolFrom}` : 'with no end date announced'}`);
  }
  return { lines, found, unchecked };
}

function ended(eol: { isEol: boolean; eolFrom?: string }, today: string): boolean {
  return eol.isEol || (eol.eolFrom !== undefined && eol.eolFrom < today);
}

function runtimeJson(audit: RuntimeAudit, today: string): Record<string, unknown> {
  const eol = audit.endOfLife;
  return {
    entry: audit.entry,
    version: audit.version ?? null,
    error: audit.error ?? null,
    advisories: audit.advisories?.map((advisory) => ({ ...advisory, severity: advisory.severity ?? null })) ?? null,
    advisoryError: audit.advisoryError ?? null,
    commitError: audit.commitError ?? null,
    securityRelease: audit.securityRelease ?? null,
    securityError: audit.securityError ?? null,
    endOfLife:
      eol === undefined
        ? null
        : 'error' in eol
          ? { cycle: eol.cycle, eolFrom: null, ended: null, error: eol.error }
          : { cycle: eol.cycle, eolFrom: eol.eolFrom ?? null, ended: ended(eol, today), error: null },
    // What OSV.dev or endoflife.date has no entry for: not a finding, and not a failed lookup.
    notCovered: audit.version === undefined ? [] : [...(audit.advisoriesNotCovered ? ['advisories'] : []), ...(eol === undefined ? ['endOfLife'] : [])],
  };
}

/** Looks up what portler.yml pins: `runtime` entries on OSV.dev, in their release index and on endoflife.date, and
 * the `end_of_life` dates of services. Returns 1 when it found something, else 3 when a lookup could not be made, so a
 * clean exit always means a finished check. */
export async function commandCheck(args: ParsedArgs): Promise<number> {
  const config = await loadConfig(process.cwd(), args.file, { allowNoServices: true });
  const services = Object.values(config.services);
  const entries = [...new Set([...(config.runtime ?? []), ...services.flatMap((service) => service.runtime ?? [])])];
  const today = new Date().toISOString().slice(0, 10);
  const lock = entries.length > 0 ? await projectLock(config) : undefined;
  if (!args.json) {
    process.stdout.write('Runtimes (advisories from OSV.dev, end of life from endoflife.date)\n');
    if (entries.length === 0) process.stdout.write('  none: portler.yml has no runtime entries\n');
  }
  const audits: RuntimeAudit[] = [];
  const reports: Array<ReturnType<typeof report>> = [];
  for (const entry of entries) {
    const audit = await auditRuntime(entry, lock);
    audits.push(audit);
    reports.push(report(audit, today));
    // OSV.dev's and endoflife.date's answers are in these lines.
    if (!args.json) process.stdout.write(`${printable(reports.at(-1)!.lines.join('\n'))}\n`);
  }
  const dated = services.filter((service) => service.endOfLife);
  const found = reports.filter((entry) => entry.found).length + dated.filter((service) => service.endOfLife!.date < today).length;
  const unchecked = reports.filter((entry) => entry.unchecked).length;
  const exitCode = found > 0 ? 1 : unchecked > 0 ? 3 : 0;

  if (args.json) {
    printJson({
      runtimes: audits.map((audit) => runtimeJson(audit, today)),
      services: dated.map((service) => ({
        name: service.name,
        use: service.endOfLife!.use ?? null,
        endOfLife: service.endOfLife!.date,
        ended: service.endOfLife!.date < today,
      })),
      found,
      unchecked,
    });
    return exitCode;
  }

  process.stdout.write('\nServices (end_of_life dates from presets and portler.yml)\n');
  if (dated.length === 0) process.stdout.write('  none: no service has an end_of_life date\n');
  for (const service of dated) {
    const { use, date } = service.endOfLife!;
    process.stdout.write(`  ${service.name}  ${use ?? 'end_of_life'}  ${date < today ? `no more fixes since ${date}` : `gets fixes until ${date}`}\n`);
  }

  const checkedNode = entries.some((entry) => splitEntry(entry)[0] === 'node');
  process.stdout.write(
    '\nNot checked: Docker images (docker scout, trivy), your app\'s dependencies (npm audit and the like), ' +
      `and presets without a date.${checkedNode ? ' OSV.dev lists most, not all, advisories for Node.js.' : ''}\n`,
  );
  return exitCode;
}
