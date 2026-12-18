# portler policy

Show this machine's [admin policy](/guide/admin-policy), and each mirror, CA, proxy and update setting with where it comes from.

```bash
portler policy [--json]
```

| Flag | Meaning |
| --- | --- |
| `--json` | Print one JSON value instead of the table |

The first line names the policy file and the settings it locks, or says there is none. Each row of the table is one setting:

| Column | Meaning |
| --- | --- |
| `SETTING` | `mirrors.urls`, `mirrors.images`, `ca_certs`, `proxy.https_proxy`, `proxy.http_proxy`, `proxy.all_proxy`, `proxy.no_proxy`, `updates.check`, `updates.self_update`, and `updates.message` when the policy sets one. A list has one row per rule or file, in the order they are tried |
| `VALUE` | The value. A login in a proxy URL shows as `***` |
| `SOURCE` | `policy (locked)`, `environment`, `user config`, `policy` or `built-in`; see [Precedence](/guide/admin-policy#precedence). Under a locked proxy, a proxy row the policy leaves out shows `(none)` from `policy (locked)` |

`--json` prints:

```json
{
  "policy": { "path": "/etc/portler/policy.yml", "from": "system", "locked": ["mirrors"] },
  "systemPath": "/etc/portler/policy.yml",
  "settings": [
    { "setting": "mirrors.urls", "value": "https://nodejs.org/dist/ -> https://mirror.corp.example/node/", "source": "policy (locked)" }
  ]
}
```

`policy` is `null` without a policy file; `from` is `PORTLER_POLICY_FILE` for a policy read from there.

`portler policy` stops with an error when the policy file is one Portler [does not run with](/guide/admin-policy#when-portler-stops), as every command but `help` and `--version` does. That includes a policy that is only [newer than this Portler reads](/guide/admin-policy#a-policy-newer-than-portler).
