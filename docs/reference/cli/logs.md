# portler logs

Show captured output of services started with `portler up -d`.

```bash
portler logs [service...] [-f|--follow] [--tail <n>]
```

## Behavior

- Local process output is captured to `.portler/logs/<service>.log` while the service runs detached; `logs` prints it, optionally filtered by service name.
- **Logs are limited.** The content of a log file that passes 10 MB moves to `.portler/logs/<service>.log.1` (replacing the one before) and the file starts empty, so a service keeps its newest 10 to 20 MB. `logs`, `--tail` and `-f` read both files. Portler looks every 5 seconds, so a service that writes very fast can pass the limit in between, and lines written in the moment of the move can be lost. The service never waits for this. A service that opens its output again by name without appending (`| tee /dev/stderr`) keeps writing at its old place, so its log shows gaps of empty bytes after a move.
- Docker services delegate to `docker logs` on the container, only when it is labelled with this project and this service. Docker keeps the newest 3 files of 10 MB ([details](/guide/docker#container-logs)).
- With a [proxy](/guide/proxy) configured, a detached proxy writes `.portler/logs/proxy.log`: `portler logs` includes it, and `proxy` is accepted as a name (`portler logs proxy`). Without a `proxy:` block, `proxy` names a service called `proxy`, if there is one.
- Services started with `portler up k8s` delegate to `kubectl logs` on their pods (every line, all containers), in the context and namespace `up k8s` deployed to, never to a `.portler/logs/` file an earlier local run left. A service without a port has no pid entry; `logs` asks the cluster whether it runs there. When that cluster cannot be asked, `logs` names the services `up k8s` deployed there instead of showing an older local log, and exits 3. With several replicas each line names its pod.
- `--tail <n>` starts at the last `n` lines of each service (`0` prints none, so with `-f` only new output shows). Without it, `logs` prints all of each log. For a log file it counts lines as `logs` prints them, except that a line longer than 64 KiB counts once. It is passed on to `docker logs`, and to `kubectl logs`, where it applies to each container of each pod.
- `-f` / `--follow` keeps streaming new output until you press `Ctrl+C`, or until the reader of a pipe stops (`logs -f | grep -m1 ready`): then `logs` exits 0 at the next line it writes. A followed log file is not tied to a running service: `logs -f` keeps waiting after `portler down`, and while the file is missing, and shows the next run's output when the service starts again. The same holds for a Docker service: when its container ends (`restart`, `down`, a crash), `logs -f` waits for the service's next run. A run that writes a log file (`up -d`, `restart`, also when the service now runs as a local process) is followed in that file from then on, from its first line, which also shows a container that exited before `logs` looked again. A run without one (`up docker` in the foreground) is followed in its container once it runs, and the same container started again (`docker restart`) from where it stopped. Once `logs -f` follows a file, it stays with files: a container you restart by hand after that, or a later foreground run, does not show; start `logs -f` again for those. If Docker cannot be asked meanwhile, `logs` warns once and keeps waiting.
- A named service that has no log yet (`portler logs backend` before its first `up -d`) is named on stderr. `logs` exits 1 when none of the named services has a log, and 0 when it could show one of them. Without names, `logs` says that no logs were found and exits 0.
- A log file `logs` cannot read (other than a missing one) is named on stderr, and `logs` exits 1.
- Output a service ends with a lone carriage return (`\r`, a progress bar redrawing its line) is printed as its own line, and a line longer than 64 KiB is printed in pieces.
- Captured log files are replaced on each restart and kept after `portler down`. File followers start reading the new run from the beginning, even if it has already reached the previous log's size between polls.

::: tip `-f` means `--follow` here
For `logs` — and only for `logs` — `-f` means `--follow`, matching `docker logs -f` and `kubectl logs -f`. Everywhere else in Portler, `-f` is short for `--file`.

To point `logs` at a specific config file, use the long form: `portler logs --file other.yml`.
:::

## Examples

```bash
portler logs                     # all services
portler logs backend             # one service
portler logs backend -f          # follow it
portler logs backend --tail 50   # its last 50 lines
portler logs -f --tail 0         # only new output, all services
portler logs proxy               # the reverse proxy's output
portler logs --file other.yml    # use a different portler.yml
```
