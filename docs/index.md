---
layout: home

hero:
  name: Portler
  text: Ports that sort themselves out.
  tagline: Run a project's services on free ports, locally, in Docker, or in Kubernetes, with automatic environment resolution and managed runtimes.
  image:
    src: /logo.svg
    alt: Portler
  actions:
    - theme: brand
      text: Getting started
      link: /guide/getting-started
    - theme: alt
      text: What is Portler?
      link: /guide/what-is-portler
    - theme: alt
      text: GitHub
      link: https://github.com/YJJosh/Portler

features:
  - icon: 🔌
    title: Automatic ports & references
    details: Every service gets a free port per checkout, and references like backend.url or ${postgres.database_url} resolve automatically.
  - icon: 🧰
    title: Built-in runtimes
    details: "runtime: node@24 (Go, Python, Java, Rust, and more) downloads and checks the toolchain, runs commands with it, and builds Docker images."
  - icon: 🐳
    title: Local, Docker, or Kubernetes
    details: One portler.yml runs local processes, Docker or Podman containers, or a local Kubernetes cluster, and renders Compose or Kubernetes manifests.
  - icon: 🌐
    title: Reverse proxy & sharing
    details: Serve the stack behind one project URL with WebSockets, or share it over Tailscale with portler up --share tailscale.
  - icon: 💾
    title: Presets & managed volumes
    details: "use: postgres@18 adds image, healthcheck, and a managed @ volume copied per git worktree and forkable into volume sets."
  - icon: 🚦
    title: Dependencies, setup & prod
    details: Start in depends_on order with healthchecks, run setup steps (if_missing, watch), tasks, --prod overrides, and the portler -i terminal app.
---

![Two checkouts of one project run at the same time, each on its own free ports](/demo.gif)

## Quick taste

::: code-group

```yaml [portler.yml]
runtime: node@24                    # installs Node 24; also builds Docker images

proxy:
  routes:
    /api: backend                   # one URL for the whole stack
    /: frontend

services:
  postgres:
    use: postgres@18                # preset: image, port, @postgres-data volume, check

  backend:
    cwd: backend
    command: npm run dev
    setup:
      - run: npm install
        if_missing: node_modules
    port: 4000
    port_env: PORT
    depends_on: [postgres]
    env:
      DATABASE_URL: ${postgres.database_url}

  frontend:
    cwd: frontend
    command: npm run dev
    port: 3000
    port_env: PORT
    depends_on: [backend]
```

```bash [terminal]
$ curl --proto '=https' --tlsv1.2 -fsSL https://github.com/YJJosh/Portler/releases/latest/download/install.sh | sh
# or: npm install -g portler

$ portler up

SERVICE   PORT   URL
--------  -----  ----------------------
postgres  51234  http://localhost:51234
backend   51235  http://localhost:51235
frontend  51236  http://localhost:51236
proxy     51237  http://localhost:51237
[portler] project url: http://localhost:51237
```

:::

Portler installs Node 24, assigns free ports, resolves `${postgres.database_url}`, starts services in dependency order, and serves the stack at one project URL.
