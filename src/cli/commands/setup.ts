import { assertServiceCwd, configForRunMode, loadBaseEnv, loadConfig } from '../../config/index.ts';
import { applyProduction, productionServices } from '../../config/production.ts';
import { assertEnvRequirements, buildServiceEnv, hostResolveOptions } from '../../env/index.ts';
import { buildProjectEnv, pruneSetupReceipts, runSetupStep, setupCommands, setupModeKey, type SetupReferences } from '../../setup/index.ts';
import { readNeighbours, warnMissingNeighbour } from '../../neighbours/index.ts';
import { withOwnerRuntime } from '../../runtime/index.ts';
import { withLifecycleLock } from '../../state/lock.ts';
import type { EnvMap } from '../../types/index.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { expandAndOrderServices, parseRunMode, validateDockerMode } from '../services.ts';
import { ensureAssignments } from './env.ts';

export async function commandSetup(args: ParsedArgs): Promise<number> {
  const { mode, requested } = parseRunMode(args.positionals);
  if (mode === 'k8s') throw new UsageError('setup does not support k8s mode; run setup on the host before building images');
  const rawConfig = productionServices(await loadConfig(process.cwd(), args.file, { volumeSet: args.volumeSet, allowNoServices: true }), args.prod, requested);
  const config = applyProduction(configForRunMode(rawConfig, mode), args.prod);
  const names = expandAndOrderServices(config, requested);
  if (mode === 'docker') validateDockerMode(config, names);
  // Check every selected cwd, also of services without steps, so a missing one fails
  // before any project step has side effects, as in `up`.
  for (const name of names) assertServiceCwd(config, config.services[name]!);
  return withLifecycleLock(config.projectDir, async () => {
    const { assignments, generatedEnv } = await ensureAssignments(config);
    // Setup often creates the env file on a fresh checkout, so a missing one is allowed
    // here in every mode. `up` in development still requires it.
    const baseEnv = await loadBaseEnv(config, { allowMissing: true });
    assertEnvRequirements(config, names, baseEnv);
    // A fresh group of projects runs setup before any of them runs, and most steps need no address.
    await readNeighbours(config);
    // Only build the project view for project steps: it rejects `self.*` in shared env.
    const projectEnv = config.setup?.length ? buildProjectEnv(config, baseEnv, assignments, generatedEnv, warnMissingNeighbour) : {};
    // Setup steps run on this machine, also for a container service, so they get its env as
    // seen from here: `${db.address}` is the database's port on this machine, not its alias.
    const serviceEnvs = new Map<string, EnvMap>();
    // What each service itself gets, as `up` checks it: a container's own PATH or DOCKER_HOST is not in the env of its setup steps.
    const requiredEnvs = new Map<string, EnvMap>();
    for (const name of names) {
      const service = config.services[name]!;
      serviceEnvs.set(name, buildServiceEnv(config, service, baseEnv, generatedEnv, assignments, { viewer: 'host', onMissingValue: warnMissingNeighbour }).env);
      requiredEnvs.set(name, service.docker ? buildServiceEnv(config, service, baseEnv, generatedEnv, assignments, { onMissingValue: warnMissingNeighbour }).env : serviceEnvs.get(name)!);
    }
    // Check the resolved values too, before any setup step runs.
    assertEnvRequirements(config, names, baseEnv, { projectEnv, envs: requiredEnvs });
    // An image built from `runtime` runs the service's setup steps in its build, which `up` does.
    const hostNames = names.filter((name) => {
      const service = config.services[name]!;
      if (!service.docker?.fromRuntime) return true;
      if (service.setup?.length) process.stdout.write(`[portler] setup service:${name}: runs in the image build of "portler up${mode === 'local' ? '' : ` ${mode}`}"\n`);
      return false;
    });
    const references = (name: string | null): SetupReferences => ({
      assignments,
      options: hostResolveOptions(config, name === null ? null : config.services[name]!, baseEnv, generatedEnv, assignments),
    });
    // A reference typo in any step fails before the first step runs.
    setupCommands(config, null, references(null));
    for (const name of hostNames) setupCommands(config, config.services[name]!, references(name));
    const projectSetupEnv = config.setup?.length ? await withOwnerRuntime(projectEnv, config.runtime, 'top-level setup', config) : projectEnv;
    for (const name of hostNames) {
      const service = config.services[name]!;
      if (service.setup?.length) serviceEnvs.set(name, await withOwnerRuntime(serviceEnvs.get(name)!, service.runtime, `service "${name}"`, config));
    }
    const setupMode = setupModeKey(config, mode, args.prod);
    await pruneSetupReceipts(config, setupMode);
    await runSetupStep(config, null, projectSetupEnv, setupMode, true, undefined, references(null));
    for (const name of hostNames) {
      await runSetupStep(config, config.services[name]!, serviceEnvs.get(name)!, setupMode, true, undefined, references(name));
    }
    return 0;
  });
}
