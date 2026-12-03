/**
 * `portler check` for `runtime:` entries: the version an entry resolves to, its advisories on OSV.dev, a newer
 * security release in its index, and its end of life on endoflife.date. Every lookup is a plain HTTPS request.
 */
import { fetchText } from './http.ts';
import { hostTarget } from './platform.ts';
import { planVersion, releaseIndex, type Plan } from './store.ts';
import { splitEntry, type OsvPackage } from './tools.ts';
import { compareVersions, isStable } from './versions.ts';
import { isObject } from '../util/guards.ts';

export interface RuntimeAdvisory {
  id: string;
  severity?: string;
  summary: string;
  fixed: string[];
  url: string;
}

export type EndOfLife = { cycle: string; isEol: boolean; eolFrom?: string } | { cycle: string; error: string };

export interface RuntimeAudit {
  entry: string;
  /** The version the entry resolves to here; undefined when that failed (`error`). */
  version?: string;
  error?: string;
  /** Undefined when the lookup failed (`advisoryError`). */
  advisories?: RuntimeAdvisory[];
  advisoryError?: string;
  /** A newer release of the same line that its project calls a security release. */
  securityRelease?: string;
  /** Why the release list could not be checked for one. */
  securityError?: string;
  endOfLife?: EndOfLife;
}

function api(variable: string, fallback: string): string {
  return (process.env[variable]?.trim() || fallback).replace(/\/+$/, '');
}

function toAdvisory(value: unknown, pkg: OsvPackage): RuntimeAdvisory | undefined {
  if (!isObject(value) || typeof value.id !== 'string') return undefined;
  const specific = isObject(value.database_specific) ? value.database_specific : {};
  const summary = typeof value.summary === 'string' ? value.summary : typeof value.details === 'string' ? value.details.split('\n')[0]! : '';
  // Fixed versions of the queried package from version ranges; GIT ranges name commits, which say nothing to a reader.
  const fixed = new Set<string>();
  for (const affected of Array.isArray(value.affected) ? value.affected : []) {
    if (!isObject(affected) || !isObject(affected.package) || affected.package.name !== pkg.name) continue;
    for (const range of Array.isArray(affected.ranges) ? affected.ranges : []) {
      if (!isObject(range) || range.type === 'GIT' || !Array.isArray(range.events)) continue;
      for (const event of range.events) if (isObject(event) && typeof event.fixed === 'string') fixed.add(event.fixed);
    }
  }
  return {
    id: value.id,
    ...(typeof specific.severity === 'string' ? { severity: specific.severity } : {}),
    summary,
    fixed: [...fixed].sort(compareVersions),
    url: `https://osv.dev/vulnerability/${value.id}`,
  };
}

async function queryOsv(pkg: OsvPackage, signal?: AbortSignal): Promise<RuntimeAdvisory[]> {
  const found: RuntimeAdvisory[] = [];
  let pageToken: string | undefined;
  do {
    const body = { version: pkg.version, package: { ecosystem: pkg.ecosystem, name: pkg.name }, ...(pageToken ? { page_token: pageToken } : {}) };
    const parsed: unknown = JSON.parse(await fetchText(`${api('PORTLER_OSV_API', 'https://api.osv.dev')}/v1/query`, signal, body));
    // `{}` means none; anything besides these two keys is an error envelope, not an answer.
    const answer = isObject(parsed) && Object.keys(parsed).every((key) => key === 'vulns' || key === 'next_page_token');
    if (!answer || (parsed.vulns !== undefined && !Array.isArray(parsed.vulns))) throw new Error(`OSV.dev answered without a list of advisories: ${JSON.stringify(parsed).slice(0, 200)}`);
    for (const vuln of (parsed.vulns as unknown[] | undefined) ?? []) {
      const advisory = toAdvisory(vuln, pkg);
      if (!advisory) throw new Error('OSV.dev answered with an advisory without an id');
      found.push(advisory);
    }
    pageToken = typeof parsed.next_page_token === 'string' && parsed.next_page_token !== '' ? parsed.next_page_token : undefined;
  } while (pageToken);
  return found;
}

async function advisories(plan: Plan, signal?: AbortSignal): Promise<RuntimeAdvisory[]> {
  const packages = plan.tool.osv(plan.version);
  if (packages.length === 0) throw new Error(`OSV.dev has no version scheme for ${plan.tool.name} ${plan.version}`);
  const byId = new Map<string, RuntimeAdvisory>();
  for (const pkg of packages) {
    for (const advisory of await queryOsv(pkg, signal)) if (!byId.has(advisory.id)) byId.set(advisory.id, advisory);
  }
  return [...byId.values()];
}

const refreshedIndexes = new Set<string>();

/** The newest later release of the same major line that the index marks as a security release. */
async function securityRelease(plan: Plan, signal?: AbortSignal): Promise<string | undefined> {
  const line = plan.version.split('.')[0];
  // Never the day-old cached list `up` uses: a security release from the last hours is the one `check` must report.
  const refresh = !refreshedIndexes.has(plan.tool.indexUrl());
  const { releases, stale } = await releaseIndex(plan.tool, signal, refresh);
  refreshedIndexes.add(plan.tool.indexUrl());
  // An old list can miss the release that matters.
  if (stale) throw new Error(`could not refresh the ${plan.tool.name} release list: ${stale}`);
  return releases
    .filter((release) => release.security && isStable(release.version) && release.version.split('.')[0] === line && compareVersions(release.version, plan.version) > 0)
    .map((release) => release.version)
    .sort(compareVersions)
    .at(-1);
}

async function endOfLife(plan: Plan, signal?: AbortSignal): Promise<EndOfLife> {
  const { product, cycle } = plan.tool.endOfLife(plan.version);
  try {
    const url = `${api('PORTLER_ENDOFLIFE_API', 'https://endoflife.date/api/v1')}/products/${product}/releases/${encodeURIComponent(cycle)}`;
    const parsed: unknown = JSON.parse(await fetchText(url, signal));
    const result = isObject(parsed) && isObject(parsed.result) ? parsed.result : undefined;
    if (!result || typeof result.isEol !== 'boolean') throw new Error('endoflife.date answered without "isEol"');
    return { cycle, isEol: result.isEol, ...(typeof result.eolFrom === 'string' ? { eolFrom: result.eolFrom } : {}) };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { cycle, error: (error as Error).message };
  }
}

/** Looks up one `tool@version` entry. Only a cancelled `signal` throws; a failed lookup is in the result. */
export async function auditRuntime(entry: string, signal?: AbortSignal): Promise<RuntimeAudit> {
  let plan: Plan;
  try {
    plan = await planVersion(...splitEntry(entry), hostTarget(), signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    return { entry, error: (error as Error).message };
  }
  const audit: RuntimeAudit = { entry, version: plan.version };
  try {
    audit.advisories = await advisories(plan, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    audit.advisoryError = (error as Error).message;
  }
  // OSV.dev misses some runtime advisories; the release index says which later releases fixed some.
  if (plan.tool.marksSecurityReleases) {
    try {
      const newer = await securityRelease(plan, signal);
      if (newer) audit.securityRelease = newer;
    } catch (error) {
      if (signal?.aborted) throw error;
      audit.securityError = (error as Error).message;
    }
  }
  audit.endOfLife = await endOfLife(plan, signal);
  return audit;
}
