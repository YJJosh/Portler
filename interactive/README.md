# portler-interactive

A terminal app for [Portler](https://github.com/YJJosh/Portler): open a project, pick its volume set and share, start, stop and restart it, follow its logs, and see every Portler volume on this machine with what uses it.

```bash
npm install -g portler-interactive
portler -i        # the project list
portler up -i     # pick services, volume set and share for this folder, then up
```

It installs one command, `portler-interactive`; link it under any name you like (`alias port=portler-interactive`). It reads `portler ps --all --json` and `portler volumes --all --json` and runs plain `portler` commands, which it shows before they run. Scripts and agents use Portler itself.

Docs: https://yjjosh.github.io/Portler/guide/interactive
