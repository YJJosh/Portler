// Docker's image reference grammar (github.com/distribution/reference), and the container names Docker takes.

const DOMAIN_PART = '(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])';
const DOMAIN = `(?:${DOMAIN_PART}(?:\\.${DOMAIN_PART})*|\\[[0-9a-fA-F:]+\\])(?::[0-9]+)?`;
const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const TAG = '[\\w][\\w.-]{0,127}';
const DIGEST = '[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*:[0-9a-fA-F]{32,}';
const REFERENCE = new RegExp(`^(?:${DOMAIN}/)?${COMPONENT}(?:/${COMPONENT})*(?::${TAG})?(?:@${DIGEST})?$`);
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;

/** Throws unless `value` is an image reference Docker can pull or tag (`redis:8`, `ghcr.io/org/app@sha256:…`). */
export function assertImageReference(value: string, name: string): string {
  if (!REFERENCE.test(value)) {
    throw new Error(
      `${name} "${value}" is not a Docker image name: use lowercase letters, digits and . _ - separators, ` +
        'with an optional registry (registry.example.com:5000/), tag (:1.2) and digest (@sha256:...)',
    );
  }
  return value;
}

/** Throws unless `value` is a container name Docker takes. */
export function assertContainerName(value: string, name: string): string {
  if (!CONTAINER_NAME.test(value)) {
    throw new Error(`${name} "${value}" is not a Docker container name: use two or more characters: letters, digits, "_", "." or "-", starting with a letter or digit`);
  }
  return value;
}
