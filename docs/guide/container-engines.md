# Container engines

Portler runs containers (Docker services, [`up docker`](/guide/docker), the images it [builds from `runtime:`](/guide/runtimes#in-docker-and-kubernetes-mode) and [volumes](/guide/volumes)) through a container command line: `docker` by default, or Podman.

| Engine | How to use it | Checked |
| --- | --- | --- |
| Docker Engine on Linux, Docker Desktop | Nothing to set | Yes: Portler is built and tested against it |
| Rancher Desktop (moby), Colima, OrbStack | Nothing to set: they bring a `docker` command for their own Docker daemon | Not tested by us |
| Podman | `PORTLER_CONTAINER_ENGINE=podman` | Podman 6.2, rootful, on Linux. Older versions may not add `host.docker.internal` |
| Rootless Podman, Podman on macOS (`podman machine`) | `PORTLER_CONTAINER_ENGINE=podman` | Not tested by us |

Set `PORTLER_CONTAINER_ENGINE` in your shell profile, so every Portler command uses the same engine; containers started by one engine are invisible to the other. It takes `docker`, `podman`, or a path to either; a relative path is read from the folder where you run Portler.

## Podman

With `PORTLER_CONTAINER_ENGINE=podman`, Portler runs `podman` for every container command and keeps everything else as with Docker: the same labels mark what belongs to the project, and `down` and `volumes remove` still only remove what is labelled as this project's.

What is different:

- **Image names.** Podman does not take a bare name such as `redis:8-alpine` to mean Docker Hub, and on most Linux systems it refuses to ask which registry when there is no terminal. Portler writes such names out as Docker does (`docker.io/library/redis:8-alpine`), so `image:` and the [presets](/guide/databases) work as written. A name with a registry (`ghcr.io/…`, `localhost/…`) and an image Portler builds itself stay as they are. A `FROM` line in your own Dockerfile is not rewritten: write it out there (`FROM docker.io/library/redis:8-alpine`).
- **The host from a container.** Podman adds `host.docker.internal` (and `host.containers.internal`) itself, so `${service.address}` of a service on this machine works from a container as with Docker.
- **Bind mounts.** Podman refuses a bind mount whose folder does not exist, where Docker creates it. Portler creates a missing one first, so `./data:/data` works on a fresh checkout.
- **Ignore files.** For an image built from `runtime:`, Portler reads the project's `.containerignore`, or `.dockerignore` when there is none, as Podman does.
- **Health checks.** A command check that starts with `docker exec`, as the presets' checks do, runs with `podman exec`.
- **Your own commands** in tasks, setup steps or a check that does more than `docker exec` still run `docker`. Install `podman-docker` (which provides a `docker` command) or write `podman` there.
- **`portler volumes`** shows no sizes: Podman's `system df` answers in another format.
- **Kubernetes mode** is not supported with Podman yet: Portler loads images it builds into kind, k3d or minikube with their Docker commands.
- **`volumes remove --force`** still refuses a volume a container uses: Podman's own force would remove those containers too.

## SELinux

On a Linux host with SELinux enforcing (Fedora, RHEL and their relatives), a container cannot read a bind-mounted folder until the folder has a label that allows it. Set `PORTLER_SELINUX_RELABEL=1` and Portler adds `:z` to every bind mount from inside the project, such as `./data:/data`, so the engine relabels it for shared use by containers.

- Only folders inside the project are relabelled, after symlinks are followed: `./link/data` where `link` leads outside the project is not. A folder elsewhere (`/etc/ssl`, your home directory) keeps its label, since relabelling a system or home folder breaks the host's own use of it. Add `:z` to such a mount yourself only if you are sure.
- A mount that already says `:z` or `:Z` is left as written.
- [Managed volumes](/guide/volumes) (`@name`) and other named volumes need no label.
- Without SELinux, `:z` does nothing, so the setting is safe to leave on in a shared profile.
