import path from 'node:path';
import { loadBaseEnv } from '../config/index.ts';
import { buildGeneratedEnv, exportEnvReader, resolveEnvValue, serviceViewer } from '../env/index.ts';
import { runStreaming } from './exec.ts';
import type { Assignments, EnvMap, PortlerConfig, ServiceConfig } from '../types/index.ts';

function dockerBuildArgs(config: PortlerConfig, service: ServiceConfig, assignments: Assignments, baseEnv: EnvMap): string[] | undefined {
  const docker = service.docker;
  const build = docker?.build;
  if (!docker || !build) return undefined;

  const args = ['build', '-t', docker.image];

  if (build.dockerfile) {
    const dockerfilePath = path.isAbsolute(build.dockerfile)
      ? build.dockerfile
      : path.resolve(config.projectDir, build.context, build.dockerfile);
    args.push('-f', dockerfilePath);
  }
  if (build.target) args.push('--target', build.target);

  // Build args resolve as the image runs: in the cluster, with the same exports as its env.
  const resolveOptions = { config, viewer: serviceViewer(config, service), self: service.name,
    exportEnv: exportEnvReader(config, baseEnv, buildGeneratedEnv(assignments), assignments) };
  for (const [key, value] of Object.entries(build.args)) {
    args.push('--build-arg', `${key}=${resolveEnvValue(value, assignments, resolveOptions)}`);
  }

  args.push(path.resolve(config.projectDir, build.context));

  return args;
}

/** Returns the images built locally: the ones to load into the cluster. `loadedBaseEnv` saves reading the use_env files again. */
export async function buildServiceImages(
  config: PortlerConfig,
  selectedNames: string[],
  assignments: Assignments,
  signal?: AbortSignal,
  loadedBaseEnv?: EnvMap,
): Promise<string[]> {
  const builtImages: string[] = [];
  const baseEnv = loadedBaseEnv ?? (selectedNames.some((name) => config.services[name]?.docker?.build) ? await loadBaseEnv(config) : {});

  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    const args = dockerBuildArgs(config, service, assignments, baseEnv);
    if (!args) continue;

    process.stdout.write(`[portler] building image ${service.docker!.image} for ${serviceName}...\n`);
    // A generated build keeps env files out with <Dockerfile>.dockerignore, which only BuildKit reads: without
    // BuildKit the build fails instead of copying them in.
    const env = service.docker!.build!.generated ? { ...process.env, DOCKER_BUILDKIT: '1' } : undefined;
    await runStreaming('docker', args, serviceName, config.projectDir, signal, env);
    builtImages.push(service.docker!.image);
  }

  return builtImages;
}
