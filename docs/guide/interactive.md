# Interactive mode

`portler -i` opens a terminal app for people: a list of your projects, where you open one, pick its volume set and how it is shared, and start or stop it. It also lists every Portler volume on this machine with what uses it.

The app is installed separately, so Portler itself keeps no dependencies and its commands stay the same for scripts and agents. The app only reads `portler ps --all --json` and `portler volumes --all --json` and runs normal `portler` commands, which it shows before they run. Whatever the app does, the plain CLI does too.

## Install

It runs on Linux and macOS, also in WSL2. How you get it depends on how you [installed Portler](/guide/install):

| Portler | The app |
| --- | --- |
| Standalone binary | One small file. `portler -i` offers to install it, or run `portler interactive install` |
| npm package or source checkout | The `portler-interactive` package, as a command on your `PATH` |

### With the standalone binary

```text
$ portler -i
The interactive app is not installed (0.5 MB). Install it now? [Y/n]
```

Enter or `y` downloads the app that belongs to this Portler version, checks it, and opens it. Anything else installs nothing.

| Command | What it does |
| --- | --- |
| `portler interactive` | Says whether the app is installed, and for which version |
| `portler interactive install` | Installs it without a question, or repairs it |
| `portler interactive remove` | Deletes it; Portler stays |

`portler update` updates both together. When your company's [admin policy](/guide/admin-policy) turns Portler's updates off, it turns this install off too. Releases made before the app existed have none: Portler then says so and installs nothing. Details: [portler interactive](/reference/cli/interactive).

### With npm or a checkout

The package needs Node.js 22.19 or newer. It is not on npm yet: build it from a Portler checkout and put its command on your `PATH`:

```bash
git clone https://github.com/YJJosh/Portler && cd Portler/interactive
npm ci && npm run build
ln -s "$PWD/dist/bin/portler-interactive.js" ~/.local/bin/portler-interactive   # a folder on your PATH
```

### Which one opens

| `portler` is | `portler -i` opens |
| --- | --- |
| The standalone binary | 1. the installed file for its version, 2. `portler-interactive` on `PATH`, 3. else it offers the install |
| An npm install or a checkout (also `devportler`) | `portler-interactive` on `PATH`; it never uses the file |

The installed file comes first because it always matches the binary. To open a `portler-interactive` you built yourself, start it by its name, or run `portler interactive remove`.

The app has no Portler of its own: it runs the `portler` that started it. Started by its own name, it runs `portler` from `PATH`, or the command in `PORTLER_INTERACTIVE_PORTLER`.

### A shorter name

Give it any name you like, for example `port`, in `~/.zshrc` or `~/.bashrc`:

```bash
alias port='portler -i'
```

That alias opens the project list (`port`). Running `port up` with it fails with exit code 2 because `-i` takes no other arguments.

When `portler-interactive` is on your `PATH`, you can link it or alias it instead. Both support `port` and `port up`:

```bash
ln -s "$(command -v portler-interactive)" ~/.local/bin/port   # a folder on your PATH
# or: alias port='portler-interactive'
```

MacPorts also installs a `port` command; pick another name if you use it.

## Start it

| Command | Opens |
| --- | --- |
| `portler -i`, `portler-interactive` | The project list |
| `portler up -i`, `portler-interactive up` | The project in this folder: pick services, volume set and share, then `up` |

Services are known once a project has run: in a folder that never ran, `portler up -i` picks only the volume set and share, and starts every service. After a successful start, `portler up -i` closes with exit code 0. If the start fails, the app stays open so you can try again.

`-i` takes no other arguments (`portler up -i --help` prints the help of `up`). Without a terminal (a pipe, CI, an agent) it refuses with exit code 2 and never waits for input or asks about an install. In CI (`CI` set) with a terminal it does not ask either. When the app is missing and not installed, it exits 1.

## Screens

**Projects.** Every project Portler knows on this machine (as [`ps --all`](/reference/cli/ps#all-projects-ps-all) lists them), with its instances under it:

```
  INSTANCE           STATUS   SERVICES  SET   SHARE  WHERE
> ▾ shop             3 of 4 running                  ~/dev/shop
      main           running  3/3       base  -      main checkout
      checkout-flow  running  3/3       demo  -      Workler workspace
        try-2        stopped  -         -     -      Workler workspace of checkout-flow
      search         running  3/3       base  -      Git worktree  ../shop-search
  ▸ blog             stopped                         folder gone  ~/dev/blog
```

- A project is the main checkout with every [git worktree and Workler workspace](/guide/volumes#git-worktrees-and-clones) made from it. Its name is `name:` from the main checkout's `portler.yml`, else that folder's name. It shows also when only its workspaces ever ran.
- An instance is one checkout: `main`, the Workler workspace's name, or the branch the git worktree has checked out. A workspace made inside another one stands indented under it. When two would have the same name, such as a worktree on branch `main`, its path comes with it: `main (../shop-main)`.
- `WHERE` gives the folder of the project, of a git worktree, and of a Workler workspace made with `--target`. Any other workspace sits in `.workspaces/`. `c` copies the full folder of any row.
- `space` folds and unfolds a project. Projects where nothing runs start folded.
- `/` filters by project and instance name or folder, and keeps the project row of an instance it finds.
- `enter` (or a click on the selected row) opens an instance. On a project row, it opens the main checkout or the only instance; if the main checkout never ran and there are several instances, it unfolds the project and moves to the first instance.
- `u`, `d` and `r` on a project row act on all its instances, after one question that names them and shows each command. It takes `y` once you have seen every command (`↓` scrolls on a short screen). Instances the action does not fit (already running, folder gone) are left out, with the reason. If one command fails, the ones after it do not run, and the app prints them.

**A project.** Its services with mode, state, port and URL, then its **volume set** and **share**. `enter` on either opens a picker: the volume sets that exist for this project (from [`volumes --all`](/reference/cli/volumes#volumes-all)) or a new name, and `off`, `tailscale`, `tailscale-dns` or an IP address of this machine. `space` picks services; with none picked, an action applies to all. The line at the bottom shows the command `u` runs.

**All volumes** (`v`). Every Portler volume on this machine under its project, as in the project list: its set, whether a running or stopped container uses it, its size, and the instance it belongs to, also when that folder is gone. The selected volume shows its full name, its owner folder and the containers that use it.

## What each key runs

Commands run in the project's folder, on the normal screen, as if typed. When a command ends, press a key to return to the app (`q` or Ctrl-C quits). In `portler up -i`, a successful start closes the app with exit code 0 instead; a failed start keeps the app open.

Commands run without `PORTLER_VOLUME_SET` and `PORTLER_SHARE`, even when the shell that opened the app sets them, so the volume set and share are always the ones the app shows.

Flags a project started with (`--file`, `--prod`, `--no-setup`, `--image` pins) stay on `r`, on the app's own `down` then `up`, and when starting dead services. After `d` and then `u`, only `--file` stays, so a production stack comes back in development mode.

For a stack in Kubernetes, the app runs `down k8s` and leaves starting it to `portler up k8s`. The app does not stop and start a stack that runs only in containers with a new set or share; run `portler down` and `portler up [docker] -d` yourself.

| Key | Runs | Asks first |
| --- | --- | --- |
| `u` on a stopped project | `portler up -d [service...] [--volume-set <set>] [--share <target>] [--file <path>]` | no |
| `u` on a running project, same settings | `portler restart [docker] <service...> [--prod] [--no-setup] [--volume-set <set>] [--file <path>]` for the picked services that do not run (`up` refuses running ones), with `docker` in a stack started by `up docker` | no |
| `u` on a running project, new set or share | `portler down`, then `portler up -d …` with the new settings; if Portler cannot use Tailscale here, the project stays stopped | yes |
| `u` after that failed | the same `down` and `up` again (the stack may be half down) | yes |
| `u` on a project whose services all died | `portler restart`, which starts them as they ran (`--prod`, images, volume set); pick a service that did not run only after that | no |
| `u` with a new set or share while a service is dead | nothing: start it first (`backspace` clears the picks, then `u`) or run `portler down`, as `down` forgets how it ran | - |
| `u`, `d`, `r` on a project row | the same command in each of its instances | yes |
| `d` | `portler down [service...]` | yes |
| `r` | `portler restart [service...]` for services that ran; `u` starts the others | no |
| `l` (on a project's screen only) | `portler logs [service] --follow --tail 100 [--file <path>]` for the service under the cursor (move to **Volume set** or **Share** for all services). Ctrl-C ends the logs, then the app waits for a key | no |
| `x` on a volume | `portler volumes remove <volume>` in its owner folder | yes |
| `x` on a volume of a gone linked checkout | `portler volumes prune` in the checkout it came from, then `--yes`. This deletes the volumes of all gone checkouts of that source | yes, after the list |

The app never passes `--force`, and runs nothing while it reads the lists. It offers to remove only a volume that no container uses, running or stopped, and Portler checks again before it deletes anything. It offers nothing for a production volume (remove it with `--prod` in its folder), a volume without Portler's labels, or one whose folder is gone and was no linked checkout.

## Keys

| Key | Does |
| --- | --- |
| `↑` `↓`, `j` `k` | Move (in lists, also `PageUp`/`PageDown`, `Home`/`End`, `g`/`G`) |
| `enter`, `→` | Open a project (`enter` also picks a service, or changes the volume set or share) |
| `esc`, `q`, `←` | Back (`esc` clears an active filter first; on the first screen, `esc` and `q` quit) |
| `/` | Filter |
| `R` | Read the lists again (lists do not refresh by themselves; they reload at startup, after each command, and with `R`) |
| `space` | Fold or unfold a project; pick a service (on a project's screen) |
| `x`, `delete` | Remove the selected volume (on the volumes screen) |
| `c` | Copy the full folder: the main checkout's on a project row, else the instance's or the volume owner's |
| `backspace` | Clear the picked services, volume set and share (on a project's screen) |
| Ctrl-C | Quit |

The mouse wheel moves, and a click selects (a second click opens; on a project's screen, the first click on **Volume set** or **Share** opens the picker right away). Colors follow [`NO_COLOR`](https://no-color.org); the selection stays visible without them. The app uses the terminal's alternate screen, as `less` and `htop` do, and works in tmux and over SSH.

## Copying a path

`c` copies through the terminal (OSC 52), so it also works over SSH, and in tmux through tmux's own buffer. On this machine it also uses `pbcopy`, `wl-copy`, `xclip` or `clip.exe`. The line at the bottom then says `copied <path>`. A terminal does not answer whether it took the text: iTerm2 and some others ask for permission first or have it switched off. When nothing is known to take it, the line shows the path to select by hand. The app uses the mouse, so hold Shift (Option in Terminal.app and iTerm2) while you select.

## For tools and agents

Agents and scripts never use `-i`: they run the commands in the table above and read `--json`. `portler -i` always sets `PORTLER_INTERACTIVE_PORTLER` to a JSON array (the file and arguments that run that Portler), so setting this variable has no effect on `portler -i` or `portler up -i`. It only applies when you start `portler-interactive` by its own name, where you can set it to a command name such as `devportler`.
