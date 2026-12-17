/**
 * `portler check` for `runtime:` entries: the version an entry resolves to, its advisories on OSV.dev, a newer
 * security release in its index, and its end of life on endoflife.date. Every lookup is a plain HTTPS request.
 */
import { tagCommit } from './git.ts';
import { fetchText } from './http.ts';
import { hostTarget } from './platform.ts';
import { lockedVersion, type RuntimeLock } from './lock.ts';
import { installDir, planVersion, releaseIndex, type Plan } from './store.ts';
import { runtimeTool, splitEntry, type OsvPackage } from './tools.ts';
import { compareVersions, NUMERIC } from './versions.ts';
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
  /** Undefined when the lookup failed (`advisoryError`) or OSV.dev has nothing for the tool (`advisoriesNotCovered`). */
  advisories?: RuntimeAdvisory[];
  advisoryError?: string;
  advisoriesNotCovered?: true;
  /** Why the advisories filed by the release's commit could not be looked up; those by version are still listed. */
  commitError?: string;
  /** A newer release of the same line that its project calls a security release. */
  securityRelease?: string;
  /** Why the release list could not be checked for one. */
  securityError?: string;
  /** Undefined when endoflife.date has no entry for the tool. */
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

/** Far more pages than OSV.dev has for any runtime (a page holds up to 1,000 advisories). */
const MAX_OSV_PAGES = 20;

/** The advisories for `pkg`'s version, or for `commit` when given. */
async function queryOsv(pkg: OsvPackage, signal?: AbortSignal, commit?: string): Promise<RuntimeAdvisory[]> {
  const found: RuntimeAdvisory[] = [];
  const tokens = new Set<string>();
  let pageToken: string | undefined;
  do {
    if (pageToken !== undefined) {
      // A server that keeps sending pages, or the same one, would keep this loop going.
      if (tokens.has(pageToken) || tokens.size >= MAX_OSV_PAGES) throw new Error(`OSV.dev sent more than ${MAX_OSV_PAGES} pages, or one twice`);
      tokens.add(pageToken);
    }
    const query = commit === undefined ? { version: pkg.version, package: { ecosystem: pkg.ecosystem, name: pkg.name } } : { commit };
    const body = { ...query, ...(pageToken ? { page_token: pageToken } : {}) };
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

async function advisories(plan: Plan, audit: RuntimeAudit, signal?: AbortSignal): Promise<RuntimeAdvisory[]> {
  let packages = plan.tool.osv!(plan.version);
  // An installed exact version is planned without the release list, which knows its tag (`jq-1.7.1`, not `v1.7.1`).
  if (!plan.release && packages.some((pkg) => pkg.tag !== undefined)) {
    try {
      await releaseIndex(plan.tool, hostTarget(), signal);
      packages = plan.tool.osv!(plan.version);
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  if (packages.length === 0) throw new Error(`OSV.dev has no version scheme for ${plan.tool.name} ${plan.version}`);
  const byId = new Map<string, RuntimeAdvisory>();
  for (const pkg of packages) {
    const found = await queryOsv(pkg, signal);
    if (pkg.tag !== undefined) {
      let commit: string | undefined;
      try {
        commit = await tagCommit(pkg.name, pkg.tag, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        audit.commitError = (error as Error).message;
      }
      if (commit !== undefined) found.push(...(await queryOsv(pkg, signal, commit)));
    }
    for (const advisory of found) if (!byId.has(advisory.id)) byId.set(advisory.id, advisory);
  }
  return [...byId.values()];
}

const refreshedIndexes = new Set<string>();

/** The newest later release of the same major line that the index marks as a security release. */
async function securityRelease(plan: Plan, signal?: AbortSignal): Promise<string | undefined> {
  const scheme = plan.tool.versions ?? NUMERIC;
  const line = plan.version.split('.')[0];
  // Never the day-old cached list `up` uses: a security release from the last hours is the one `check` must report.
  const url = plan.tool.indexUrl(hostTarget());
  const refresh = !refreshedIndexes.has(url);
  const { releases, stale } = await releaseIndex(plan.tool, hostTarget(), signal, refresh);
  refreshedIndexes.add(url);
  // An old list can miss the release that matters.
  if (stale) throw new Error(`could not refresh the ${plan.tool.name} release list: ${stale}`);
  return releases
    .filter((release) => release.security && scheme.isStable(release.version) && release.version.split('.')[0] === line && scheme.compare(release.version, plan.version) > 0)
    .map((release) => release.version)
    .sort((a, b) => scheme.compare(a, b))
    .at(-1);
}

async function endOfLife({ product, cycle }: { product: string; cycle: string }, signal?: AbortSignal): Promise<EndOfLife> {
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

/** Looks up one `tool@version` entry, at the version `lock` names when there is one. Only a cancelled `signal` throws;
 * a failed lookup is in the result. */
export async function auditRuntime(entry: string, lock: RuntimeLock | undefined, signal?: AbortSignal): Promise<RuntimeAudit> {
  let plan: Plan;
  try {
    // Only the version matters here: the lock may have no download for this machine (one made for others, or musl).
    if (lock) {
      const tool = runtimeTool(splitEntry(entry)[0]);
      const version = lockedVersion(lock, entry);
      plan = { tool, version, dir: installDir(tool.name, version, hostTarget()), installed: false };
    } else {
      plan = await planVersion(...splitEntry(entry), hostTarget(), signal);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    return { entry, error: (error as Error).message };
  }
  const audit: RuntimeAudit = { entry, version: plan.version };
  if (!plan.tool.osv) {
    audit.advisoriesNotCovered = true;
  } else {
    try {
      audit.advisories = await advisories(plan, audit, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      audit.advisoryError = (error as Error).message;
    }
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
  const lifecycle = plan.tool.endOfLife?.(plan.version);
  if (lifecycle) audit.endOfLife = await endOfLife(lifecycle, signal);
  return audit;
}
