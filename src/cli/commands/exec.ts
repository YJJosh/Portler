import path from 'node:path';
import { findConfigFile, findRuntimeProject, loadRuntimeConfig, type RuntimeProject } from '../../config/index.ts';
import { runtimeToolName } from '../../config/runtime.ts';
import { shellQuote } from '../../process/docker.ts';
import { runForeground, runShell } from '../../process/shell.ts';
import { withOwnerRuntime } from '../../runtime/index.ts';
import { findTool } from '../../runtime/tools.ts';
import { didYouMean } from '../../util/suggest.ts';
import { printable } from '../../util/terminal.ts';
import { isWithin } from '../../util/fs.ts';
import type { EnvMap } from '../../types/index.ts';
import { UsageError, type ParsedArgs } from '../args.ts';

const USAGE = 'usage: portler exec [--service <name>] -- <command>...';

// The names an entry's programs likely have: `node`, `cargo` (rust), `bunx` (bun), `jq` (mise:jq), `cli` (github:cli/cli).
function programNames(entry: string): Set<string> {
  const name = runtimeToolName(entry);
  const tool = findTool(name);
  const files = [...(tool?.bins ?? []), ...Object.keys(tool?.links ?? {})];
  return new Set([name.split(/[:/]/).pop()!, ...files.map((file) => path.basename(file))]);
}

/** Services with entries of their own that this command likely wants: it runs in the service's `cwd`, or its
 * program is one of those tools and the top level has no entry for that tool. */
function serviceHints(project: RuntimeProject, cwd: string, program: string): string[] {
  const shared = new Set(project.runtime ?? []);
  const topTools = new Set((project.runtime ?? []).map(runtimeToolName));
  const hints: string[] = [];
  for (const [name, service] of Object.entries(project.services)) {
    const own = (service.runtime ?? []).filter((entry) => !shared.has(entry));
    if (own.length === 0) continue;
    const inServiceFolder = service.cwd !== project.projectDir && isWithin(cwd, service.cwd);
    const missingTool = own.some((entry) => !topTools.has(runtimeToolName(entry)) && programNames(entry).has(program));
    if (!inServiceFolder && !missingTool) continue;
    hints.push(`service "${name}" has ${own.join(', ')} of its own: "portler exec --service ${shellQuote(name)} -- ..." runs with it`);
  }
  return hints;
}

/** Runs a command in the current folder with the project's (or one service's) `runtime:` tools first on PATH, and
 * nothing else of the project: no env, ports, `.portler/` state or lock. */
export async function commandExec(args: ParsedArgs): Promise<number> {
  const command = args.passthrough ?? [];
  const named = args.positionals.slice(0, args.positionals.length - command.length);
  if (named.length > 0) {
    const fix = args.passthrough === undefined
      ? `portler exec -- ${named.map(shellQuote).join(' ')}`
      : named.length === 1 && !named[0]!.includes('@') ? `for a service's runtime: portler exec --service ${shellQuote(named[0]!)} -- ...` : USAGE;
    throw new UsageError(`exec takes its command after "--": ${fix}`);
  }
  if (command.length === 0) throw new UsageError(USAGE);
  const cwd = process.cwd();
  const filePath = args.file === undefined ? await findRuntimeProject(cwd) : await findConfigFile(cwd, args.file);
  // Preset files and a service's cwd are relative to portler.yml's folder, wherever exec runs.
  const project = await loadRuntimeConfig(filePath, path.dirname(filePath), args.service);
  const service = args.service === undefined ? undefined : project.services[args.service];
  if (args.service !== undefined && !service) {
    const known = project.serviceNames;
    throw new Error(`unknown service "${args.service}"${didYouMean(args.service, known)}. Services: ${known.join(', ') || '(none)'}.`);
  }
  const entries = service ? service.runtime : project.runtime;
  const owner = args.service === undefined ? 'top-level runtime' : `service "${args.service}"`;
  if (!entries?.length) process.stderr.write(`[portler] ${printable(args.service === undefined ? 'the project' : owner)} has no "runtime:" entries in ${printable(filePath)}; the command runs with this shell's PATH\n`);
  if (!service) {
    // A program given by its path (./go) is not one of the tools.
    const program = command[0]!.includes('/') ? '' : command[0]!;
    for (const hint of serviceHints(project, cwd, program)) process.stderr.write(`[portler] ${printable(hint)}\n`);
  }
  const env = await withOwnerRuntime(process.env as EnvMap, entries, owner, project);
  // `exec` makes the shell run the program from PATH, never a builtin or keyword of the same name (printf, if).
  const line = `exec ${command.map(shellQuote).join(' ')}`;
  // As in `portler run`: with a TTY the command stays in Portler's process group to read the terminal, and a signal
  // to Portler is passed to it (the shell `exec`s it); without one it gets its own group, so signals reach the tree.
  return process.stdin.isTTY ? runForeground(line, cwd, env) : runShell(line, cwd, env);
}
