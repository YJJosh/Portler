# portler k8s render

Generate Kubernetes manifests without applying anything.

```bash
portler k8s render [service...] [--file <path>]
portler k8s render [service...] [--prod] [--release <path>] [--file <path>] [--image <service>=<image>] [--volume-set <name>] \
  [--namespace <name>] [--secret <name>] [--pvc-size <vol>=<size>] \
  [--ingress-host <fqdn>] [--ingress-class <class>] [--tls-secret <name>] [--image-pull-secret <name>] [--network-policy] \
  [--requests <service>=cpu=<n>,memory=<n>] [--limits <service>=cpu=<n>,memory=<n>] \
  [--run-as-user <service>=<uid>] [--restricted <service>] [--no-restricted <service>]
```

A production render of this app, with the flags it needs:

```yaml
name: todo
runtime: node@24
services:
  db:
    use: postgres@18
  api:
    command: node server.js
    port: 3000
    port_env: PORT
    depends_on: [db]
    env:
      DATABASE_URL: ${db.database_url}
```


```sh
API_IMAGE=registry.example/todo-api@sha256:<64 hex digits>   # the digest CI pushed
portler k8s render --prod \
  --image "api=$API_IMAGE" \
  --pvc-size db-data=5Gi \
  --secret todo-secrets \
  --namespace todo > todo.yaml
```

`--image` (or `--release deploy.json`, see [the deploy.json file](/reference/cli/compose-render#the-deploy-json-file)) pins a service Portler would otherwise build, `--pvc-size` sizes each `@name` volume, and `--secret` names the existing Secret that holds the secret env values; the render prints the keys it must define (here `DATABASE_URL` and `POSTGRES_PASSWORD`).

## Local development mode (default)

Without `--prod` or `--release`, `portler k8s render` generates the same manifests as [`portler up k8s`](/guide/kubernetes) — Namespace, Deployments, Services, PersistentVolumeClaims — into `.portler/k8s/` and prints them:

- Nothing is applied to the cluster and no images are built or loaded. Still, an image `up k8s` would build from [`runtime:`](/guide/runtimes#limits) entries it cannot install (`swift`, `mise:`, `maven` without `java`) is refused, as `up k8s` refuses it.
- With service names, renders only those services (plus their dependencies).
- No healthcheck becomes a `readinessProbe` here: `up k8s` runs `http` and `tcp` healthchecks itself through the port-forward, and ignores `command` ones (see [Ports and readiness](/guide/kubernetes#ports-and-readiness)). `--prod` and `--release` turn them into a `readinessProbe` where it can work inside the pod, and warn where it cannot.
- `transport: udp` renders UDP container and Service ports; `tcp+udp` renders both protocols with named ports. Unlike `up k8s`, rendering permits UDP-only services because it starts no TCP-only port-forwards.
- Env values are written into the Deployments as plain values. Secret ones (`secret: true`, [generated values](/reference/configuration#generated-values), secret-looking names, URLs with a password) go into a `Secret` named `<service>-env`, which the Deployment reads with `secretKeyRef`. The files in `.portler/k8s/` hold the real values, so a local-dev manifest is for this machine only; the printed copy shows `***` for them.

## Production & release mode (`--prod` / `--release`)

With `--prod` or `--release <path>`, `portler k8s render` switches to a **pure, deterministic stdout renderer** suitable for `kubectl apply -f -`, kustomize, or GitOps:

- Writes no `.portler/` state, allocates no host ports, and reads no host env (including `PORTLER_VOLUME_SET`), `.env` files, or `~/.portler/secrets/`.
- With `--release <path>`, verifies `portler.sha256` when present (failing closed on mismatch and warning if an external config omits it), checks `portler.minVersion`, rejects file-path `use:` presets inside embedded configs and external configs that `portler.sha256` verifies, and pins service images to `images.<service>.ref`.
- Emits no `Namespace` or `Secret` objects, no `app.kubernetes.io/managed-by: portler` or directory-hash ownership labels, and omits `metadata.namespace` unless `--namespace` is passed. (Emitted `PersistentVolumeClaim` objects are still deleted if you run `kubectl delete -f`, which can delete backing storage under a `Delete` reclaim policy.)
- Expects a dedicated namespace per app, uses bare service names (`api`, `postgres`) with selectors scoped by `app` and `app.kubernetes.io/instance`, sets `enableServiceLinks: false` and `automountServiceAccountToken: false`, and escapes `$(VAR)` / `$$` for kubelet expansion in env values, `args`, and `exec` readiness probes.

### Options (`--prod` / `--release` only)

| Flag | Description |
| --- | --- |
| `--prod` | Apply `prod:` overrides and production env requirements |
| `--release <path>` | Render from a `deploy.json` release manifest (cannot be combined with `--file` when `portler.config` is embedded) |
| `--image <service>=<image>` | Pin a service's image instead of building it (repeatable) |
| `--volume-set <name>` | Suffix `@name` PVC names with `--<name>` (host `PORTLER_VOLUME_SET` is ignored) |
| `--namespace <name>` | Set `metadata.namespace` on every emitted manifest (omitted by default) |
| `--secret <name>` | Existing same-namespace Secret referenced via `secretKeyRef` (required when any service has secrets, `generate: true`, required deployment keys, or secret-tainted exports) |
| `--pvc-size <vol>=<size>` | Storage size for an `@name` managed volume without `k8s.volume.size` (repeatable, e.g. `website=1Gi`) |
| `--ingress-host <fqdn>` | Emit a `networking.k8s.io/v1` `Ingress` for `proxy.routes` on this hostname (repeatable; omitted with a warning when unset) |
| `--ingress-class <class>` | Optional `spec.ingressClassName` on the generated Ingress (requires `--ingress-host`) |
| `--tls-secret <name>` | Optional TLS Secret name on the generated Ingress (requires `--ingress-host`) |
| `--image-pull-secret <name>` | Existing same-namespace Secret name added to `spec.imagePullSecrets` (repeatable) |
| `--network-policy` | Emit a `NetworkPolicy` per service: only pods of the same `app.kubernetes.io/instance` reach its port; a service the Ingress routes to takes connections from anywhere on its port (the ingress controller's pods have no common label); a service without a port takes none. Outgoing traffic is not limited. Needs a network plugin that enforces NetworkPolicy |
| `--requests <service>=cpu=<n>,memory=<n>` | The container's resource requests, as `kubectl set resources` writes them (e.g. `web=cpu=250m,memory=256Mi`; either part may be left out) |
| `--limits <service>=cpu=<n>,memory=<n>` | The container's resource limits, in the same form |
| `--run-as-user <service>=<uid>` | `runAsUser`, `runAsGroup` and `fsGroup` of the pod (1 or more) |
| `--restricted <service>`, `--no-restricted <service>` | Turn the Pod Security "restricted" settings on or off for that service; see [Security settings](#security-settings) |

### Why these are flags

Resources, the pod's user and the restricted settings are chosen by whoever deploys, so they are flags here and not keys in `portler.yml`. `portler.yml` describes how the app runs; the same file works on a laptop, on any cluster and under a deployment platform such as Cloudler, which passes these flags itself. Local `up k8s` sets no resources and uses the defaults below.

### Security settings

The restricted settings are `runAsNonRoot`, the runtime's default seccomp profile, no privilege escalation and no Linux capabilities, as the Kubernetes [restricted Pod Security profile](https://kubernetes.io/docs/concepts/security/pod-security-standards/#restricted) asks.

- An image Portler [builds from `runtime:`](/guide/runtimes#in-docker-and-kubernetes-mode) runs as user 10001, so it is restricted by default and runs as user 10001, in `up k8s` too. `--no-restricted <service>` turns the settings off, and the image runs as its own user.
- A pinned `--image` that replaces such an image keeps these defaults, as it is expected to be the image Portler built. An image built by Portler 0.6 or older runs as root: rebuild it, or pass `--no-restricted`.
- A restricted service cannot listen on a port below 1024 where the cluster keeps those for root. With another `--run-as-user`, that user cannot write `/app` or `HOME` in such an image.
- Other images run as their own user unless you pass `--restricted` or `--run-as-user`: many official images (databases among them) start as root, and `runAsNonRoot` makes Kubernetes refuse to start them.

### Mapping (`--prod` / `--release`)

| `portler.yml` / `deploy.json` | Kubernetes output |
| --- | --- |
| `services.*.image` / `docker.command` | `image:` (digest-pinned from `deploy.json` / `--image`; unresolved `build:` or missing explicit `image:` fails closed) and `args: ['sh', '-lc', ...]` (preserves image `ENTRYPOINT`) |
| `port`, `transport`, `port_env` | Container `ports:`, ClusterIP `Service` (RFC 1035 label), and `port_env` set to the container port |
| `env`, `docker.env`, `k8s.env`, `prod.env` | Code-point-sorted `env:`; literal `$$` / `$(` escaped for kubelet expansion; Portler host `PORTLER_*` vars omitted |
| `secret: true`, `generate: true`, secret-named keys, required prod keys, secret-tainted exports | `valueFrom.secretKeyRef` referencing `--secret` (values are never printed; fails closed if `--secret` is omitted, and lists required keys on stderr when `--secret` is given) |
| `@name` managed volumes & `k8s.volume` | `PersistentVolumeClaim` (`ReadWriteOnce`, size from `--pvc-size` or single-volume `k8s.volume.size`; `k8s.volume.mount_path` is ignored when `@name` volumes exist, otherwise backs the first Docker volume mount path or `/data`), mounted with `subPath`, forcing `strategy: Recreate` and `replicas: 1`; warns about empty PVCs having no Docker image copy-up |
| Number of pods | No `replicas` in the Deployment, so `kubectl apply` keeps the number set in the cluster ([number of copies](/guide/kubernetes#number-of-copies)); `replicas: 1` for a service that mounts a `PersistentVolumeClaim` |
| Plain named volumes / bind mounts | Plain named volumes reference an existing PVC (`claimName`, validated without rewriting and warned on stderr); bind mounts fail closed (no `hostPath`) |
| `healthcheck` | `readinessProbe` only (no `livenessProbe`, `failureThreshold: 3`): native `httpGet`, `tcpSocket`, and `exec` (with `docker exec ${self.container}` unwrapped, `${self.address}` resolved to loopback, and kubelet `$(VAR)` / `$$` escaped) |
| `proxy:` routes | `networking.k8s.io/v1` `Ingress` (`pathType: Prefix`, longest prefix first) only when `--ingress-host` is given |
| `runtime:` services; `--requests`, `--limits`, `--run-as-user`, `--restricted` | Container `resources`, pod and container `securityContext` (see [Security settings](#security-settings)); an image built from `runtime:` runs restricted as user 10001 |
| `depends_on` / `setup:` | Used for document ordering (`depends_on`) and omitted with warnings on stderr (no warning for the steps of a service built from `runtime:`, which run in its image build, nor for top-level `setup:` when the other services run plain images; see [Docker](/guide/docker)) |

See [Rendering production & release manifests](/guide/kubernetes#rendering-production-release-manifests) for examples and deployment notes.
