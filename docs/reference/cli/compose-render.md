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
  - pins each matching service's image to `images.<service>.ref` (`repository@sha256:…`) and drops its `build:` block;
  - labels each service that runs its pinned image with the release, so tools can tell which release runs (see [Release labels](#release-labels)).
- Refuses a service whose image Portler builds from `runtime:`, which Docker Compose cannot build: pin it with `--image <service>=<image>` or `--release`.
- With `--prod`, applies `prod:` overrides (`prod.services`, `prod.env`, `prod.command`, `prod.require`, `prod.setup`).
- With `--prod` or `--release`, Docker starts a crashed container again and its log is limited (see [Mapping](#mapping)). A render without them has neither.
- With service names, renders only those services and their dependencies.

## The deploy.json file

A minimal release manifest:

```json
{
  "schemaVersion": 1,
  "name": "todo",
  "version": "1.0.0",
  "source": { "commit": "2543223abcdef0" },
  "portler": { "path": "portler.yml", "sha256": "<sha256 of portler.yml>" },
  "images": {
    "api": {
      "repository": "registry.example/todo-api",
      "digest": "sha256:<64 hex digits>",
      "ref": "registry.example/todo-api@sha256:<64 hex digits>"
    }
  }
}
```

- `schemaVersion` (`1`), `name`, `portler` and `images` are required; `version` and `source` (`commit`, `repository`, `ref`, `kind`) are optional.
- `portler.sha256` is the lowercase SHA-256 of `portler.yml` (`sha256sum portler.yml`). Without it the file is read unchecked, with a warning. `portler.config` embeds the file's text instead of reading it from `portler.path`, and then needs `portler.sha256`. `portler.minVersion` is the oldest Portler that may render it.
- Each `images.<service>` has a `digest` (`sha256:` and 64 lowercase hex digits) and a `ref` that ends with `@<digest>`. An optional `repository` must be what `ref` has before the `@`.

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
| `deploy.json` `name`, `version`, `source.commit` | `portler.release.name`, `portler.release.version`, `portler.release.commit` labels on each service that runs its `images.<service>.ref` |
| `proxy.url` and other references to the proxy | An error: no Portler proxy runs next to a Compose file. Give the address under `prod.env` ([details](/guide/proxy#referencing-the-proxy)) |
| `proxy:` routes | Service labels on routed services (`portler.proxy.routes`, `portler.proxy.target_port`, plus optional `portler.proxy.port`, `portler.proxy.allowed_hosts`, `portler.proxy.trusted_proxies`) |
| `--prod` or `--release` | `restart: unless-stopped` and `logging:` with the `json-file` driver, `max-size: 10m` and `max-file: 3` on every service ([what Docker does and does not do](/guide/docker#what-docker-keeps-running-and-what-not)) |
| `setup:` steps | Omitted with a warning on stderr (Docker Compose cannot run host setup steps); no warning for the steps of a service built from `runtime:`, which run in its image build, nor for top-level `setup:` when one service is built from `runtime:` and the others run plain images ([details](/guide/docker)) |

## Release labels

With `--release`, each rendered service that runs the image `deploy.json` pins for it (`images.<service>.ref`) gets these labels, so `docker inspect`, a deploy script or a dashboard can tell which release a container runs:

| Label | From `deploy.json` | Allowed value |
| --- | --- | --- |
| `portler.release.name` | `name` | up to 128 letters, digits, spaces and `._@/+-`, starting with a letter or digit (after an optional `@`) and ending with one |
| `portler.release.version` | `version` | up to 128 letters, digits and `._+-`, starting with a letter or digit |
| `portler.release.commit` | `source.commit` | 7 to 64 hex digits, written in lowercase |

```bash
docker ps --filter label=portler.release.name=shop \
  --format '{{.Names}} {{.Label "portler.release.version"}} {{.Label "portler.release.commit"}}'
```

- A field that `deploy.json` leaves out gets no label. A value outside the allowed form gets none either, with a warning on stderr that names the field but not the value. `deploy.json` is untrusted input, and the allowed forms keep line breaks, `$` interpolation and URL credentials out of these labels.
- Only services that run the image `deploy.json` pins for them get the labels. A service whose image comes from `portler.yml`, or one whose image `--image` replaces, gets none. Volumes and networks never do.
- Docker Compose counts labels in a service's configuration, so `docker compose up` recreates a labelled container when its release labels change, even if its image did not: a database listed in `images` restarts with each new version or commit. Services without the labels, volumes and their data stay as they are. The first render that adds the labels recreates the labelled services once.
- The labels say which manifest the image came from. They are not proof of how it was built, and Portler does not use them to decide what it owns.

See [Rendering Docker Compose](/guide/docker#rendering-docker-compose) for examples and details on proxy labels, healthchecks, and setup steps.
