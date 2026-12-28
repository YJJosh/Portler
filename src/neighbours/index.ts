// The neighbour projects of `projects:`: finds each folder and reads which of its services run where, from its
// `.portler/`. Read only: it takes no lock there, reads nothing of its portler.yml and starts nothing.
import fs from 'node:fs/promises';
import path from 'node:path';
import { readCheckoutLink } from '../config/checkouts.ts';
import { configIn } from '../config/find.ts';
import { resolveLinkedCheckout } from '../config/volumes.ts';
import { PROXY_SERVICE_NAME } from '../constants.ts';
import { MissingValueError, NeighbourValueError } from '../env/resolve.ts';
import { shellQuote } from '../process/docker.ts';
import { serviceLiveness } from '../process/liveness.ts';
import { recordedPidsFile } from '../process/pids.ts';
import { assertUsablePortlerDir, readState } from '../state/index.ts';
import { didYouMean } from '../util/suggest.ts';
import { isWithin, pathExists } from '../util/fs.ts';
import { printable } from '../util/terminal.ts';
import type { NeighbourProject, PortlerConfig, ServiceAssignment } from '../types/index.ts';

const said = new Set<string>();
function sayOnce(line: string): void {
  if (said.has(line)) return;
  said.add(line);
  process.stderr.write(`${printable(`[portler] ${line}`)}\n`);
}

/** Lets env values read `projects:`: sets `service` on each entry. A project that has nothing to give fails only when a
 * value reads it. Under --prod it does nothing: the deployment supplies those values. */
export async function readNeighbours(config: PortlerConfig): Promise<void> {
  if (config.production || !config.projects) return;
  await Promise.all(Object.entries(config.projects).map(async ([name, project]) => {
    project.service = await readNeighbour(config.projectDir, name, project).catch((error: Error) => () => {
      throw error;
    });
  }));
}

/** An `onMissingValue` for a command that can work without the value: a warning, and the key is left out. */
export function warnMissingNeighbour(key: string, error: MissingValueError): void {
  if (!(error instanceof NeighbourValueError)) throw error;
  sayOnce(`warning: portler.yml gives ${key} no value now: ${error.message}`);
}

async function readNeighbour(projectDir: string, name: string, project: NeighbourProject): Promise<(service: string) => ServiceAssignment> {
  const { dir, note } = await findNeighbour(projectDir, name, project.path);
  await assertUsablePortlerDir(dir, { stopOnly: true }).catch((error: Error) => {
    throw new NeighbourValueError(error.message);
  });
  const { running, elsewhere } = await runningServices(dir);
  const hasConfig = (await configIn(dir)) !== undefined;
  return (service) => {
    const assignment = Object.hasOwn(running, service) ? running[service] : undefined;
    if (assignment) {
      sayOnce(`project ${name}: ${dir}${note}`);
      return assignment;
    }
    const where = elsewhere.get(service);
    if (where) throw new NeighbourValueError(`service "${service}" of project "${name}" (${dir}) ${where}`);
    const names = Object.keys(running);
    if (names.length === 0 && !hasConfig) throw new NeighbourValueError(`the folder of project "${name}" has no portler.yml: ${dir}`);
    throw new NeighbourValueError(
      `service "${service}" of project "${name}" is not running${didYouMean(service, names)}. ` +
        `Start it first: cd ${shellQuote(dir)} && portler up${service === PROXY_SERVICE_NAME ? '' : ` ${service}`}`,
    );
  };
}

async function runningServices(dir: string): Promise<{ running: Record<string, ServiceAssignment>; elsewhere: Map<string, string> }> {
  const running = Object.create(null) as Record<string, ServiceAssignment>;
  const elsewhere = new Map<string, string>();
  const [pids, state] = await Promise.all([recordedPidsFile(dir), readState(dir).catch(() => null)]);
  // A record written for another folder came with a copy of it.
  if (pids?.project !== dir) return { running, elsewhere };
  await Promise.all(Object.entries(pids.services).map(async ([service, info]) => {
    if (info.dockerContainer !== undefined || info.runMode === 'k8s') {
      elsewhere.set(service, `was started in ${info.runMode === 'k8s' ? 'Kubernetes' : 'a container'}; only a service that runs as a local process can be read. Start it there with "portler up", or supply the value yourself`);
      return;
    }
    const live = await serviceLiveness(dir, service, info);
    // Without a start token nothing proves that Portler started this pid: a downloaded folder can bring any record.
    if (live.status !== 'running' || live.via !== 'pid' || (info.startToken ?? info.startTime) === undefined) return;
    const assignment = state && Object.hasOwn(state.services, service) ? state.services[service] : undefined;
    if (assignment && assignment.port === info.port) running[service] = assignment;
    else elsewhere.set(service, 'runs, but has no address: it declares no port, or its state is incomplete');
  }));
  return { running, elsewhere };
}

/** The neighbour's folder: next to this checkout, else next to the checkout this one was made from. `note` says which when
 * there were two to choose from. */
async function findNeighbour(projectDir: string, name: string, written: string): Promise<{ dir: string; note: string }> {
  const { main } = await readCheckoutLink(projectDir);
  const looked: string[] = [];
  const found: Array<{ dir: string; own: boolean }> = [];
  let itself = false;
  const seen = new Set<string>();
  for (let checkout: string | undefined = projectDir; checkout !== undefined && !seen.has(checkout); checkout = (await resolveLinkedCheckout(checkout))?.source) {
    seen.add(checkout);
    const candidate = path.resolve(checkout, written);
    const dir = await fs.realpath(candidate).catch(() => undefined);
    if (dir === undefined || !(await fs.stat(dir)).isDirectory()) looked.push(candidate);
    // `../api` of a workspace in web/.workspaces/ can be web's own workspace "api".
    else if ((await readCheckoutLink(dir)).main === main) itself = true;
    else if (!found.some((earlier) => earlier.dir === dir)) found.push({ dir, own: checkout === projectDir });
  }
  const [used, other] = found;
  if (used) {
    const next = used.own ? (other ? 'next to this checkout' : '') : 'next to the checkout this one was made from';
    return { dir: used.dir, note: next && ` (${next}${other ? `; not ${other.dir}` : ''})` };
  }
  if (itself) throw new Error(`projects.${name} is this project itself; read its own services without "${name}:"`);
  const wanted = looked.at(-1)!;
  const group = await groupThatClones(wanted);
  throw new NeighbourValueError(
    `the folder of project "${name}" is missing: ${looked.join(' and ')} ${looked.length === 1 ? 'does' : 'do'} not exist. ` +
      (group === undefined ? `Clone its repository to ${wanted}` : `Get it first: cd ${shellQuote(group)} && workler clone`),
  );
}

/** The Workler group above `dir` that `workler clone` gets it with: a `remote` line for it, or for a folder it is in. */
async function groupThatClones(dir: string): Promise<string | undefined> {
  for (let group = path.dirname(dir); group !== path.dirname(group); group = path.dirname(group)) {
    if (!(await pathExists(path.join(group, '.workler-group')))) continue;
    const text = await fs.readFile(path.join(group, '.workler'), 'utf8').catch(() => '');
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*remote\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s/.exec(line);
      const listed = match?.[1] ?? match?.[2] ?? match?.[3];
      if (listed !== undefined && isWithin(dir, path.join(group, listed))) return group;
    }
  }
  return undefined;
}
