# Admin policy

An admin can give every user of a machine the same mirrors, CA files and proxy, and turn Portler's update notice and self-update off, with one file. Portler reads it on every command. Users see what it sets with [`portler policy`](/reference/cli/policy).

## The file

| System | Path |
| --- | --- |
| Linux | `/etc/portler/policy.yml` |
| macOS | `/Library/Application Support/Portler/policy.yml` |

```yaml
version: 1
network:
  mirrors:
    urls:
      "https://nodejs.org/dist/": "https://mirror.corp.example/node/"
    images:
      "docker.io/": "mirror.corp.example/docker-remote/"
  ca_certs: [/etc/ssl/certs/corp-root.pem]
  proxy:
    https: http://proxy.corp.example:3128
    no_proxy: [corp.example, 10.0.0.0/8]
  locked: [mirrors]
updates:
  check: false
  self_update: false
  message: Portler updates come with the company's software center.
```

| Key | Meaning |
| --- | --- |
| `version` | Required. `1` |
| `network.mirrors.urls`, `network.mirrors.images` | [Mirror rules](/guide/mirrors#mirrors) and [image rules](/guide/mirrors#docker-images), as in the user config. A Debian mirror for generated images is a URL rule, as there |
| `network.ca_certs` | PEM files of CAs to trust. A relative path is relative to the policy's folder, and `~` is the home folder of each user who runs Portler. Portler does not check who can change these files: keep them where only root can, as every user's downloads trust what they hold |
| `network.proxy.https`, `.http`, `.no_proxy` | The proxy, as in the user config. Without a login: every user can read the file |
| `network.locked` | `mirrors` and `proxy`: the settings named here come [first](#precedence), before the environment and the user config. A locked proxy is the whole proxy setting |
| `updates.check` | `false`: no [notice](/reference/cli/update#new-release-notice) of a new release, and no daily lookup for it |
| `updates.self_update` | `false`: [`portler update`](/reference/cli/update) refuses to replace the binary, and [`portler interactive install`](/reference/cli/interactive) and the question of `portler -i` to download the interactive app. `portler update --check` still works, and an app that is already installed still opens |
| `updates.message` | What `portler update`, `portler interactive install`, the notice and the [update hint under an error](/reference/versions#when-a-project-needs-another-portler) say instead of updating when `self_update` is `false` |

A policy holds no logins, as every user can read it. Logins stay in each user's [config](/guide/mirrors#the-user-config) or `~/.netrc`.

### When Portler stops

Portler runs no command (other than `help`, `--help` and `--version`) and names the problem when the policy:

- or its folder does not belong to root, can be changed by anyone but its owner (also through a macOS access control list), or is a symlink;
- cannot be read, or is not valid YAML;
- has a key Portler does not know, or a `version` newer than this Portler reads (but see below).

So a policy never half applies, and no other user can write one.

### A policy newer than Portler

When the only problem is a whole-number `version` newer than this Portler reads, Portler runs in a limited mode (any other problem — owner, mode, symlink, YAML, or a non-whole-number `version` — still stops every command):

- **Commands that still run:** `portler update` (and `update --check`), `down`, `ps`, and `logs` — so the machine can update Portler and stop running services. `portler interactive` and `portler -i` run too. Every other command stops and tells you to update Portler.
- **Policy network settings do not apply:** unknown keys are skipped, and no mirror rule, CA file, or proxy from the policy applies (locked or not). `update`, `down`, `ps` and `logs` print a warning about this.
- **How `portler update` downloads:** it uses the environment and user config as if there were no policy, and still checks `SHA256SUMS`. If a locked policy proxy was the only way out of the network, the update cannot connect and an admin must install Portler another way.
- **`updates.self_update` still counts:** Portler reads it as in version 1 so an admin who turned `portler update` off is not surprised. `portler interactive install` follows `false`, and also refuses when `self_update` is `true` or absent (update Portler first).

| `updates.self_update` in the newer policy | `portler update` |
| --- | --- |
| Absent (and no `updates` key Portler does not know), or `true` | Updates, with the warning |
| `false` | Refuses with the policy's `message`, as in version 1 |
| Empty, another value, or an `updates` key Portler does not know | Refuses and says it cannot read the setting |

`update --check` only looks and always works. The [new release notice](/reference/cli/update#new-release-notice) stays off while the policy is too new, because the warning already says to update. Future policy versions must keep `updates.self_update` and `updates.message` unchanged and add new `updates` keys only where refusing the update is the safe fallback for older Portler releases.

To try a policy without root, point `PORTLER_POLICY_FILE` at it. Portler reads it only when the system file does not exist, and it must belong to root or you. It is a test aid, not a way around the system file.

## Precedence

Every mirror, CA and proxy setting comes from up to four places, in this order:

1. **The policy, for a setting it lists in `locked`.**
2. **The environment:** `PORTLER_URL_REPLACEMENTS`, `PORTLER_IMAGE_REPLACEMENTS`, `PORTLER_CA_CERTS`, `NODE_EXTRA_CA_CERTS`, `HTTPS_PROXY` and the others on [Proxies and mirrors](/guide/mirrors).
3. **The user config:** `~/.portler/config.yml`, or the file `PORTLER_CONFIG` names.
4. **The policy, for a setting it does not lock:** a default for the machine, which each user can override.

`portler.yml` is none of them: a mirror, a CA or a proxy is about the machine's network, not the app.

How each setting uses the order:

| Setting | From the places in order |
| --- | --- |
| Mirror rules, image rules | All rules, the first place's first. The first rule that matches a URL or image wins |
| CA files | All files of every place. None removes another's |
| Proxy URLs (`https`, `http`) | Each from the first place that sets it. `ALL_PROXY` in the environment counts as both, so the places after it set neither |
| `no_proxy` | From the first place that sets it |

So a locked mirror rule wins for the URLs it matches, and other places can still add rules for other URLs. A locked proxy is the whole proxy setting, `no_proxy` included: the environment's and the user's proxy variables and `proxy:` then count for nothing.

The same holds for mise, but `mise:` entries that run a language's own package manager (`mise:npm:`, `mise:pipx:`, `mise:cargo:`, `mise:go:`, `mise:gem:`) also read that tool's own proxy and registry settings (such as `~/.npmrc` or `PIP_PROXY`), which the policy does not control.

The `updates` settings are not in this order: a `false` there holds, whatever the environment says. `PORTLER_NO_UPDATE_CHECK` and the other ways to turn the notice off still work when the policy leaves `check` alone or sets it to `true`.

## See what applies

```bash
portler policy
```

```text
Admin policy: /etc/portler/policy.yml; locked: mirrors

SETTING              VALUE                                                          SOURCE
-------------------  -------------------------------------------------------------  ---------------
mirrors.urls         https://nodejs.org/dist/ -> https://mirror.corp.example/node/  policy (locked)
mirrors.images       docker.io/ -> mirror.corp.example/docker-remote/               policy (locked)
ca_certs             /etc/ssl/certs/corp-root.pem                                   policy
proxy.https_proxy    http://proxy.corp.example:3128                                 policy
proxy.http_proxy     (none)                                                         built-in
proxy.all_proxy      (none)                                                         built-in
proxy.no_proxy       corp.example,10.0.0.0/8                                        policy
updates.check        false                                                          policy
updates.self_update  false                                                          policy
updates.message      Portler updates come with the company's software center.       policy
```

See [`portler policy`](/reference/cli/policy).
