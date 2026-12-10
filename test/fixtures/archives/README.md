# Archive fixtures

The same small tool folder (`top/bin/tool`, `top/bin/alias -> ../lib/text.txt`, `top/lib/text.txt`, 8000 random bytes in `top/lib/random.bin`) packed four ways, for test/runtime-archive.test.ts:

| File | Made with |
| --- | --- |
| `tool.tar.xz` | `xz -6 --check=crc64` |
| `tool-blocks.tar.xz` | `xz -9e --check=sha256 --block-size=4KiB -T1` (25 blocks) |
| `tool-crc32.tar.xz` | `xz -0 --check=crc32` |
| `tool.zip` | Python's `zipfile`: Unix modes, deflated and stored files, a symlink |

The tar is `tar --format=ustar --owner=0 --group=0 --sort=name --mtime=2026-01-01 -cf tool.tar top`.
