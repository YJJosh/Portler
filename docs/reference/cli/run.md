# portler run

Run a task, or any command, on this machine with a service's environment.

```bash
portler run                                  # list the tasks
portler run [docker|k8s] <task> [--prod] [-- <args>...]
portler run [docker|k8s] <service> [--prod] -- <command>...
```

```yaml
tasks:
  psql: docker exec -it ${db.container} psql -U postgres app
  migrate:
    run: pnpm db:migrate
    service: api
    description: Apply database migrations
```

```bash
portler run migrate
portler run migrate -- --dry-run             # "pnpm db:migrate --dry-run"
portler run api -- pnpm prisma studio
portler run api -- sh -c 'echo $DATABASE_URL'
```

## Behavior

- **A task** runs its `run` command through the shell. [References](/guide/services#service-references) in it resolve first, as in a healthcheck command (`${db.container}`, `${db.address}`), and the words after `--` are appended, each quoted. With `service:` the command gets that service's env and runs in its `cwd`; without it, the project's env and the generated [`PORTLER_*` variables](/reference/environment), in the project root.
- **A service** runs the words after `--` with that service's env, in its `cwd`. The command is required.
- **The project folder.** Run it in the folder that holds `portler.yml`, as the other project commands too; only [`exec`](/reference/cli/exec#behavior) looks in the folders above. In a subfolder of a git checkout, the error names the `portler.yml` above and the folder to run it in (not when `ps`, `down` or `clean` go by the subfolder's own `.portler/`, or with `--release`). With `--file`, the current folder is still the project folder (its `.portler/` state), so `--file ../portler.yml` from a subfolder is another project, not this one.
- **Runtimes.** The command runs with the [`runtime`](/guide/runtimes) tools of its service (for a task without `service:`, the top-level entries) first on `PATH`. A missing version is downloaded first, with a `[portler] runtime:` line on stderr; stdout stays the command's.
- **Seen from this machine.** The command runs here, not in the service's container, so `${db.address}` is `localhost:<port>` even for a service that runs in a container. The rest of the env is what the service gets: its `env:`, `docker.env` in Docker mode, `default:` entries, your shell and the `use_env` files. One exception for a service that runs in a container: `PATH`, `HOME`, `DOCKER_HOST` and [the other names the docker command reads itself](/guide/docker#names-the-docker-command-reads-itself) keep this machine's value.
- **The run mode** is the one the service was last started in, as for [`portler env`](/reference/cli/env): after `portler up docker` its `docker.env` applies, after `--prod` its production env, and an `--image` pin gives `PORTLER_<SERVICE>_IMAGE`. A typed `docker` or `k8s`, or `--prod`, wins over the record, and is refused for a service that mode cannot run, or that depends on one it cannot run, as in `portler env`. `k8s` and `--prod` do not go together (exit 2). A task without a service gets the development env unless you pass `--prod`, as `portler env` shows it: for a task such as `docker exec ${db.container} …` against a stack started with `--prod`, pass `--prod`. Under `k8s` the addresses go through the port-forwards that `up k8s` keeps open.
- **Ports.** A service that is not running gets its port assignment like `portler env`; nothing is started. Start the database first if the command needs it.
- **Missing values** marked `required: true` (or required under `--prod`) are printed as a warning, not an error: the command may not need them. So is a value from [another project](/guide/services#values-from-another-project) that does not run; its key is left out.
- **Exit code** is the command's. The command runs in the foreground with this terminal, so interactive programs such as `psql` work; Ctrl-C goes to the command, and Portler waits for it to exit.
- **Signals:** with a terminal, the command shares Portler's process group (that is how it can read from the terminal), so a SIGTERM sent to Portler alone reaches only the command's shell. A task with [references](/reference/configuration#service-references) runs under `eval` (so its command line holds no resolved value), and its shell stays the command's parent: a signal to Portler alone stops that shell but not the command, while Ctrl-C or a closed terminal still reach it. Without a terminal (a script, CI, a supervisor), the command gets a process group of its own and SIGINT and SIGTERM reach every process in it, including ones it started in the background.
- `portler run` does not hold the project lock while the command runs, so a long session does not block `up` or `down`.
- **Without services.** A `portler.yml` with no `services:` works when it has `tasks:`, a top-level `runtime:` or `setup:` ([a file without services](/reference/configuration#a-file-without-services)): its tasks run as tasks without `service:`, and `run <service>` finds no service to name.
- For only the tools, without the service's env, in the current folder: [`portler exec`](/reference/cli/exec).

Task names cannot be a service name, `docker` or `k8s`. See [tasks](/reference/configuration#tasks).
