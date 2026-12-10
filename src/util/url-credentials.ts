// `scheme://user:password@`; the user may be empty (`redis://:pw@host`). The password may hold `/`, but
// does not start as a port and path (`http://host:4873/@scope/pkg` has no password); `?` and `#` end the
// authority, so an `@` in a query is no login. An unencoded `@` in the password stays in it: as URL parsers
// do, the last `@` before the host ends it. A port before `,scheme://` is a list of URLs; `[` starts an IPv6 host.
const URL_PASSWORD =
  /\b([a-z][a-z0-9+.-]*:\/\/[^\s/@:?#[\]]*:)(?!\d+(?:[/?#]|,[a-z][a-z0-9+.-]*:\/\/))([^\s?#]+?)@(?=[^\s@/?#]*(?:[\s/?#]|$))/gi;
// A user part alone is how a token goes in an https URL (`https://ghp_x@github.com`).
const HTTP_TOKEN = /\b(https?:\/\/)([^\s/@:?#,;'"]+)@/gi;

/** The passwords and https user tokens written in URLs inside `value`. */
export function urlCredentials(value: string): string[] {
  return [...value.matchAll(URL_PASSWORD), ...value.matchAll(HTTP_TOKEN)].map((match) => match[2]!);
}

/** `value` with each URL password and https user token replaced by `***`. */
export function maskUrlCredentials(value: string): string {
  return value.replace(URL_PASSWORD, '$1***@').replace(HTTP_TOKEN, '$1***@');
}
