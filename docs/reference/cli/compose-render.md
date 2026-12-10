# portler compose render

Generate a plain, deterministic Docker Compose file from `portler.yml` or a `deploy.json` release manifest, and print it to stdout.

```bash
portler compose render [service...] [--prod] [--release <path>] [--file <path>] [--image <service>=<image>] [--volume-set <name>]
```

## Behavior

- Prints a Docker Compose YAML file to stdout without writing `.portler/` state, allocating host ports, or touching Docker.
- Unless it renders with `--prod` for a project that sets `name:`, or from a `--release`, the output names this checkout (its absolute path in the `portler.project` label, its directory hash in volume names), so it fits this machine only. `--prod` without `name:` warns about it when the file has an `@name` volume: rendered from another folder, it names other volumes, which start empty.
- Reads no host environment variables (including `PORTLER_VOLUME_SET`), `.env` files, or `~/.portler/secrets/`.
- With `--release <path>`, reads a Cloudler-style `deploy.json` release manifest:
  - verifies `portler.sha256` against the embedded `portler.config` (or the raw bytes of the external `portler.yml` when no config is embedded) and fails closed on mismatch;
  - rejects file-path `use:` presets inside embedded configs, and inside an external `portler.yml` that `portler.sha256` verifies, so all config inputs stay covered by the hash (built-in presets still work);
  - reads an external `portler.yml` from `portler.path` when it names a file inside the current folder (also after following links), and from `./portler.yml` otherwise;
  - withholds secret-looking names and literal URL passwords as `${KEY:?required}`, as `--prod` does;
  - checks `portler.minVersion` against the running Portler version;
  - pins each matching service's image to `images.<service>.ref` (`repository@sha256:…`) and drops its `build:` block.
- With `--prod`, applies `prod:` overrides (`prod.services`, `prod.env`, `prod.command`, `prod.require`, `prod.setup`).
- With service names, renders only those services and their dependencies.

## Options

| Flag | Description |
| --- | --- |
| `--prod` | Apply `prod:` overrides and production env requirements |
| `--release <path>` | Read a `deploy.json` release manifest (cannot be combined with `--file` when the manifest embeds `portler.config`) |
| `-f, --file <path>` | Use a specific `portler.yml` file |
| `--image <service>=<image>` | Pin a service's image instead of building it (repeatable; overrides `deploy.json` if both are given) |
| `--volume-set <name>` | Render `@name` managed volumes using their `<name>--<set>` variants (host `PORTLER_VOLUME_SET` is ignored) |

## Mapping

| `portler.yml` / `deploy.json` | Compose output |
| --- | --- |
| `services.*.image` | `image:` (digest-pinned `repository@sha256:…` when `--release` lists the service) |
| `port`, `transport` | `expose:` with fixed container ports (no host ports published; the server, reverse proxy, or user chooses host ports) |
| `port_env` | `environment:` keys set to the fixed container port |
| `env`, `docker.env`, `prod.env` | `environment:` with code-point-sorted keys; literal `$` escaped as `$$`; `default:` as `${KEY:-default}`; required deployment keys as `${KEY:?required}`. Portler-generated host `PORTLER_*` vars are omitted |
| `secret: true`, `generate: true` | Rendered as `${KEY:?required}` (or `${KEY}` for optional entries without a value) — values are never printed. Under `--prod` and `--release`, a [secret-looking name](/reference/cli/env) (`DB_PASSWORD`, `TOKEN_TTL`) and a literal URL password or https token are withheld as `${KEY:?required}` too, unless the entry says `secret: false` |
| `depends_on` | `depends_on:` (`service_healthy` for `ready` when the target renders a healthcheck, else `service_started`) |
| `healthcheck` | `command` healthchecks (with `docker exec ${self.container}` unwrapped) and `none` (`disable: true`) render to `healthcheck:`; host-side `http` and `tcp` checks are omitted with a stderr warning |
| `@name` managed volumes | Named Compose volumes with project-scoped `name:` (`portler-<name>--<volume>` under `--prod`/`--release`) and `portler.*` labels; plain named volumes preserve their literal engine `name:` with `external: true` so `docker compose down -v` never deletes them |
| `proxy:` routes | Service labels on routed services (`portler.proxy.routes`, `portler.proxy.target_port`, plus optional `portler.proxy.port`, `portler.proxy.allowed_hosts`, `portler.proxy.trusted_proxies`) |
| `setup:` steps | Omitted with a warning on stderr (Docker Compose cannot run host setup steps) |

See [Rendering Docker Compose](/guide/docker#rendering-docker-compose) for examples and details on proxy labels, healthchecks, and setup steps.
