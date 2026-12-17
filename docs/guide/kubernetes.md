# Kubernetes mode

`portler up k8s` runs the whole project in a **local** Kubernetes cluster.

```bash
portler up k8s          # build, load, apply, port-forward
portler down k8s        # delete workloads, stop port-forwards (keeps volumes)
portler down k8s --volumes  # also delete the namespace and its PVCs
portler k8s render      # only generate and print the manifests
```

## Local clusters only

Portler **refuses to run against a kubectl context it does not recognize as local**. `up k8s` applies manifests and `down k8s` deletes resources — doing either against a staging or production cluster just because it happened to be the active context is not a recoverable mistake.

Recognized: **kind** (`kind-*`), **k3d** (`k3d-*`), **minikube**, **Docker Desktop**, **Rancher Desktop**, **OrbStack**, and **colima**.

Anything else fails with a message telling you to switch context. If you genuinely have a local cluster under an unusual context name, allow that exact name:

```bash
PORTLER_ALLOW_K8S_CONTEXT=my-lab-cluster portler up k8s
```

The override must name the exact context, so a stale `export` cannot silently authorize whatever context is active later.

Portler also pins `--context` on every `kubectl` call it makes, so switching contexts while a command is running cannot redirect an apply or a delete to another cluster.

### Later commands use the context `up k8s` deployed to

`up k8s` records the context it deploys to, and the services it deploys, in `.portler/k8s-context.json`. Switching contexts afterwards does not move the project: [`env`](/reference/cli/env) asks that cluster whether a service runs there, and [`down k8s`](/reference/cli/down) deletes there, after the same local-cluster checks as an active context gets. A full `down k8s` clears the record. So does an `up k8s` that stops everything it started (a failed start, Ctrl-C, or the end of a foreground run), unless an earlier `up k8s` recorded the same context. With no record both use the active context, as for a stack started by an older Portler. When that cluster cannot be asked, [`ps`](/reference/cli/ps) lists the recorded services as unknown and exits 3.

A project runs in one cluster at a time. While it still has Deployments in the recorded cluster and namespace (including those of a service since removed from `portler.yml`, or in a namespace `k8s_namespace` no longer names), `up k8s` in another context refuses: `portler down k8s` them there first, or switch back. It also refuses when it cannot ask that cluster; if the cluster is gone for good, `portler clean` forgets it along with the rest of `.portler/`. The record also names the kubeconfig `up k8s` read (`KUBECONFIG`, or `~/.kube/config`). A recorded context that is no longer in that kubeconfig can never be reached through it again, so `up k8s` replaces it and `down k8s` forgets it, with a warning that nothing was deleted there.
When a command reads another kubeconfig, even one with an identically named context, that name may refer to a different cluster: `env` says it could not ask the cluster, and `up k8s` and `down k8s` refuse and name the `KUBECONFIG` to run them with.

### The endpoint is checked too, not just the name

A context name is a convention, not a fact: anything can be *named* `minikube`, and `kubectl config rename-context` takes two seconds. So Portler resolves the context's **API server endpoint** and checks that as well. Both gates must pass, and the endpoint gate **fails closed**.

Accepted on its own: an endpoint that is plainly **on this machine** — a loopback address (`127.0.0.1`, `::1`, `0.0.0.0`) or a host alias a local runtime publishes (`kubernetes.docker.internal`, `host.docker.internal`, `host.lima.internal`, `host.orb.internal`). That covers kind, k3d, colima, Docker Desktop, Rancher Desktop and OrbStack out of the box.

Everything else must be authorized explicitly, by naming the exact API server URL:

```bash
PORTLER_ALLOW_K8S_ENDPOINT=https://192.168.49.2:8443 portler up k8s
```

| Endpoint | Portler |
| -------- | ------- |
| Loopback / local runtime alias | Runs. |
| **Private / LAN** (`10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `100.64/10`, IPv6 ULA/link-local) | **Refuses** unless `PORTLER_ALLOW_K8S_ENDPOINT` names it exactly. |
| Routable address or DNS name (`https://….eks.amazonaws.com`) | **Refuses** unless `PORTLER_ALLOW_K8S_ENDPOINT` names it exactly. |
| Unreadable, unparseable, or empty | **Refuses.** No override. |

::: warning minikube needs the override
minikube's API server usually lives on its VM at `https://192.168.49.2:8443`, which is a **private** address — and "private" means "not routable from the internet", not "on your machine". The cluster on the office LAN and the one at the far end of a VPN are private addresses too, and Portler cannot tell them apart from your VM. Since `up k8s` applies manifests and `down k8s` deletes namespaces, it makes you say which one you mean:

```bash
kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}'   # read the exact URL
export PORTLER_ALLOW_K8S_ENDPOINT=https://192.168.49.2:8443                # then authorize it
```

(A `minikube --driver=docker` cluster that publishes its API server on `127.0.0.1` needs nothing.)
:::

An endpoint Portler **cannot read** (kubectl reports no server, or an unparseable one) is refused outright, with no override: the override names an exact URL, and there is none to name. A tool that deletes namespaces does not get to proceed against a cluster it cannot identify on the strength of a context *name*.

## What `up k8s` does

1. **Builds Docker images** for services with a `build` config (same resolution as `up docker`: the service's `docker:` key wins over top-level `image`/`build`).
2. **Resolves and validates the cluster** from the active kubectl context and [records it](#later-commands-use-the-context-up-k8s-deployed-to), then loads locally built images into it (`kind load docker-image` / `k3d image import` / `minikube image load`; Docker Desktop, Rancher Desktop, OrbStack and colima share the host Docker daemon). No registry push is needed. Registry images like `postgres:16-alpine` are pulled by the cluster itself.
3. **Generates manifests** into `.portler/k8s/`: a Namespace, plus per service a Deployment, a Service (when the service has a `port`), a PersistentVolumeClaim for each [`@name` volume](/guide/volumes) (or one for `k8s.volume`), and a Secret `<service>-env` (when an env value is secret). A preset database such as `use: postgres@18` keeps its data across pod restarts and `down k8s`. Pods mount no service account token and get no service link variables. `down k8s` deletes the Secret with the rest. A changed secret value changes the pod template's `portler.dev/env-checksum` annotation, so the pods start again with it. The annotation is keyed with a value kept on this machine (`env-checksum.key` next to the [generated values](/reference/configuration#env-entries)), so it tells nobody who can read Deployments anything about the values; the same stack applied from another machine restarts those pods once.
4. **Applies one dependency level at a time**: a service's manifests are not applied until every dependency's pods have rolled out, stayed stable (ready with no new restarts for a few seconds), and answered through their port-forward — mirroring local and Docker startup ordering.
5. **Port-forwards each in-cluster Service** to its Portler-assigned localhost port, so generated URLs and env values keep working exactly like local and Docker modes. The supervisor re-establishes the forward when a pod restart kills it (capped backoff, a few retries) and keeps running after `up k8s -d` exits. Before reporting the stack up, Portler re-probes every forwarded port over TCP and fails loudly if one refuses connections.

A foreground `up k8s` shows each pod's output, prefixed with its service, like a local foreground `up`, and stays until Ctrl+C, also when no selected service has a port. When a pod restarts it follows the new one. When its pods keep failing or are gone (scaled to zero), it says so once and checks again less often, up to every 16 seconds. On Ctrl+C it deletes what this run deployed. A service is already running when its port-forward runs, or, for a service without a port, when its Deployment exists; `up k8s` refuses it like `up` refuses a running local service. A Deployment that existed before the run (a service whose port-forward was gone) is applied again but never deleted by this run, not even when startup fails.

### Services without a port

A service without a `port` gets a Deployment but no Service and no port-forward, so `.portler/pids.json` has no entry for it. `ps`, `env`, `run` and `logs` ask the cluster `up k8s` deployed to whether it runs there: `ps` lists it as `running (cluster)`.

### Logs

`portler logs` reads a Kubernetes service's pods with `kubectl logs` (all their output, every container; `--follow` with `-f`), in the context and namespace `up k8s` deployed to. A pod that restarts ends a `logs -f`; run it again.

## Namespace ownership

Everything lives in a project-scoped namespace (`portler-<project>-<hash>`, override with a top-level `k8s_namespace:`), labelled `app.kubernetes.io/managed-by=portler` and `portler.dev/project=<digest>`.

The `portler.dev/project` value is a **SHA-256 digest of the project directory** (truncated to 128 bits). It is what authorizes a delete, so it must not collide: under the short 32-bit hash Portler 0.1.x used, two project paths that collided would each have seen the other's namespace and Deployments as its own — and a 32-bit collision is brute-forceable in seconds.

::: warning Kubernetes mode: 0.1.x resources are not adopted
The ownership label changed value in 0.2.0, so resources deployed by a 0.1.x Portler are **not recognized as this project's**. `up k8s` and `down k8s` will refuse to touch that namespace (it reads as foreign) rather than adopt it.

Kubernetes mode was beta in 0.1.x and there is no in-place migration. Clean up the old namespace once, by hand:

```bash
kubectl get namespace -l app.kubernetes.io/managed-by=portler   # find it
kubectl delete namespace <the-old-portler-namespace>            # deletes its PVCs too
```

Then run `portler up k8s` again: the namespace is recreated with the new label, and nothing else changes. Back up any data in a PVC you care about first — deleting the namespace destroys it.
:::

**Portler only ever touches a namespace it created.** If the namespace already exists without those labels, both `up k8s` and `down k8s` fail rather than adopting it. This is what stops `k8s_namespace: default` (or a shared team namespace) from turning `portler down k8s` into a cluster-wide deletion of other people's workloads.

The namespace is **created** (`kubectl create`), never applied. `kubectl apply` would *adopt* a namespace that appeared between the ownership check and the apply — stamping Portler's labels onto someone else's namespace, and thereby authorizing a later `down k8s --volumes` to delete it. `create` fails with `AlreadyExists` instead; Portler then re-reads the namespace and continues only if it really is this project's. For the same reason the namespace manifest is not part of the manifest set `up k8s` applies (it is still written to `.portler/k8s/` and printed by `portler k8s render`, for you to read).

A namespace whose ownership Portler **cannot read** — the API server is unreachable, or you lack permission to `get namespaces` — is not treated as absent. `up k8s` and `down k8s` both fail with that error rather than assuming an empty cluster and creating or deleting on a guess. A failed delete is reported as a failure too: `down k8s` exits non-zero instead of printing a warning and releasing the ports as if the workloads were gone.

Deletes are scoped by the project label too — even a partial `portler down k8s api` selects on the project, not just on `app=api`, so it cannot match another project's identically-named Deployment.

::: warning Your data survives `down k8s`
`portler down k8s` deletes Deployments and Services but **keeps PersistentVolumeClaims and the namespace**, so a database's data survives a down/up cycle.

Pass `--volumes` to delete the namespace and everything in it, including the PVCs:

```bash
portler down k8s --volumes    # destroys stored data
```
:::

When `--volumes` is used, `down k8s` waits (up to 60s) for the namespace to finish terminating, and a later `up k8s` waits out a still-terminating namespace instead of failing.

## Restarting

There is no `portler restart k8s`. A Kubernetes restart has to re-apply manifests and re-establish port-forwards, which `restart` does not do — run `portler down k8s` followed by `portler up k8s`.

## Per-service `k8s:` options

```yaml
services:
  postgres:
    image: postgres:16-alpine
    port: 5432
    env:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
      POSTGRES_DB: app
    k8s:
      volume:
        size: 1Gi
        mount_path: /var/lib/postgresql/data

  api:
    docker:
      build:
        context: .
        dockerfile: apps/api/Dockerfile
    port: 4000
    port_env: PORT
    depends_on:
      - postgres
    k8s:
      replicas: 1
      env:
        DATABASE_URL: postgres://app:app@postgres:5432/app
```

| Option | Meaning |
| --- | --- |
| `replicas` | Deployment replica count (default `1`); `portler logs` prefixes each line with its pod when there are several |
| `env` | Env overrides for in-cluster consumption; layered over the service's Docker-mode env |
| `volume` | Creates a PVC `<service>-data` of the given `size`, mounted whole at `mount_path` (default: the first Docker volume's path, else `/data`). An `@name` volume at that path uses it instead of its own PVC |

- **`env`**: inside the cluster, services reach each other through Kubernetes DNS service names (`postgres:5432`), just like Docker network aliases in Docker mode. Host-facing URLs (`backend.url`, generated `PORTLER_*`) keep using the port-forwarded localhost ports. Deployment manifests include only env-file/config/generated keys Portler composed; inherited host `PORTLER_*` controls, paths, secrets, and internal package-manager defaults are not serialized.
- **`volume`**: `mount_path` defaults to the container path of the first Docker volume, or `/data`. A plain string is shorthand for the size: `volume: 1Gi`.
- **`@name` volumes**: each becomes a 1Gi `ReadWriteOnce` PVC named like the Docker volume, without a [volume set](/guide/volumes), unless it sits at or under the `k8s.volume` path, where it stays in that PVC. It is mounted with `subPath`, and the Deployment uses the `Recreate` strategy. A new PVC starts empty: unlike Docker, files the image has at that path are not copied in, and `up k8s` warns about it. These are not mounted, with a warning: a volume of a service with more than one replica, and a PVC that two services, two volume names or a `k8s.volume` would share (a PVC belongs to one service). Bind mounts and plain Docker volume names are not mounted, with a warning.
- **Security**: an image built from `runtime:` runs as user 10001 with the Pod Security "restricted" settings: not root, no privilege escalation, no capabilities, default seccomp. Other images run as they are, since most official database images start as root. For a real cluster, [`k8s render`](/reference/cli/k8s-render#security-settings) takes resources and these settings as flags.
- `k8s: true` is shorthand for the defaults (`replicas: 1`, no overrides).

## Ports and readiness

As with Docker services, `port:` is the internal container port; the in-cluster Service exposes it and Portler forwards a dynamic localhost port to it. `replicas` must be at least `1`: Portler's `up` lifecycle waits for a stable pod and cannot establish a port-forward to a scaled-to-zero Deployment.

When a top-level [`proxy:`](/guide/proxy) is configured, it runs as a host process after the port-forwards are ready and routes to those forwarded ports, so the project URL and `PORTLER_PROXY_*` variables work in Kubernetes mode too.

A service with `transport: udp` renders its container port and Service port as UDP (`tcp+udp` renders both, named `tcp` and `udp`). `up k8s` refuses a UDP-only service, since `kubectl port-forward` only carries TCP, and forwards only the TCP half of a `tcp+udp` service.

`docker.command` becomes the container's `args`, so it replaces the image's `CMD` and keeps its `ENTRYPOINT`, as in Docker mode and `k8s render --prod`.

Local Kubernetes mode (`up k8s`, and `portler k8s render` without `--prod` or `--release`) writes **no `readinessProbe`**, for any kind of healthcheck. `up k8s` waits for the Deployment rollout instead, then runs `http` and `tcp` healthchecks itself from this machine through the port-forward, as in local mode, plus a TCP check of each forward. A service without a `port` has no port-forward, so its healthcheck does not run there. An `http` healthcheck with a `url` of its own checks that URL as written, which reaches the pod only when it points at the forwarded port. `command` healthchecks are **ignored** there (they usually shell into Docker containers). [`k8s render --prod` and `--release`](#rendering-production-release-manifests) turn `http`, `tcp` and `command` healthchecks into a `readinessProbe`, except one that cannot work inside the pod (a URL that is not the pod's own, a secret in it, a `docker exec` into another container, or `accept` codes outside 200–399): for that one they print a warning and write no probe.

## Rendering production & release manifests

To deploy a Portler app or a Cloudler-style `deploy.json` release onto a remote Kubernetes cluster (for example through `kubectl apply -f -` or GitOps), pass `--prod` or `--release` to `portler k8s render`:

```bash
portler k8s render --prod --release deploy.json \
  --pvc-size website=1Gi \
  --ingress-host app.example.com \
  --tls-secret app-tls > manifests.yaml
```

Unlike bare `portler k8s render` (which previews local `up k8s` manifests and writes `.portler/k8s/`), `--prod` and `--release` run a **pure, deterministic stdout renderer**:

- **Verified release input:** `--release` verifies `portler.sha256` when present (failing closed on mismatch and warning when an external config omits `portler.sha256`), checks `portler.minVersion`, rejects file-path `use:` presets inside embedded or hash-verified configs, and pins service images to `images.<service>.ref`. Services with unpinned `build:` or no explicit `image:` fail closed (use `--release` or `--image`).
- **Dedicated namespace, no `Namespace` or `Secret` objects:** Portler expects one app per dedicated namespace, omits `metadata.namespace` unless you pass `--namespace <name>`, ignores `k8s_namespace:` from embedded releases, and never emits `kind: Namespace` or `kind: Secret` (so applying or deleting the file cannot adopt or delete your Namespace or Secret). Note that rendered manifests **do** include `PersistentVolumeClaim` objects for `@name` and `k8s.volume` storage — running `kubectl delete -f` deletes those PVCs and may delete their backing storage under a `Delete` reclaim policy.
- **Secrets via `secretKeyRef`:** entries marked `secret: true` or `generate: true`, secret-named keys (unless `secret: false`), required production keys, secret-tainted exports (such as `DATABASE_URL: ${db.database_url}`), and literal URL passwords render as `valueFrom.secretKeyRef` pointing at `--secret <name>`. If any service needs a secret and `--secret` is omitted, rendering fails closed and lists the required keys; when `--secret` is passed, Portler prints the required key list to stderr.
- **Storage & PVCs:** each `@name` managed volume needs an explicit size via `--pvc-size <name>=<size>` (or an unambiguous single-volume `k8s.volume.size`; `k8s.volume.mount_path` is ignored when `@name` volumes are declared). When no `@name` volumes are declared, `k8s.volume` defaults its mount path to the first Docker volume's mount path (or `/data`) and backs that path. PVCs use `ReadWriteOnce`, mount with `subPath` (avoiding ext4 `lost+found` errors in Postgres), and force `strategy: Recreate` with `replicas: 1`. Plain named volumes reference an existing PVC (`claimName`, validated as a Kubernetes resource name with a warning); bind mounts are rejected (no `hostPath`). Unlike Docker named volumes, a fresh Kubernetes PVC mounts **empty** without copying files from the image, so Portler warns on every `@name` mount.
- **Ingress (`proxy:`):** `proxy.routes` become a `networking.k8s.io/v1` `Ingress` (`pathType: Prefix`, longest prefix first) only when `--ingress-host <fqdn>` is passed (with optional `--ingress-class` and `--tls-secret`). Partial service renders that omit a routed target fail closed so `/` cannot swallow omitted prefixes.
- **Commands, probes, `depends_on`, and `setup:`:** `docker.command` renders as `container.args` (replacing `CMD` while keeping the image's `ENTRYPOINT`). `http`, `tcp`, and `command` healthchecks (with `docker exec ${self.container}` unwrapped, `${self.address}` resolved to loopback, and kubelet `$(VAR)`/`$$` escaped) map to `readinessProbe` only (no `livenessProbe`). `depends_on` orders the emitted documents and `setup:` steps are omitted with warnings, as in [Compose render](/guide/docker) (no warning for steps that a `runtime:` image build runs).

See [`portler k8s render`](/reference/cli/k8s-render) for the full flag and mapping reference.

::: warning
`k8s` is a reserved word on the command line (`portler up k8s`) and cannot be used as a service name.
:::
