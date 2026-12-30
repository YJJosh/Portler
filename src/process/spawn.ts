import { spawn } from 'node:child_process';
import type { ChildProcess, StdioOptions } from 'node:child_process';
import { closeSync } from 'node:fs';
import { resolveServiceCwd } from '../config/index.ts';
import { shareForwardSpec, shareWrapperSpawn } from '../share/command.ts';
import { hostOwnEnv } from '../env/index.ts';
import { dockerHostEnv, dockerShellCommand, dockerShellEnv, type OwnEnv } from './docker.ts';
import { limitServiceLog, openServiceLog, prefixStream } from './logs.ts';
import type { Assignments, EnvMap, PortlerConfig, ServiceAssignment, ServiceConfig } from '../types/index.ts';

function serviceCommandFor(
  config: PortlerConfig,
  service: ServiceConfig,
  env: EnvMap,
  explicitEnvKeys: ReadonlySet<string>,
  assignment: ServiceAssignment | undefined,
  own: OwnEnv,
): string {
  if (service.docker) return dockerShellCommand(config, service, env, explicitEnvKeys, assignment, own);
  if (!service.command) throw new Error(`service "${service.name}" has no command`);
  return service.command;
}

/** Spawns in its own process group; streams prefixed logs (`attachLogs`) or writes `logFilePath`. */
export function spawnService(
  config: PortlerConfig,
  service: ServiceConfig,
  env: EnvMap,
  explicitEnvKeys: ReadonlySet<string>,
  assignment: ServiceAssignment | undefined,
  assignments: Assignments,
  attachLogs: boolean,
  logFilePath?: string,
  // Lets build-arg exports keep use_env values.
  baseEnv: EnvMap = {},
): ChildProcess {
  const forward = shareForwardSpec(config, service, assignment);
  const own = hostOwnEnv(baseEnv, process.env, config.production === true);
  const command = serviceCommandFor(config, service, env, explicitEnvKeys, assignment, own);
  const buildEnv = service.docker ? dockerShellEnv(config, service, assignments, baseEnv) : {};
  const clash = Object.keys(buildEnv).find((key) => explicitEnvKeys.has(key));
  if (clash) throw new Error(`service "${service.name}": env key ${clash} is the name Portler hands a build arg to docker under; rename it`);
  const shellEnv = { ...(service.docker ? dockerHostEnv(service, env, explicitEnvKeys, own) : env), ...buildEnv };
  const cwd = resolveServiceCwd(config, service);

  // The child inherits the fd, so capture keeps working after Portler exits.
  let logFd: number | undefined;
  if (!attachLogs && logFilePath) {
    logFd = openServiceLog(logFilePath);
  }

  // Its own process group, so stopServices can signal -pid and reach the shell's grandchildren; foreground mode needs it too.
  const stdio: StdioOptions = attachLogs ? ['ignore', 'pipe', 'pipe'] : ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'];
  const wrapper = forward ? shareWrapperSpawn(forward, command, shellEnv) : undefined;
  const child = wrapper
    ? spawn(wrapper.file, wrapper.args, { cwd, env: wrapper.env, detached: true, stdio })
    : spawn(command, { cwd, env: shellEnv, shell: true, detached: true, stdio });

  if (logFd !== undefined) {
    if (child.pid !== undefined) limitServiceLog(child.pid, logFilePath!, logFd);
    closeSync(logFd);
  }

  if (attachLogs) {
    if (child.stdout) prefixStream(service.name, child.stdout, process.stdout);
    if (child.stderr) prefixStream(service.name, child.stderr, process.stderr);
  }

  child.on('error', (error) => {
    process.stderr.write(`[${service.name}] failed to start: ${error.message}\n`);
  });

  if (assignment) {
    process.stdout.write(`[portler] ${service.name}: ${assignment.url} (pid ${child.pid ?? 'unknown'})\n`);
  } else {
    // A Docker service is reported started once its container runs (startPhase).
    process.stdout.write(`[portler] ${service.name}: ${service.docker ? 'starting' : 'started'} (pid ${child.pid ?? 'unknown'})\n`);
  }

  return child;
}
