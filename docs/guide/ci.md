# Portler in CI

The same `portler.yml` that starts the stack on a laptop can start it in a CI job, so tests run against the services they run against at home.

## A GitHub Actions job

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install Portler
        run: curl --proto '=https' --tlsv1.2 -fsSL https://github.com/YJJosh/Portler/releases/download/v0.8.0/install.sh | PORTLER_VERSION=0.8.0 sh
      - name: Cache the runtimes
        uses: actions/cache@v4
        with:
          path: ~/.portler/runtimes
          key: portler-runtimes-${{ runner.os }}-${{ hashFiles('portler.yml') }}
      - run: portler up -d
      - run: portler run test
      - name: Logs
        if: failure()
        run: portler logs
      - name: Stop
        if: always()
        run: portler down
```

- **Pin the version** in the install URL and `PORTLER_VERSION` (or use `npm install -g portler@<version>`), so a new release does not change a build. The install script checks the download against the release's `SHA256SUMS`; see [Install](/guide/install).
- **The new release notice** stays off in CI (`CI` is set), so it never adds output.
- **Runtimes** (`runtime: node@24`) download into `~/.portler/runtimes` on first use. Cache that folder, or send the downloads to a mirror inside your network with [mirror rules](/guide/mirrors#mirrors) (`PORTLER_URL_REPLACEMENTS`, or the user config).
- **Ports** are picked from free ones as on a laptop, so jobs that share a machine do not collide.
- **`portler down`** in an `always()` step stops what the job started, also after a failure. A throwaway runner does not need it, a reused one does.

## Docker in CI

Docker services and `up docker` need a container engine on the runner. GitHub's Ubuntu runners have Docker; its macOS runners do not.

Portler checks that a service is ready and lets you open it on `localhost`. With a Docker daemon on another machine (`DOCKER_HOST=tcp://…`, as some docker-in-docker setups use), the published ports are on that machine, so those checks fail. Run the job where the daemon runs, or on a runner with its own Docker. See [Container engines](/guide/container-engines) for Podman.

## Checks and machine-readable output

- [`portler lock --check`](/reference/cli/lock) fails the job when `portler.lock` no longer covers the `runtime` entries of `portler.yml`.
- [`portler check`](/reference/cli/check) fails the job when a runtime or database version has a known vulnerability or has reached its end of life. It asks OSV.dev and endoflife.date, so the runner needs to reach them.
- Commands print errors on stderr and exit with a non-zero code; see the [CLI reference](/reference/cli/) for each command.
