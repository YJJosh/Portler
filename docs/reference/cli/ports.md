# portler ports

Show the ports assigned to this project's services, also while nothing runs.

Use `ports` to know which port and URL a service gets, before `up` or in a script. To see what runs, use [`portler ps`](/reference/cli/ps) (`ps --all` for every project on this machine).

```bash
portler ports [--json]
```

Prints the `SERVICE / PORT / URL` table from the current assignments, including the [proxy](/guide/proxy) when configured. Only services that `portler.yml` still has are listed. A `udp` or `tcp+udp` port shows its [transport](/guide/ports#udp-ports), as in `19132/udp`. See [Ports](/guide/ports) for how assignment works.

`--json` prints `{"services": [{"name", "port", "transport", "url"}], "projectUrl": ...}`: `transport` is `tcp`, `udp` or `tcp+udp`, and `projectUrl` is the [proxy](/guide/proxy)'s URL, or `null` without one. Before anything assigned ports, `services` is empty, and the table view prints `no state yet. Run "portler up" or "portler env" first.` `up`, `env`, `setup`, `run` and a plain `k8s render` assign them.
