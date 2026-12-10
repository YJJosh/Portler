import path from 'node:path';

/** The container engines Portler supports. Podman's CLI takes the same commands and flags as Docker's. */
export type ContainerEngine = 'docker' | 'podman';

/**
 * The command Portler runs for containers: `docker`, or what PORTLER_CONTAINER_ENGINE names (`podman`, or a path
 * to either). Throws for anything else, so a typo does not silently fall back to Docker.
 */
export function containerEngineCommand(): string {
  const value = process.env.PORTLER_CONTAINER_ENGINE?.trim() || 'docker';
  engineOf(value);
  // A relative path means the folder Portler was started in, also for a service that runs in another one.
  return value.includes('/') ? path.resolve(value) : value;
}

/** The engine command for a hint a user runs by hand, quoted for a shell. */
export function engineCommandHint(): string {
  const command = containerEngineCommand();
  return /^[A-Za-z0-9_/.-]+$/.test(command) ? command : `'${command.replaceAll("'", `'"'"'`)}'`;
}

export function containerEngine(): ContainerEngine {
  return engineOf(containerEngineCommand());
}

function engineOf(command: string): ContainerEngine {
  const name = path.basename(command);
  if (name === 'docker' || name === 'podman') return name;
  throw new Error(`PORTLER_CONTAINER_ENGINE must be "docker" or "podman" (or a path to one), got "${command}"`);
}

/**
 * `image` as the engine should be told it. Podman, unlike Docker, does not take a bare name (`redis:8`) to mean Docker
 * Hub, and by default refuses to ask which registry without a terminal, so for it a bare name gets Docker's
 * `docker.io/` (and `library/`). An image Portler builds is local and stays as named.
 */
export function engineImage(image: string, built = false): string {
  // A local image ID (`sha256:…`) names no repository.
  if (built || containerEngine() !== 'podman' || /^sha256:[0-9a-f]{64}$/.test(image)) return image;
  const slash = image.indexOf('/');
  const first = slash === -1 ? '' : image.slice(0, slash);
  if (first.includes('.') || first.includes(':') || first === 'localhost') return image;
  return `docker.io/${slash === -1 ? 'library/' : ''}${image}`;
}

/** PORTLER_SELINUX_RELABEL=1: bind mounts get `:z`, so SELinux lets containers use the files. */
export function selinuxRelabel(): boolean {
  const value = process.env.PORTLER_SELINUX_RELABEL?.trim();
  if (value === undefined || value === '' || value === '0') return false;
  if (value === '1') return true;
  throw new Error(`PORTLER_SELINUX_RELABEL must be 1 or 0, got "${value}"`);
}
