# portler check

Look up the versions `portler.yml` pins for known problems.

```bash
portler check
```

Two things are checked:

- **`runtime` entries**, for known security advisories. Portler runs `mise audit` for each entry, which asks [OSV.dev](https://osv.dev). This needs the network and [mise](/guide/runtimes#mise).
- **`end_of_life` dates**, which the built-in [presets](/guide/databases#end-of-life) set per version. No network is used.

```text
Runtimes (known advisories, from OSV.dev through "mise audit")
  node@24  no known advisories
  node@20.0.0  32 advisories for 20.0.0
    CVE-2023-30581  high  no fixed version listed  https://osv.dev/vulnerability/CVE-2023-30581
    ...
    and 22 more: mise audit node@20.0.0

End of life (dates from presets and end_of_life)
  db  postgres@14  no more fixes since 2026-11-12
  cache-db  postgres@18  gets fixes until 2030-11-14
```

The exit code is `1` when an entry has an advisory, a date has passed, or something could not be checked (mise is missing, the lookup failed, or mise has no advisory source for a tool). `0` means every check ran and found nothing.

Not checked: Docker images, your app's dependencies, and presets without a date. Use an image scanner (`docker scout`, `trivy`) and your package manager's audit for those.

Portler keeps no advisory list of its own. `check` starts nothing and changes no files; `--file <path>` selects a config.
