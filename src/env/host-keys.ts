// Env names that `sh`, the docker and podman command line tools and the loader of every program read for themselves.
// A value a Docker service's env gives one of them is meant for the container: a command on this machine that got it
// would look for `docker` in the container's PATH, or talk to the daemon the container's DOCKER_HOST names.

const HOST_ENV_NAMES: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'SSH_AUTH_SOCK',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REGISTRY_AUTH_FILE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_API_VERSION',
  'DOCKER_AUTH_CONFIG',
  'DOCKER_BUILDKIT',
  'DOCKER_DEFAULT_PLATFORM',
  'DOCKER_CUSTOM_HEADERS',
  'DOCKER_HIDE_LEGACY_COMMANDS',
  'CONTAINER_HOST',
  'CONTAINER_CONNECTION',
  'CONTAINER_SSHKEY',
  'CONTAINER_PASSPHRASE',
]);

// Whole families of the same tools. Not `DOCKER_` or `CONTAINER_` as such: an app's DOCKER_USERNAME or CONTAINER_NAME
// is a value its setup steps and healthcheck on this machine need.
const HOST_ENV_PREFIXES: readonly string[] = [
  'DOCKER_TLS', 'DOCKER_CONTENT_TRUST', 'DOCKER_CLI_', 'BUILDKIT_', 'BUILDX_', 'CONTAINER_TLS_', 'CONTAINERS_', 'PODMAN_', 'BUILDAH_', 'XDG_', 'DYLD_',
];

/** Whether commands on this machine keep their own value of `key` when a Docker service's env sets it for the container. */
export function isHostEnvKey(key: string): boolean {
  return HOST_ENV_NAMES.has(key) || HOST_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** What a command on this machine has without portler.yml: the shell and the use_env files, layered as buildServiceEnv does. */
export function hostOwnEnv(
  baseEnv: Readonly<Record<string, string>>,
  processEnv: Readonly<Record<string, string | undefined>>,
  deploymentPrecedence: boolean,
): Record<string, string | undefined> {
  return deploymentPrecedence ? { ...baseEnv, ...processEnv } : { ...processEnv, ...baseEnv };
}

/**
 * `env` for a command on this machine: every `keys` entry that is a host key gets the value `own` has, or none.
 * Returns a copy; `env` is not changed.
 */
export function withHostEnvKeys(env: Readonly<Record<string, string>>, keys: Iterable<string>, own: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const output = { ...env };
  for (const key of keys) {
    if (!isHostEnvKey(key) || !Object.hasOwn(output, key)) continue;
    const value = own[key];
    if (value === undefined) delete output[key];
    else output[key] = value;
  }
  return output;
}
