# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue: use **Report a vulnerability** on the [Security tab](https://github.com/YJJosh/Portler/security) of this repository. Include the Portler version (`portler --version`), how it was installed (binary or npm), your OS, and the steps or `portler.yml` that show the problem.

You get an answer in the advisory. A fix ships as a new release, and the advisory is published with it.

## Supported versions

Only the newest release gets fixes, security fixes included. Update with [`portler update`](https://yjjosh.github.io/Portler/reference/cli/update) or `npm install -g portler@latest`. See [Versions and support](https://yjjosh.github.io/Portler/reference/versions).

## What to look at

- [Network access](https://yjjosh.github.io/Portler/reference/network): every host Portler contacts, and how to change or turn it off. Portler sends no telemetry.
- [Install](https://yjjosh.github.io/Portler/guide/install#manual-download): how to check that a release was built by this repository's release workflow.
- [Generated files](https://yjjosh.github.io/Portler/reference/generated-files): what Portler writes, and which files hold secrets.

`portler up` runs the commands in the project's `portler.yml` (`setup`, services, tasks, healthchecks) as your user, the way `npm run` or `make` runs a project's scripts. Only run it in projects you trust.
