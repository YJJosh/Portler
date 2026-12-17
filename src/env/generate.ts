import { checkoutId } from '../config/naming.ts';
import { localUrl } from './resolve.ts';
import type { Assignments, EnvMap, PortlerConfig } from '../types/index.ts';

function upperSnake(input: string): string {
  return input
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

export function serviceEnvPrefix(serviceName: string): string {
  return `PORTLER_${upperSnake(serviceName)}`;
}

export const GENERATED_SERVICE_ENV_SUFFIXES = [
  '_PORT',
  '_URL',
  '_LOCAL_URL',
  '_HOST',
  '_URL_HOST',
  '_PROTOCOL',
  '_DESIRED_PORT',
  '_CONTAINER',
  '_IMAGE',
] as const;

/** PORTLER_* variables exposing every assigned port, URL, host and Docker metadata to services, and with `config`
 * PORTLER_CHECKOUT_ID. */
export function buildGeneratedEnv(assignments: Assignments, config?: Pick<PortlerConfig, 'projectDir' | 'name' | 'production' | 'releaseScope'>): EnvMap {
  const env: EnvMap = {};
  const serviceNames = Object.keys(assignments).sort();

  if (config) env.PORTLER_CHECKOUT_ID = checkoutId(config);
  env.PORTLER_SERVICE_NAMES = serviceNames.join(',');

  for (const serviceName of serviceNames) {
    const assignment = assignments[serviceName]!;
    const prefix = serviceEnvPrefix(serviceName);

    env[`${prefix}_PORT`] = String(assignment.port);
    env[`${prefix}_URL`] = assignment.url;
    if (assignment.localUrlHost !== undefined) env[`${prefix}_LOCAL_URL`] = localUrl(assignment);
    env[`${prefix}_HOST`] = assignment.host;
    env[`${prefix}_URL_HOST`] = assignment.urlHost;
    env[`${prefix}_PROTOCOL`] = assignment.protocol;

    if (assignment.desiredPort !== undefined) {
      env[`${prefix}_DESIRED_PORT`] = String(assignment.desiredPort);
    }

    if (assignment.containerName) {
      env[`${prefix}_CONTAINER`] = assignment.containerName;
    }

    if (assignment.image) {
      env[`${prefix}_IMAGE`] = assignment.image;
    }
  }

  return env;
}
