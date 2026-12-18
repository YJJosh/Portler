# Ports

Automatic port assignment is Portler's core feature. This page explains how a service gets its port and how to steer the process when you need to.

## How assignment works

Every service that declares a `port:` gets a port assigned when the stack starts. For each service, Portler picks the first free candidate in this order:

1. **The service's registry reservation** — the port it held the last time it ran, recorded in the global registry (`~/.portler/ports.json`).
2. **Its declared `port:`** — but only when `prefer_declared_port: true` is set (see below).
3. **Its previous assignment** from the project's `.portler/state.json`.
4. **A scan of the port range** (`51000`–`59999` by default). The scan starts at an offset derived from a hash of the project directory and service name, so each service has a stable "home" in the range and different projects spread out instead of contending for the same low ports.

Freeness is verified by temporarily binding the port on each of the service's transports (TCP by default; see [UDP ports](#udp-ports)). A service that binds `127.0.0.1` or `0.0.0.0` but whose URL says `localhost` (the default) also needs the port free on `::1` and the IPv6 wildcard: browsers, curl and Node try `localhost` there first, so a process listening on `[::1]:<port>` or `[::]:<port>` would get the service's requests. Each address is checked together with its family's wildcard (`0.0.0.0` or `::`), and a wildcard together with its loopback (`::` also with `0.0.0.0` and `127.0.0.1`, as it usually takes IPv4 too), because macOS lets a program bind `127.0.0.1` while another one holds `0.0.0.0` on the same port: a port another program holds on either counts as taken. On Linux the wildcard check also finds a port taken on any other address of that family, so such a port is skipped too. Services that are **currently running** keep their port verbatim — their port is busy precisely because they're listening on it.

The result: ports are **sticky**. Restarting a stack normally reproduces the same ports, and a stack that's already running is never disturbed.

## The declared port is a preference

```yaml
services:
  backend:
    command: npm run dev
    port: 4000
    port_env: PORT
```

`port: 4000` documents the service's conventional port, but Portler does not insist on it — if 4000 is busy (another project, another worktree), the backend simply gets a different free port. Your app must therefore read its port from the environment, which is what `port_env` is for: Portler sets `PORT` to the assigned port before starting the command.

`port_env` accepts one name or a list:

```yaml
port_env: [PORT, HTTP_PORT]
```

::: info Docker services
For Docker services, `port:` is the **internal container port** and `port_env` receives that internal port — Docker's `-p` mapping translates the assigned host port to it. From the host's perspective (URLs, references, `PORTLER_*_PORT`), the assigned host port is what counts.
:::

## Preferring the declared port

If you want a service to actually claim its declared port whenever it's free:

```yaml
prefer_declared_port: true    # top level: default for all services

services:
  backend:
    port: 4000
    prefer_declared_port: true   # or per service
```

With this set, the declared port is tried **before** the previous assignment, so the service returns to its declared home once that port frees up instead of sticking to a drifted port forever.

## The port range

```yaml
port_range:
  start: 51000
  end: 59999
```

`port_start` / `port_end` at the top level are accepted as a flat alternative. The default range is `51000`–`59999`.

Every port Portler picks comes from this range. After you narrow it, a stopped service moves to a port inside it at the next `up`, and a range with no free port is an error that says why each port could not be used: reserved by Portler, in use by another program, or not allowed for this user (on Linux only root may open a port below 1024). A `host` this machine does not have fails at once, before Portler looks at the range. A declared port with `prefer_declared_port` is your own choice, so it may lie outside the range. A service that is running keeps its port until it stops.

## The global registry

Assignments are recorded in `~/.portler/ports.json`, shared by all projects on the machine, so two Portler projects never hand out the same port even when started concurrently (a lock file serializes allocation). Entries are pruned automatically when their port is free again, the reservation is more than five minutes old, and the service is not running (a dev server restarting its listener keeps its port).

Related commands:

```bash
portler ports           # show this project's assigned ports, also while nothing runs
portler ps -a           # what runs in every project on this machine
portler down -a --yes   # stop it all, project by project, and release those ports
portler clean --ports   # release this project's reservations
portler clean --global  # stop what deleted projects left running, prune stale entries
```

## UDP ports

A port is TCP unless the service says otherwise. Game servers and other UDP apps set `transport`:

```yaml
services:
  bedrock:
    image: itzg/minecraft-bedrock-server
    port: 19132
    transport: udp      # UDP only
  satisfactory:
    image: wolveix/satisfactory-server
    port: 7777
    transport: tcp+udp  # the same port number on both
```

Portler then picks a port that is free for those protocols, records the reservation for them, and publishes a Docker container port with `/udp` (both for `tcp+udp`). Everything else about the port stays the same: `${bedrock.port}`, `port_env` and `PORTLER_*` variables. `portler ports` and `portler ps` show the port as `19132/udp` or `7777/tcp+udp`; the URL keeps the service's `protocol`, which is only the URL scheme.

UDP has no connection to probe, so a `udp` service gets no readiness check by default; give it a `command` [healthcheck](/reference/configuration#healthcheck) if something should wait for it. A `tcp` or plain `http` check on a UDP-only port is an error, and so is a [proxy](/guide/proxy) route to one: the proxy forwards HTTP over TCP. `portler up k8s` refuses a UDP-only service, because `kubectl port-forward` only carries TCP (a `tcp+udp` service is forwarded for TCP only); `portler k8s render` renders the right protocols.

## Hosts, URLs, and protocol

Three settings control how addresses are built, at the top level or per service:

```yaml
host: 127.0.0.1      # where services bind / where Portler probes
url_host: localhost  # what generated URLs use
protocol: http       # URL scheme
```

A generated URL is `<protocol>://<url_host>:<assigned port>`. The defaults suit almost everyone; change them for things like binding on all interfaces (`host: 0.0.0.0`) while keeping `localhost` URLs. To reach a stack from other machines, such as over Tailscale, use [`portler up --share`](/guide/sharing) instead: it keeps services on loopback and listens only on the shared address.
