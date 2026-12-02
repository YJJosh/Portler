# portler k8s render

Generate Kubernetes manifests without applying anything.

```bash
portler k8s render [service...]
portler k8s render [service...] --prod [--release <path>] [--file <path>] [--image <service>=<image>] [--volume-set <name>] \
  [--namespace <name>] [--secret <name>] [--pvc-size <vol>=<size>] \
  [--ingress-host <fqdn>] [--ingress-class <class>] [--tls-secret <name>] [--image-pull-secret <name>]
```

## Local development mode (default)

Without `--prod` or `--release`, `portler k8s render` generates the same manifests as [`portler up k8s`](/guide/kubernetes) — Namespace, Deployments, Services, PersistentVolumeClaims — into `.portler/k8s/` and prints them:

- Nothing is applied to the cluster and no images are built or loaded.
- With service names, renders only those services (plus their dependencies).
- `transport: udp` renders UDP container and Service ports; `tcp+udp` renders both protocols with named ports. Unlike `up k8s`, rendering permits UDP-only services because it starts no TCP-only port-forwards.
- Env values are written into the Deployments as plain values, including this machine's [generated values](/reference/configuration#generated-values), so a local-dev manifest is for this machine only.

## Production & release mode (`--prod` / `--release`)

With `--prod` or `--release <path>`, `portler k8s render` switches to a **pure, deterministic stdout renderer** suitable for `kubectl apply -f -`, Portainer, Vessel HQ, or GitOps:

- Writes no `.portler/` state, allocates no host ports, and reads no host env (including `PORTLER_VOLUME_SET`), `.env` files, or `~/.portler/secrets/`.
- With `--release <path>`, verifies `portler.sha256` (fail closed), checks `portler.minVersion`, rejects file-path `use:` presets inside embedded configs, and pins service images to `images.<service>.ref`.
- Emits no `Namespace` or `Secret` objects, no `app.kubernetes.io/managed-by: portler` or directory-hash ownership labels, and omits `metadata.namespace` unless `--namespace` is passed.
- Uses bare service names (`api`, `postgres`) with selectors scoped by `app` and `app.kubernetes.io/instance`, `enableServiceLinks: false`, `automountServiceAccountToken: false`, and kubelet `$(VAR)` escaping.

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

### Mapping (`--prod` / `--release`)

| `portler.yml` / `deploy.json` | Kubernetes output |
| --- | --- |
| `services.*.image` | `image:` (digest-pinned from `deploy.json` / `--image`; unresolved `build:` services fail closed) |
| `port`, `transport`, `port_env` | Container `ports:`, ClusterIP `Service`, and `port_env` set to the container port |
| `env`, `docker.env`, `k8s.env`, `prod.env` | Code-point-sorted `env:`; literal `$$` / `$(` escaped for kubelet expansion; Portler host `PORTLER_*` vars omitted |
| `secret: true`, `generate: true`, required prod keys, secret-tainted exports | `valueFrom.secretKeyRef` referencing `--secret` (values are never printed; fails closed if `--secret` is omitted) |
| `@name` managed volumes | `PersistentVolumeClaim` (`ReadWriteOnce`, size from `--pvc-size` or single-volume `k8s.volume.size`), mounted with `subPath`, forcing `strategy: Recreate` and `replicas: 1`; warns about empty PVCs having no Docker image copy-up |
| Plain named volumes / bind mounts | Plain named volumes reference an existing PVC (`claimName`, no PVC created); bind mounts fail closed (no `hostPath`) |
| `healthcheck` | `readinessProbe` only (no `livenessProbe`): native `httpGet`, `tcpSocket`, and `exec` (with `docker exec ${self.container}` unwrapped) |
| `proxy:` routes | `networking.k8s.io/v1` `Ingress` (`pathType: Prefix`, longest prefix first) only when `--ingress-host` is given |
| `depends_on` / `setup:` | Used for document ordering (`depends_on`) and omitted with warnings on stderr |

See [Rendering production & release manifests](/guide/kubernetes#rendering-production-release-manifests) for examples and deployment notes.
