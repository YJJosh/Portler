# portler init

Write a starter `portler.yml` into the current directory.

```bash
portler init
```

## Behavior

- Writes the canonical sample config: a Postgres container with a managed volume and healthcheck, a backend, and a frontend wired together with references.
- Refuses to overwrite: if `portler.yml` or `portler.yaml` already exists, also as a link, it errors instead.
- Refuses in a folder whose `.portler` is, or would hold, Portler's global folder, such as the home folder.

See [Getting started](/guide/getting-started) for the generated file and how to adapt it.
