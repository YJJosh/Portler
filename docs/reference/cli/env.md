# portler env

Print generated and resolved environment values.

```bash
portler env [service] [--prod] [--reveal] [--json]
portler env docker|k8s [service] [--prod] [--reveal] [--json]
```

`--prod` prints what `up --prod` hands the service: the production overrides applied, the deployment's values with their precedence (process env, then the `use_env` file, then config), and only the keys the service receives. Secret-looking values are masked unless `--reveal` is given: a name containing `SECRET`, `TOKEN`, `PASS`, `PWD`, `PRIVATE`, `CREDENTIAL`, `SALT` or `APIKEY`, or `KEY` or `CERT` as a word (`SIGNING_KEY`, `SSH_KEY`), and the password in a URL (or the token in `https://TOKEN@host`). An env entry's `secret:` decides over the name: `secret: true` hides any key, `secret: false` shows a secret-looking one when `portler.yml` gives the value, not when the deployment does. Port assignment is the same as `up`; `start` uses the platform's `PORT` instead.

The development view hides only what the config marks secret: keys with `secret: true` or `generate: true` (unless a value set over it says `secret: false`), values that read one through an [export](/reference/configuration#exports) (a `DATABASE_URL` built from `POSTGRES_PASSWORD`), and a value from your shell or a `use_env` file that is secret-looking or carries a URL password (`secret: false` does not unhide those; it only vouches for a value `portler.yml` gives). Other values print as they are, so the output can be sourced (`set -a; . ./env.out`): a value with spaces or shell characters is double-quoted with `$`, `` ` ``, `"` and `\` escaped (a line break stays a line break), so a POSIX shell reads it exactly as written and runs nothing in it. That makes it shell syntax, not a dotenv file: a dotenv reader such as `node --env-file` keeps the `\` before a `$`. A masked value sources as the literal `***`. `--reveal` shows everything.

A value that reads [another project](/guide/services#values-from-another-project) which does not run is left out, and a line on stderr says why.

Missing values are reported on stderr in both views: keys marked `required: true`, and under `--prod` the keys the deployment must supply (`prod.require`, blank `prod.env` entries, `required: prod`, `generate: true` without a `value`). `env` still prints, since this is how you find out what is missing.

## Behavior

- Without a service: prints the generated [`PORTLER_*` variables](/reference/environment) plus the resolved top-level `env:`.
- In a `portler.yml` without services ([a file without services](/reference/configuration#a-file-without-services)), only the view without a service exists.
- With a service: additionally layers the service's own `env:` and `port_env` values — everything the service would receive on top of your shell environment and `.env` files.
- With [`runtime:` entries](/guide/runtimes) on this machine, the variables a tool sets (`GOROOT`, `JAVA_HOME`, `GOTOOLCHAIN=local` when you set none, ...) show the tool's value, which replaces an `env:` one, as `run` and `up` give it. `PATH` is left out. A tool that is not installed yet is installed first; if that fails, a warning says so and the rest is still shown. In Docker or Kubernetes mode the image sets them.
- A `default:` entry shows the value from your shell or a `use_env` file when one of them sets the key, since that is what the service gets; so does an entry with no value (only `required`, `secret` or `description`).
- **A service that was started shows the environment of that launch.** `pids.json` records, per service, the run mode and whether it was started with `--prod`; while that entry exists (running, or stopped without `down`), `env <service>` resolves with them. A backend started by `portler up docker` shows its `docker.env` overrides and `port_env` as the declared container `port:`, not the local values, and one started with `--prod` shows the masked production view. A notice on stderr names the launch. A Kubernetes service without a port has no port-forward and so no entry, and a stopped entry from an earlier launch says nothing about a later `up k8s`. So when a service has no running entry and this checkout has rendered Kubernetes manifests (`.portler/k8s/` exists), `env` asks the cluster `up k8s` deployed to (not the active context, if you have switched since; see [Kubernetes mode](/guide/kubernetes#later-commands-use-the-context-up-k8s-deployed-to)), and a service whose Deployment is there gets the k8s view. If the cluster cannot be asked, a notice says so and the recorded launch, or the development view, is shown. Any other service with no entry, or one started by plain `up` without `--prod`, gets the development view as before, with no notice.
- **A typed mode or `--prod` wins over the record**, as it does for [`restart`](/reference/cli/restart): `env docker backend` shows the Docker-mode environment and `env --prod backend` the production one, and if that differs from how the service was started, the notice says so. There is no flag to go back to the development view of a service started with `--prod`; `down` it first. `--prod` does not combine with k8s mode, typed or recorded, since `up k8s` has no production mode. A typed mode is refused for a service that mode cannot run, or that depends on one it cannot run, with the same error `up docker` or `up k8s` gives (for example a service with no container config under `env k8s`); with no service named, every service is checked, as `up docker` and `up k8s` do.

An explicit `env k8s` also refuses UDP-only services, including dependencies, because `up k8s` cannot port-forward them. A `tcp+udp` service warns that only TCP would be forwarded; [`portler k8s render`](/reference/cli/k8s-render) can still render either transport.

`--json` prints the same keys and values as one JSON object (`{"PORT": "51235", ...}`), masked the same way; notices and missing-value reports stay on stderr.

Useful for debugging [references](/guide/services#service-references); in development the output can be sourced into other tooling.

Port assignments for running services are preserved when missing or stale state is refreshed, including Docker containers whose supervisor has exited or whose liveness cannot be checked. When neither `state.json` nor the global port registry still has a running service's port, it is read from `.portler/pids.json`.

## Example

```bash
$ portler env backend
DATABASE_URL="***"
PORT=51235
PORTLER_BACKEND_PORT=51235
PORTLER_BACKEND_URL=http://localhost:51235
...
PORTLER_SERVICE_NAMES="backend,frontend,postgres"
```

Keys are sorted by name. A value with other characters than letters, digits and `_ . / : @ -` is put in double quotes, so a shell can read the output.

`DATABASE_URL` reads the preset's `POSTGRES_PASSWORD` through an export, so it is masked; `portler env backend --reveal` prints `DATABASE_URL=postgres://postgres:postgres@localhost:51234/app`.
