// Docker's image reference grammar (github.com/distribution/reference), and the container names Docker takes.

const DOMAIN_PART = '(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])';
// A registry only when the first part has a dot or a port, is IPv6, or is `localhost`, as Docker reads it: `Example/web`
// is a Docker Hub path, and uppercase there is refused.
const DOMAIN = `(?:${DOMAIN_PART}(?:\\.${DOMAIN_PART})+(?::[0-9]+)?|${DOMAIN_PART}:[0-9]+|localhost|\\[[0-9a-fA-F:]+\\](?::[0-9]+)?)`;
const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const TAG = '[\\w][\\w.-]{0,127}';
const DIGEST = '[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*:[0-9a-fA-F]{32,}';
const REFERENCE = new RegExp(`^(?:${DOMAIN}/)?${COMPONENT}(?:/${COMPONENT})*(?::${TAG})?(?:@${DIGEST})?$`);
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;

/** The hex length of the digests Docker checks (github.com/opencontainers/go-digest). */
const DIGEST_LENGTHS: Readonly<Record<string, number>> = { sha256: 64, sha384: 96, sha512: 128 };
/** The longest repository name (registry and path) Docker takes. */
const NAME_MAX = 255;

function validDigestAndLength(value: string): boolean {
  const [named, digest] = value.split('@') as [string, string | undefined];
  const tagAt = named.lastIndexOf(':');
  const repository = tagAt > named.lastIndexOf('/') ? named.slice(0, tagAt) : named;
  if (repository.length > NAME_MAX) return false;
  if (digest === undefined) return true;
  const [algorithm, hex] = digest.split(':') as [string, string];
  const length = DIGEST_LENGTHS[algorithm];
  return length === undefined || (hex.length === length && /^[0-9a-f]+$/.test(hex));
}

/** Throws unless `value` is an image reference Docker can pull or tag (`redis:8`, `ghcr.io/org/app@sha256:…`). */
export function assertImageReference(value: string, name: string): string {
  if (!REFERENCE.test(value) || !validDigestAndLength(value)) {
    throw new Error(
      `${name} "${value}" is not a Docker image name: use a path of lowercase letters, digits and . _ - separators, ` +
        'with an optional registry (registry.example.com:5000/), tag (:1.2) and digest (@sha256: and 64 hex digits)',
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
