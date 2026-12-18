# Versions and support

## Version numbers

Releases are numbered `major.minor.patch`. Before 1.0:

- A **minor** release (`0.6.0` → `0.7.0`) may change the `portler.yml` format, a command or its output in a way that breaks existing setups. Its [release notes](https://github.com/YJJosh/Portler/releases) list every such change and what to do about it.
- A **patch** release (`0.6.0` → `0.6.1`) only fixes problems.

From 1.0 on, a breaking change needs a new major version.

## Which versions get fixes

Only the newest release. Fixes, security fixes included, ship as a new release, not as a change to an older one. So stay current: [`portler update`](/reference/cli/update) for the standalone binary, `npm install -g portler@latest` for the npm package.

To install one exact version on every machine, for example in CI, use `PORTLER_VERSION` with the [install script](/guide/install#standalone-binary) or `npm install -g portler@<version>`.

## When a project needs another Portler

By default, a project does not say which Portler it needs. When `portler.yml`, a preset file, `portler.lock`, your user config or an admin policy holds something this Portler does not know (a key, a value from a fixed list, a preset, a `runtime` tool), the error says after it which Portler this is, that a newer one may know it, and how to update:

```text
[portler] error: unknown key "services.api.future_key"; allowed keys: build, command, ...
  You are on Portler 0.8.0; a newer release may support this. To update, run: portler update
  If it still fails on the newest Portler, open an issue at https://github.com/YJJosh/Portler/issues
```

After a close match (`did you mean "command"?`) it is one line, as a typo is the likelier cause. Portler asks no server for this; when its daily update check has already found a newer release, the line names it. Where an [admin policy](/guide/admin-policy) turns `portler update` off, the line says what the policy says in place of the command. For a mistake in the policy file itself, the standalone binary's line names the install script, as `portler update` does not run until the policy is fixed.

A project that only works with an older Portler, because a later one changed or removed something, can say so with [`version:`](/reference/configuration#version). Leave that key out unless you need it.

## Security problems

Report them privately, as [SECURITY.md](https://github.com/YJJosh/Portler/blob/main/SECURITY.md) explains.
