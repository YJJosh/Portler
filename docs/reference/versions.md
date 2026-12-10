# Versions and support

## Version numbers

Releases are numbered `major.minor.patch`. Before 1.0:

- A **minor** release (`0.6.0` → `0.7.0`) may change the `portler.yml` format, a command or its output in a way that breaks existing setups. Its [release notes](https://github.com/YJJosh/Portler/releases) list every such change and what to do about it.
- A **patch** release (`0.6.0` → `0.6.1`) only fixes problems.

From 1.0 on, a breaking change needs a new major version.

## Which versions get fixes

Only the newest release. Fixes, security fixes included, ship as a new release, not as a change to an older one. So stay current: [`portler update`](/reference/cli/update) for the standalone binary, `npm install -g portler@latest` for the npm package.

To install one exact version on every machine, for example in CI, use `PORTLER_VERSION` with the [install script](/guide/install#standalone-binary) or `npm install -g portler@<version>`.

## Security problems

Report them privately, as [SECURITY.md](https://github.com/YJJosh/Portler/blob/main/SECURITY.md) explains.
