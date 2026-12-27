# Proxy: one project URL

Add a top-level `proxy:` block to put every service behind a single URL. Portler starts an HTTP reverse proxy on a Portler-assigned port and prints one project URL — which also removes CORS pain, because the browser only ever talks to one origin.

```yaml
proxy:
  port: auto
  routes:
    /api: backend
    /: frontend
```

```text
$ portler up
SERVICE   PORT   URL
--------  -----  ----------------------
...
[portler] project url: http://localhost:52000
```

Requests to `http://localhost:52000/api/...` go to `backend`; everything else goes to `frontend`.

## How routing works

- The **longest matching prefix wins**, and matching respects path segment boundaries: `/api` matches `/api` and `/api/users`, but not `/apifoo`.
- The prefix is **not stripped** before forwarding, like most dev proxies: a request for `/api/users` reaches the backend as `/api/users`. Mount your routes under the same path the proxy uses.
- Routes can target local, Docker, and Kubernetes services alike — in Kubernetes mode the host proxy forwards to Portler's localhost port-forwards. A route must target a service that declares a `port`.

## Port

- `port: auto` (or omitting `port`) lets Portler pick a free port.
- A fixed number like `port: 8080` is tried first and used when free; if it is taken, the proxy gets another free port. (A service's own `port:` is only tried first with [`prefer_declared_port: true`](/guide/ports#preferring-the-declared-port).)

## Bind address

`proxy.host` overrides the proxy's **bind address only**. It defaults to the root `host`, just as before. It does not change service bind addresses, `url_host`, `protocol`, or the URLs Portler generates. For example, root `host: 127.0.0.1` plus `proxy.host: 0.0.0.0` exposes only the proxy while backends keep their loopback assignments. Local applications must still honor their configured bind address; Portler cannot prevent an application from listening on all interfaces itself.

## Headers and WebSockets

- The transport `Host` header is preserved and checked against the allowed-host policy below. Forwarded headers never bypass this check.
- By default **no peer is trusted**, not even loopback: incoming forwarding metadata is stripped. Portler sets `X-Forwarded-For` to the socket peer's IP, `X-Forwarded-Proto` to `http` (Portler's listener is plain HTTP), and `X-Forwarded-Host` to the checked request `Host` when present.
- WebSocket upgrades are proxied transparently, so dev-server HMR works through the project URL.
- When a routed service is down, the proxy answers `502 Bad Gateway` with a message naming the service. It forwards only while the process or container Portler started for the service still runs, so a program that later takes the port of a stopped service gets no requests.
- When `portler up api` or `portler restart api` starts a routed service on a new port (its old one was taken), a proxy that is already running follows it within a second.

## Lifecycle

The proxy follows the project lifecycle:

- `portler up` starts it (also with `--detach`),
- `portler down` stops it,
- `portler down proxy` stops just the proxy,
- a detached proxy (`up -d`, `restart`) stops by itself within about 10 s after its project no longer records it: the folder was deleted, moved or replaced (a removed worktree), or `.portler/` was removed. No `down` could find it any more; after moving a folder back, `portler restart` starts it again.

It shows up as `proxy` in `portler ports` and `portler ps`. When detached, its output goes to `.portler/logs/proxy.log`; read it with `portler logs proxy`.

## Referencing the proxy

The proxy's address is available to services as `PORTLER_PROXY_URL` / `PORTLER_PROXY_PORT`, or via references like `proxy.url`:

```yaml
services:
  backend:
    command: npm run dev
    port: 4000
    port_env: PORT
    env:
      PUBLIC_ORIGIN: proxy.url
    prod:
      env:
        PUBLIC_ORIGIN: https://app.example.com
```

Only `portler up` (in every mode) starts the proxy. A file from `compose render` or `k8s render --prod` and a service under `portler start` run without it, so there `proxy.url` stops with an error. Give the public address under `prod.env` as above and use `--prod`, or mark the key `required: prod` so the deployment supplies it.

::: warning
With a `proxy:` block present, `proxy` is a reserved name and cannot be used as a service name.
:::

## Allowed hosts (DNS-rebinding protection)

The proxy answers only for **loopback** `Host` headers: `localhost`, any `*.localhost` name, `127.0.0.0/8`, and `::1`. Anything else gets a `403`.

This is not paperwork — it closes a real hole. The proxy listens on a loopback port with no authentication, which is fine as long as only local clients reach it. But any web page you visit can make *your browser* send requests to `http://127.0.0.1:<port>`, and with a **DNS rebind** (an attacker's domain briefly resolving to `127.0.0.1`) the browser treats those responses as same-origin and lets the page read them — every service behind your proxy, including whatever your dev API returns. Browsers cannot forge the `Host` header, so pinning it to the names the proxy is legitimately reachable under makes the rebound request arrive as `Host: attacker.com` and be refused.

If you reach your project under another hostname (a `/etc/hosts` alias, a local TLS terminator, a `.test` domain), list it:

```yaml
proxy:
  port: auto
  allowed_hosts:
    - myapp.test
    - dev.myapp.internal
  routes:
    /api: backend
    /: frontend
```

The project's own `url_host` is always allowed automatically, and so are the shared addresses and MagicDNS name of a stack started with [`--share`](/guide/sharing). WebSocket upgrades are checked the same way — they are not covered by the same-origin policy, so an unchecked `Host` there would reopen the hole.

## Behind a TLS edge

Portler can be the app-level single endpoint behind a separate TLS-terminating edge. It does **not** terminate TLS, authenticate clients, or replace a firewall. Keep backend ports private, and restrict network access to the proxy to your edge where possible:

```yaml
host: 127.0.0.1                 # backend assignments stay private
proxy:
  host: 0.0.0.0                 # only the proxy listens on external interfaces
  port: 8080
  allowed_hosts: [app.example]
  trusted_proxies: [10.0.0.10]   # exact source IP Portler sees for your TLS edge
  routes:
    /api: backend
    /: frontend
services:
  backend:
    command: node api.js
    port: 4000
    port_env: PORT
  frontend:
    command: node web.js
    port: 3000
    port_env: PORT
```

Have the edge forward the public `Host: app.example`, and set `X-Forwarded-Proto: https`, `X-Forwarded-Host: app.example`, and a sanitized `X-Forwarded-For` IP chain. Configure applications to consume these headers **only from Portler**, not from arbitrary callers. For a same-machine edge, the proxy can stay bound to loopback; explicitly allowlist the edge's actual loopback source IP instead. A numeric proxy port is preferred, not guaranteed: if busy, Portler allocates another port. Check `portler ports` and point the edge at the assigned port.

**Trust boundary:** `proxy.trusted_proxies` is an array of exact IPv4/IPv6 addresses, default `[]`. There is no implicit loopback trust, hostname resolution, wildcard, subnet/CIDR, or hop-count trust. IPv6 spellings are normalized, and IPv4-mapped IPv6 socket peers (such as `::ffff:10.0.0.10`) match the corresponding IPv4 entry. Do not include clients, shared/uncontrolled proxies, or an address shared by untrusted callers through NAT. The allowlist trusts the immediate peer to report original metadata honestly; it does not authenticate that metadata itself.

::: warning Existing edge deployments
Incoming forwarding headers are no longer passed through by default. If an existing TLS edge relied on that behavior, sanitize its headers and explicitly configure `trusted_proxies` so applications continue seeing the original HTTPS scheme and hostname. Local development needs no trust entries.
:::

**The edge must remove or overwrite client-supplied forwarding headers before setting its own.** In a multi-edge deployment, each trusted hop must sanitize input from untrusted peers; never blindly append a caller-supplied chain. Portler validates syntax, not the truth of an IP, scheme, or hostname. A compromised or misconfigured allowlisted edge can still spoof valid metadata. Backends must not blindly treat the leftmost IP as authenticated, and should use a trust policy that matches the actual edge/Portler chain.

For both ordinary HTTP and WebSocket upgrades, Portler applies the same policy:

| Header | Accepted from an allowlisted peer | Ignored / fallback |
| --- | --- | --- |
| `X-Forwarded-Proto` | One lowercase `http` or `https` (keeps the original HTTPS origin across the plain-HTTP edge hop) | Lists, duplicates, or other values → `http` |
| `X-Forwarded-Host` | One valid hostname or IP authority (optional `:port`, bracketed IPv6) allowed by `allowed_hosts`, loopback, or `url_host` | URLs, userinfo, lists, duplicates, invalid ports, malformed or disallowed values → checked transport `Host` |
| `X-Forwarded-For` | Comma-separated plain IPv4/IPv6 literals (multiple header lines joined); Portler appends the socket peer IP | Any port, bracket, scope ID, quote, `unknown`, or other invalid entry discards the whole chain → socket peer IP only |
| `Forwarded`, `X-Real-IP`, other `X-Forwarded-*` | None — always stripped, even from trusted peers | Never parsed (including RFC `Forwarded`) or used to infer scheme; only the three headers above are rebuilt |

- Validation and fallback are independent for each supported header.
- The actual transport `Host` header must pass the allowed-host guard on its own, even when `X-Forwarded-Host` is valid. Malformed or repeated transport `Host` authorities are refused with `403`, not forwarded.
- Forwarding headers named in a request's hop-by-hop `Connection` header are not trusted. The single checked transport `Host` is still preserved even if a caller nominates it in `Connection`.
- Untrusted peers always get socket- and `Host`-derived metadata regardless of what they send; configuring `allowed_hosts` does **not** grant forwarding trust.
