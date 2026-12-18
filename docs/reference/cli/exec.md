# portler exec

Run any command on this machine with the project's [`runtime:`](/guide/runtimes) tools first on `PATH`, like `mise exec`. `portler x` is short for it.

```bash
portler exec [--service <name>] [--file <path>] -- <command>...
portler x [--service <name>] -- <command>...
```

```yaml
runtime: node@24

services:
  worker:
    cwd: worker
    runtime: go@1.27
    command: go run ./cmd/worker
```

```bash
portler x -- node -v                   # v24, whatever the shell has
portler x -- npm test
portler x --service worker -- go build # the worker's Go
portler x -- sh -c 'node -v; npm -v'   # a shell line
portler x -- bash                      # a shell with the tools
```

## Behavior

- **Only the tools.** The command gets the top-level `runtime:` entries, or with `--service` that service's entries (the top-level ones with its own), first on `PATH`, and the variables those tools set (`GOROOT`, `JAVA_HOME`; see [What runs with the tools](/guide/runtimes#what-runs-with-the-tools)). Everything else is your shell's: no `env:`, no `use_env` files, no `PORTLER_*` variables, no ports. For a command that needs the service's env (`DATABASE_URL`), use [`portler run <service> -- <command>`](/reference/cli/run).
- **On this machine,** not in a container, also for a service that runs in one.
- **In the current folder.** The command runs where you are, also with `--service`.
- **From a subfolder.** Without `--file`, Portler uses the `portler.yml` (or `portler.yaml`) of the current folder or of the nearest folder above it, up to the root of the git checkout you are in (the folder with a `.git` folder or file). It does not look further up: a git worktree inside another checkout, or a project group's member repository, does not get the `portler.yml` of the folder it sits in. Outside a git checkout only the current folder counts, and the home folder and the folders above it never count. Otherwise pass `--file`, which is read from the current folder. Either way, a service's `cwd` and its [preset file](/guide/databases) paths are read from the folder that holds `portler.yml`. The other commands that read `portler.yml`, `run` too, only read the current folder's; in a subfolder of a git checkout their error names the one above.
- **Downloads.** A missing version is downloaded first, with `[portler] runtime:` lines on stderr. stdout is the command's.
- **[`portler.lock`](/guide/runtimes#locking-versions)** works as for every other command: with it, exactly the locked version runs. When an entry cannot be installed, or is not the locked one, the command does not run: Portler never falls back to the shell's tools.
- **No services.** A `portler.yml` with only a top-level `runtime:` (or `tasks:` or `setup:`) and no `services:` works ([a file without services](/reference/configuration#a-file-without-services)).
- **No `runtime:`.** When the project (or the service) has no entries, the command still runs, with the shell's `PATH`, and a note on stderr says so. So an agent can put `portler x --` in front of every command.
- **A service's own tools.** Without `--service`, when a service has entries of its own and the command seems to want them (it runs in that service's `cwd`, or its program has the name of one of those tools that the top level does not list, such as `go`), a note on stderr names the `--service` to pass. When the top level lists the same tool in another version (`go@1.27` at the top, `go@1.26` on a service whose `cwd` is the project folder), there is no note and the top-level version runs: pass `--service` yourself. Nothing else changes.
- **Exit code** is the command's. A usage mistake exits with 2, a missing `portler.yml` or a failed install with 1.
- **Terminal and signals** work as for [`portler run`](/reference/cli/run#behavior): with a terminal the command runs in the foreground and Ctrl-C goes to it; without one (a script, CI, an agent), it gets a process group of its own and SIGINT and SIGTERM reach every process in it.
- **Nothing else.** `exec` needs no Docker and no running service. It reads only the `runtime:` entries of `portler.yml` (and the [presets](/guide/databases) of its services), so a mistake elsewhere in the file does not stop it. It takes no lock and writes nothing to `.portler/`, so a long command does not block `up` or `down`.

`portler x -- bash` starts a shell with the tools, but a `.bashrc` that sets up nvm, asdf or mise can put its own versions first again. Each `portler x` resolves the tools when it starts; there is no shell hook that follows `cd`.

A `runtime:` entry puts the program its project publishes first on `PATH`, and a `mise:` entry can run install scripts. Use `exec` in checkouts whose code you would run anyway, as for `portler up`.
