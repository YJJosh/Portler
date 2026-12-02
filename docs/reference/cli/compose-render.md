# portler compose render

Generate a plain, deterministic Docker Compose file from `portler.yml` or a `deploy.json` release manifest, and print it to stdout.

```bash
portler compose render [service...] [--prod] [--release <path>] [--file <path>] [--image <service>=<image>] [--volume-set <name>]
```

## Behavior

- Prints a Docker Compose YAML file to stdout without writing `.portler/` state, allocating host ports, or touching Docker.
- With `--release <path>`, reads a Cloudler-style `deploy.json` release manifest:
  - verifies `portler.sha256` against the embedded `portler.config` (or the external `portler.yml` when no config is embedded) and fails closed on mismatch;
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
| `--volume-set <name>` | Render `@name` managed volumes using their `<name>--<set>` variants |

## Mapping

| `portler.yml` / `deploy.json` | Compose output |
| --- | --- |
| `services.*.image` | `image:` (digest-pinned `repository@sha256:…` when `--release` lists the service) |
| `port`, `transport` | `expose:` with fixed container ports (no host ports published; the server, reverse proxy, or user chooses host ports) |
| `port_env` | `environment:` keys set to the fixed container port |
| `env`, `docker.env`, `prod.env` | `environment:` with sorted keys; literal `$` escaped as `$$`; `default:` as `${KEY:-default}`; required keys as `${KEY:?required}` |
| `secret: true`, `generate: true` | Rendered as `${KEY}` (or `${KEY:?required}` when required) — values are never printed, and host env / `.env` / `~/.portler/secrets/` are never read |
| `depends_on` | `depends_on:` (`service_healthy` for `ready` when the target renders a healthcheck, else `service_started`) |
| `healthcheck` | `healthcheck:` (`http`, `tcp`, `command` with `docker exec ${self.container}` unwrapped, `none` as `disable: true`) |
| `@name` managed volumes | Named Compose volumes with project-scoped `name:` (`portler-<name>--<volume>` under `--prod`/`--release`) and `portler.*` labels |
| `proxy:` routes | Service labels on routed services (`portler.proxy.routes`, `portler.proxy.target_port`, plus optional `portler.proxy.port`, `portler.proxy.allowed_hosts`, `portler.proxy.trusted_proxies`) |
| `setup:` steps | Omitted with a warning on stderr (Docker Compose cannot run host setup steps) |

See [Rendering Docker Compose](/guide/docker#rendering-docker-compose) for examples and details on proxy labels, healthchecks, and setup steps.
