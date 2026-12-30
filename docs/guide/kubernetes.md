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
3. **Generates manifests** into `.portler/k8s/`: a Namespace, and per service a Deployment, a Service (when the service has a `port`), a PersistentVolumeClaim for each [`@name` volume](/guide/volumes) (or one for `k8s.volume`), and a Secret `<service>-env` (when an env value is secret).
   - Preset databases like `use: postgres@18` keep their data across pod restarts and `down k8s`; `down k8s` deletes the Secret with the rest.
   - Pods mount no service account token and receive no service link variables.
   - Changing a secret updates the pod template's `portler.dev/env-checksum` annotation so pods restart. That checksum is keyed with a local file (`env-checksum.key`, next to the [generated values](/reference/configuration#env-entries)), so Deployment readers learn nothing about the values; applying the same stack from another machine restarts those pods once.
4. **Applies one dependency level at a time**: a service's manifests are not applied until every dependency's pods have rolled out, stayed stable (ready with no new restarts for a few seconds), and answered through their port-forward — mirroring local and Docker startup ordering.
5. **Port-forwards each in-cluster Service** to its Portler-assigned localhost port, so generated URLs and env values keep working exactly like local and Docker modes. The supervisor re-establishes the forward when a pod restart kills it (capped backoff, a few retries) and keeps running after `up k8s -d` exits. Before reporting the stack up, Portler re-probes every forwarded port over TCP and fails loudly if one refuses connections.

A foreground `up k8s` streams each pod's output prefixed with its service name and stays open until Ctrl+C, even when no selected service has a `port`. When a pod restarts, it follows the new one. If pods keep failing or are scaled to zero, it reports that once and backs off its checks up to every 16 seconds. Ctrl+C deletes what this run deployed.

A service counts as already running when its port-forward runs — or, without a `port`, when its Deployment exists — and `up k8s` refuses it just like `up` refuses a running local service. A Deployment that existed before the run (for example, after its port-forward died) is re-applied, but this run never deletes it, even if startup fails.

### Services without a port

A service without a `port` gets a Deployment but no Service and no port-forward, so `.portler/pids.json` has no entry for it. `ps`, `env`, `run` and `logs` ask the cluster `up k8s` deployed to whether it runs there: `ps` lists it as `running (cluster)`.

### Logs

`portler logs` reads a Kubernetes service's pods with `kubectl logs` (all their output, every container; `--follow` with `-f`), in the context and namespace `up k8s` deployed to. A pod that restarts ends a `logs -f`; run it again.

## Namespace ownership

Everything lives in a project-scoped namespace (`portler-<project>-<hash>`, override with a top-level `k8s_namespace:`), labelled `app.kubernetes.io/managed-by=portler` and `portler.dev/project=<digest>`.

The `portler.dev/project` value is a **SHA-256 digest of the project directory** (truncated to 128 bits). It is what authorizes a delete, so it must not collide: under the short 32-bit hash Portler 0.1.x used, two project paths that collided would each have seen the other's namespace and Deployments as its own — and a 32-bit collision is brute-forceable in seconds.

::: warning Upgrading from Portler 0.1.x
The `portler.dev/project` label format changed in 0.2.0, so `up k8s` and `down k8s` treat namespaces created by 0.1.x as foreign. Kubernetes mode was beta in 0.1.x and there is no in-place migration. Deleting the old namespace deletes its PVCs and their data too, so back up what you need first. Then delete the old namespace once (`kubectl delete namespace <namespace>` — find it with `kubectl get namespace -l app.kubernetes.io/managed-by=portler`), then run `portler up k8s` again.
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
      env:
        DATABASE_URL: postgres://app:app@postgres:5432/app
```

| Option | Meaning |
| --- | --- |
| `env` | Env overrides for in-cluster consumption; layered over the service's Docker-mode env |
| `volume` | Creates a PVC `<service>-data` of the given `size`, mounted whole at `mount_path` (default: the first Docker volume's path, else `/data`). An `@name` volume at that path uses it instead of its own PVC |

- **`env`**: inside the cluster, services reach each other through Kubernetes DNS service names (`postgres:5432`), just like Docker network aliases in Docker mode. Host-facing URLs (`backend.url`, generated `PORTLER_*`) keep using the port-forwarded localhost ports. Deployment manifests include only env-file/config/generated keys Portler composed; inherited host `PORTLER_*` controls, paths, secrets, and internal package-manager defaults are not serialized.
- **`volume`**: `mount_path` defaults to the container path of the first Docker volume, or `/data`. A plain string is shorthand for the size: `volume: 1Gi`.
- **`@name` volumes**: each becomes a 1Gi `ReadWriteOnce` PVC named like the Docker volume, without a [volume set](/guide/volumes), unless it sits at or under the `k8s.volume` path, where it stays in that PVC. It is mounted with `subPath` (so Postgres does not fail on the `lost+found` folder of an ext4 disk), and the Deployment uses the `Recreate` strategy. A new PVC starts empty: unlike Docker, files the image has at that path are not copied in, and `up k8s` warns about it. These are not mounted, with a warning: a PVC that two services, two volume names or a `k8s.volume` would share (a PVC belongs to one service). Bind mounts and plain Docker volume names are not mounted, with a warning.
- **Security**: an image built from `runtime:` runs as user 10001 with the Pod Security "restricted" settings: not root, no privilege escalation, no capabilities, default seccomp. Other images run as they are, since most official database images start as root. For a real cluster, [`k8s render`](/reference/cli/k8s-render#security-settings) takes resources and these settings as flags.
- `k8s: true` is shorthand for the defaults (no overrides).

## Ports and readiness

As with Docker services, `port:` is the internal container port; the in-cluster Service exposes it and Portler forwards a dynamic localhost port to it. `up k8s` runs one pod per service.

When a top-level [`proxy:`](/guide/proxy) is configured, it runs as a host process after the port-forwards are ready and routes to those forwarded ports, so the project URL and `PORTLER_PROXY_*` variables work in Kubernetes mode too.

A service with `transport: udp` renders its container port and Service port as UDP (`tcp+udp` renders both, named `tcp` and `udp`). `up k8s` refuses a UDP-only service, since `kubectl port-forward` only carries TCP, and forwards only the TCP half of a `tcp+udp` service.

`docker.command` becomes the container's `args`, so it replaces the image's `CMD` and keeps its `ENTRYPOINT`, as in Docker mode and `k8s render --prod`.

Local Kubernetes mode (`up k8s`, and `portler k8s render` without `--prod` or `--release`) writes **no `readinessProbe`**:

- `up k8s` waits for the Deployment rollout, checks each port-forward over TCP, and runs `http` and `tcp` healthchecks from this machine through the port-forward.
- A service without a `port` has no port-forward, so its healthcheck does not run.
- An `http` healthcheck with a custom `url` checks that URL as written; it reaches the pod only if it points at the forwarded port.
- `command` healthchecks are **ignored** (they usually shell into Docker containers).

[`k8s render --prod` and `--release`](#rendering-production-release-manifests) convert `http`, `tcp`, and `command` healthchecks into a `readinessProbe`. Checks that cannot work inside the pod — a URL pointing outside the pod, a secret in the check, a `docker exec` into another container, or `accept` codes outside 200–399 — are skipped with a warning.

## Rendering production & release manifests

To deploy a Portler app or a Cloudler-style `deploy.json` release onto a remote Kubernetes cluster (for example through `kubectl apply -f -` or GitOps), pass `--prod` or `--release` to `portler k8s render`:

```bash
portler k8s render --prod --release deploy.json \
  --pvc-size website=1Gi \
  --ingress-host app.example.com \
  --tls-secret app-tls > manifests.yaml
```

Unlike bare `portler k8s render` (which writes local `up k8s` manifests to `.portler/k8s/`), `--prod` and `--release` run a **pure, deterministic stdout renderer**: it pins images, omits `Namespace` and `Secret` objects, references secrets via `secretKeyRef`, sizes PVCs via `--pvc-size`, and emits an `Ingress` when `--ingress-host` is passed.

A few details to note:

- **Namespace:** `k8s_namespace:` is ignored (including in embedded releases); pass `--namespace <name>` to set `metadata.namespace`.
- **Secrets:** secret-named keys can opt out with `secret: false`; literal URL passwords are also rendered as `secretKeyRef`.
- **Partial renders:** omitting a service that `proxy.routes` targets fails closed so `/` cannot swallow omitted prefixes.

### Number of copies

`portler.yml` has no key for the number of pods: it depends on the cluster, not on the app. A production render writes no `replicas`, so a new Deployment starts with one pod, and `kubectl apply` keeps the number you set in the cluster:

```bash
kubectl scale deployment/api --replicas=3     # or a HorizontalPodAutoscaler, or a kustomize patch
```

A service that mounts a `PersistentVolumeClaim` is rendered with `replicas: 1`, because Portler's claims are for one pod only.

::: warning Moving from `k8s.replicas`
Portler 0.9 and older had `k8s.replicas`. Remove it from `portler.yml`. They also wrote `replicas` into every rendered Deployment, `1` without the key. So the first `kubectl apply` of a new render sets each Deployment back to one pod, because the number is gone from the manifest: set it again right after, once.
:::

See [`portler k8s render`](/reference/cli/k8s-render) for the full flag and mapping reference.

::: warning
`k8s` is a reserved word on the command line (`portler up k8s`) and cannot be used as a service name.
:::
