import { applyProduction, productionServices } from '../../config/production.ts';
import { applyImageOverrides, assertServiceCwd, configForRunMode, loadBaseEnv, loadConfig, resolveServiceCwd, type RunMode } from '../../config/index.ts';
import { buildServiceEnv, envRequirementProblems, hostResolveOptions, resolveEnvValue, shellCommandOf } from '../../env/index.ts';
import { readNeighbours, warnMissingNeighbour } from '../../neighbours/index.ts';
import { shellQuote } from '../../process/docker.ts';
import { readPids, serviceLiveness } from '../../process/index.ts';
import { runForeground, runShell } from '../../process/shell.ts';
import { withOwnerRuntime } from '../../runtime/index.ts';
import { buildProjectEnv } from '../../setup/index.ts';
import { withLifecycleLock } from '../../state/lock.ts';
import { didYouMean } from '../../util/suggest.ts';
import type { EnvMap, PortlerConfig } from '../../types/index.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { parseRunMode, recordedRunMode } from '../services.ts';
import { assertLaunchable, deployedInCluster, ensureAssignments, runningImagePins, upCommand } from './env.ts';
import { k8sForwardConfig } from './up-k8s.ts';

function listTasks(config: PortlerConfig): number {
  const tasks = Object.entries(config.tasks ?? {});
  if (tasks.length === 0) {
    const instead = Object.keys(config.services).length > 0 ? '"portler run <service> -- <command>"' : '"portler exec -- <command>"';
    process.stdout.write(`[portler] no tasks. Define them under "tasks:" in portler.yml, or run ${instead}.\n`);
    return 0;
  }
  const width = Math.max(...tasks.map(([name]) => name.length));
  for (const [name, task] of tasks) {
    const where = task.service ? ` (${task.service})` : '';
    process.stdout.write(`${name.padEnd(width)}  ${task.description ?? task.run}${where}\n`);
  }
  return 0;
}

/** Runs on this machine with a service's (or the project's) env, in the mode it last started
 * in. A task gets the words after `--` appended; a service runs just those words. */
export async function commandRun(args: ParsedArgs): Promise<number> {
  // The words after `--` are the command, not names.
  const named = args.passthrough ? args.positionals.slice(0, args.positionals.length - args.passthrough.length) : args.positionals;
  const { mode: requestedMode, requested } = parseRunMode(named);
  const modeExplicit = requested.length < named.length;
  const loadedConfig = await loadConfig(process.cwd(), args.file, { allowNoServices: true });
  if (requested.length === 0) {
    if (args.passthrough !== undefined) throw new UsageError('usage: portler run <task|service> [-- <command>...]');
    return listTasks(loadedConfig);
  }
  if (requested.length > 1) throw new UsageError(`run takes one task or service name; put the command after "--": portler run ${requested[0]} -- ${requested.slice(1).join(' ')}`);
  const name = requested[0]!;
  const task = loadedConfig.tasks?.[name];
  const serviceName = task ? task.service : name;
  if (!task && !loadedConfig.services[name]) {
    const known = [...Object.keys(loadedConfig.tasks ?? {}), ...Object.keys(loadedConfig.services)];
    const list = (names: string[]) => names.join(', ') || '(none)';
    throw new UsageError(
      `unknown task or service "${name}"${didYouMean(name, known)}. Tasks: ${list(Object.keys(loadedConfig.tasks ?? {}))}. Available services: ${list(Object.keys(loadedConfig.services))}.`,
    );
  }
  const extra = args.passthrough ?? [];
  if (!task && extra.length === 0) throw new UsageError(`"${name}" is a service: put the command to run after "--", e.g. portler run ${name} -- env`);

  const { runEnv, runtime, owner, project, cwd, command } = await withLifecycleLock(loadedConfig.projectDir, async () => {
    // Like `portler env`: a service is seen as it was last started, with its --prod and --image pins, unless a mode
    // or --prod is typed. A project task gets the development env unless --prod is typed, as `portler env` shows it.
    const recordedServices = (await readPids(loadedConfig.projectDir))?.services ?? {};
    const recorded = serviceName ? recordedServices[serviceName] : undefined;
    let recordedMode = recorded && recordedRunMode(configForRunMode(loadedConfig, 'local'), serviceName!, recorded);
    let recordedProd = recorded?.prod === true;
    // As in `env`: a Kubernetes service without a port is never recorded, so unless an entry still runs, ask the cluster.
    const recordRuns = recorded !== undefined && (await serviceLiveness(loadedConfig.projectDir, serviceName!, recorded)).status !== 'dead';
    if (serviceName && !recordRuns && !modeExplicit) {
      const inCluster = await deployedInCluster(loadedConfig, serviceName);
      if (inCluster) {
        recordedMode = 'k8s';
        recordedProd = false;
      }
      if (inCluster === undefined) {
        const used = recordedMode ? `the environment of its last "${upCommand(recordedMode, recordedProd)}" launch` : 'the local environment';
        process.stderr.write(
          `[portler] could not ask the cluster whether ${serviceName} runs there; using ${used} ("portler run k8s ${serviceName} -- ..." uses its Kubernetes one)\n`,
        );
      }
    }
    const mode: RunMode = modeExplicit ? requestedMode : recordedMode ?? 'local';
    const prod = args.prod === true || (mode !== 'k8s' && recordedProd);
    if (mode === 'k8s' && prod) {
      throw new UsageError(`--prod does not apply to k8s mode${modeExplicit ? '' : `, and ${serviceName} was started with "portler up k8s"`}`);
    }
    const modeConfig = configForRunMode(productionServices(loadedConfig, prod, serviceName ? [serviceName] : []), mode);
    const pins = await runningImagePins(loadedConfig, modeConfig, mode, recordedServices, recorded ? serviceName : undefined);
    const runConfig = applyProduction(applyImageOverrides(modeConfig, pins), prod);
    if (modeExplicit && serviceName) assertLaunchable(runConfig, [serviceName], mode);
    // Before ports are reserved; a missing cwd otherwise fails as "spawn /bin/sh ENOENT".
    if (serviceName && runConfig.services[serviceName]) assertServiceCwd(runConfig, runConfig.services[serviceName]!);
    const { assignments, generatedEnv } = await ensureAssignments(mode === 'k8s' ? k8sForwardConfig(runConfig) : runConfig);
    const baseEnv = await loadBaseEnv(runConfig, { allowMissing: prod });
    await readNeighbours(runConfig);
    // A missing value is reported, not fatal: the command may not need it.
    for (const problem of envRequirementProblems(runConfig, serviceName ? [serviceName] : [], baseEnv, { project: !serviceName })) {
      process.stderr.write(`[portler] warning: ${problem}\n`);
    }
    const service = serviceName ? runConfig.services[serviceName] : undefined;
    const runEnv: EnvMap = service
      ? buildServiceEnv(runConfig, service, baseEnv, generatedEnv, assignments, { viewer: 'host', onMissingValue: warnMissingNeighbour }).env
      : { ...buildProjectEnv(runConfig, baseEnv, assignments, generatedEnv, warnMissingNeighbour), ...generatedEnv };
    // A task's command takes references like a healthcheck command: `${db.container}`.
    const resolveOptions = hostResolveOptions(runConfig, service ?? null, baseEnv, generatedEnv, assignments);
    let line: string;
    let carried: EnvMap = {};
    try {
      const args = extra.map(shellQuote);
      const resolved = task ? shellCommandOf([resolveEnvValue(task.run, assignments, resolveOptions), ...args].join(' '), [task.run, ...args].join(' ')) : undefined;
      carried = resolved?.env ?? {};
      line = resolved?.command ?? args.join(' ');
    } catch (error) {
      throw new Error(`tasks.${name}.run: ${(error as Error).message}`);
    }
    return {
      runEnv: { ...runEnv, ...carried },
      runtime: service ? service.runtime : runConfig.runtime,
      owner: service ? `service "${service.name}"` : 'top-level runtime',
      project: runConfig,
      cwd: service ? resolveServiceCwd(runConfig, service) : runConfig.projectDir,
      command: line,
    };
  });
  // The lock covers only working out the env, so a psql session or a tool download does not block `up` or `down`.
  const env = await withOwnerRuntime(runEnv, runtime, owner, project);
  // With a TTY the command stays in Portler's process group to read the terminal (a signal to
  // Portler reaches only its shell); without one it gets its own group, so signals reach the tree.
  return process.stdin.isTTY ? runForeground(command, cwd, env) : runShell(command, cwd, env);
}
