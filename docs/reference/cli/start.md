# portler start

Run one local service in the foreground for a deployment platform.

```bash
portler start [service] [--prod] [--drain-ms <ms>]
```

- Uses the service's `command` (or `prod.command` with `--prod`) in its `cwd`.
- Inherits stdin, stdout and stderr; forwards SIGINT, SIGTERM and SIGHUP (a closed terminal or SSH session) to the shell and its process group; under `nohup` too, since Node does not keep an inherited ignored SIGHUP, so run it from a service manager, not a terminal you close. Returns the child's exit code (or `128 + signal number` if the shell is terminated by a signal).
- Returns only when the whole process group has exited. After the shell exits, `start` waits up to `--drain-ms` milliseconds (default 10000) for whatever the shell left running (a server it `exec`'d that is draining on SIGTERM, a process it backgrounded), then kills what is still there and returns the shell's exit code. `--drain-ms` takes whole milliseconds up to 2147483647 (about 24.8 days); a larger value is refused. A platform that watches Portler's pid therefore sees the app finish, not the shell. If something is still there after that (a member that survived SIGKILL), `start` says so on stderr and returns anyway. On Linux a group that holds only zombies (left by a PID 1 that does not reap orphans) counts as exited, so `start` does not wait out `--drain-ms` for them; see [`portler down`](./down#zombies-under-a-pid-1-that-does-not-reap).
- Keep the server in the **foreground** (`exec node server.js`). A command that backgrounds or daemonizes is not supervised: `start` only waits for the group to empty, then returns. Like `setup`, the command has no controlling terminal (`/dev/tty`).
- With `--prod`, `prod.require` keys must be present and non-empty in what the deployment supplies, the platform environment or the `use_env` file; `start` fails before running the command otherwise. Values `start` sets itself do not count: with `require: [PORT]` and `port_env: PORT`, a platform that sets no `PORT` fails instead of getting the declared or a free port. A `PORT` in the `use_env` file does not count either: `start` fills its `port_env` names with the port it listens on, and only the platform's `PORT` chooses that port. A service left out by `prod.services` cannot be started.
- A key with [`generate: true`](/reference/configuration#generated-values) and no `value` must come from the deployment, with or without `--prod` and even with a `default`: each replica or restart would otherwise get its own value. This also holds for such a key of another service that an export reads (`${db.database_url}` reading the database's generated password): supply it under that name too.
- A value that reads [another project](/guide/services#values-from-another-project) must come from the deployment too, with or without `--prod`: `start` reads no other project.
- Writes **no state**, starts no dependencies or proxy, performs no setup, and does not start the service again when it ends: let the platform or [systemd](/guide/setup-and-production#keep-it-running-with-systemd) do that. Run `portler setup --prod` separately as the build step.
- If the service is omitted, selects the only local service with a command. Otherwise the error lists candidates. Docker services are rejected.

## Ports and environment

The service port is `PORT` from the environment, otherwise the declared `port`, otherwise a free ephemeral port when the service declares `port_env`. A service with none of `PORT`, `port`, or `port_env` gets no port. Invalid `PORT` values are errors. The chosen port is exposed through the service's `port_env` names; add `port_env: PORT` for apps that read it. Unlike `up`, there is no global registry and no preferred-port probing for declared/platform ports.

Existing process environment values win over `.env` and config values, including production overrides. This lets platform secrets and settings override local development defaults. Generated `PORTLER_*` values, `PORTLER_SERVICE_NAME` and the `port_env` names stay Portler's own: the platform's `PORT` selects the port, and those values are derived from that choice, so a stale `PORTLER_*` value in the shell cannot reach the service. Below that, a `use_env` file (a missing file is skipped, since deploys rarely ship it) wins over root env and service env, so a file placed on the server also beats the config's development defaults; production env is merged at each respective level. File and platform values are used as written; only config values are Portler expressions, and a config key the file or the platform supplies is not resolved at all.

A service with a [`runtime`](/guide/runtimes) runs with those tools first on `PATH`, ahead of the platform's `PATH`. A missing version is downloaded before the command starts, so the first `start` on a fresh server needs the network, or a pinned version already in `~/.portler/runtimes`. `GOROOT` for Go replaces a platform value; `GOTOOLCHAIN` is only set when the platform has none.

Service references resolve against **declared** ports/hosts, not saved development assignments. The selected service uses its chosen port when it has one (`PORT`, `port`, or `port_env`). An unresolved reference fails with the variable's name, unless that variable is already provided by the platform. Services without assigned ports cannot be reference targets (except `${self.name}`); a proxy reference must be replaced by a platform env value because `start` runs no proxy.

```yaml
services:
  api:
    cwd: apps/api
    command: npm run dev
    port: 4000
    port_env: PORT
    prod:
      command: node dist/server.js
```

```bash
PORT=8080 portler start api --prod
```

`--file <path>` selects another config. See [Setup & production](/guide/setup-and-production) for platform mapping.
