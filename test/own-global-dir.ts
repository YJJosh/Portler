/**
 * Imported by a test file that writes pids.json in-process (and with it the copy in the global folder) or touches the
 * port registry: the whole file gets its own temp global folder, so a file run alone never writes to `~/.portler`.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before } from 'node:test';

const saved = process.env.PORTLER_GLOBAL_DIR;
let dir: string | undefined;

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-global-'));
  process.env.PORTLER_GLOBAL_DIR = dir;
});

after(async () => {
  if (saved === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = saved;
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});
