import { readFileSync } from 'node:fs';
import { standalone } from './standalone.ts';
import type { PortRange } from './types/index.ts';

// Read at runtime so --version cannot drift from package.json, which is one level
// up from src/ in dev and two from dist/src/ when published. Read as JSON, not
// required: the standalone bundle must contain no module loader (scripts/binary-bundle.ts).
function readPackageVersion(): string {
  const read = (relative: string) => (JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8')) as { version: string }).version;
  try {
    return read('../package.json');
  } catch {
    return read('../../package.json');
  }
}

export const VERSION: string = standalone?.version ?? readPackageVersion();

export const PACKAGE_NAME = 'portler';

export const DEFAULT_PORT_RANGE: PortRange = { start: 51000, end: 59999 };
/** How much of a container's output Docker keeps: this many files of this size. */
export const CONTAINER_LOG_OPTIONS = { 'max-size': '10m', 'max-file': '3' } as const;

export const DEFAULT_HEALTHCHECK_TIMEOUT_MS = 60_000;
export const DEFAULT_HEALTHCHECK_INTERVAL_MS = 500;

/** The proxy's name in assignments and state files; reserved as a service name when `proxy:` exists. */
export const PROXY_SERVICE_NAME = 'proxy';

/** The user and group (both named `app`) that images Portler builds from `runtime:` run as. Kubernetes needs the number. */
export const IMAGE_UID = 10001;
