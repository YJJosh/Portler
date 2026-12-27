import fs from 'node:fs/promises';
import path from 'node:path';
import { assertNotGlobalFolder } from '../../state/index.ts';
import { detectProject } from '../detect.ts';
import { SAMPLE_PORTLER_YML } from '../sample.ts';

export async function commandInit(): Promise<number> {
  await assertNotGlobalFolder(process.cwd());
  for (const name of ['portler.yml', 'portler.yaml']) {
    // lstat: a dangling link counts as existing too.
    const existing = await fs.lstat(path.join(process.cwd(), name)).catch(() => undefined);
    if (existing) throw new Error(`${name} already exists${existing.isSymbolicLink() ? ' (as a link)' : ''}`);
  }

  const detected = await detectProject(process.cwd());
  // `wx`: never through a file or link that appears meanwhile.
  await fs.writeFile(path.join(process.cwd(), 'portler.yml'), detected?.yml ?? SAMPLE_PORTLER_YML, { encoding: 'utf8', flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'EEXIST' ? new Error('portler.yml already exists') : error;
  });
  if (detected) {
    process.stdout.write(`[portler] wrote portler.yml for: ${detected.found.join(', ')}\n`);
    for (const note of detected.notes) process.stdout.write(`[portler] ${note}\n`);
  } else {
    process.stdout.write('[portler] found no app it knows here, so it wrote a sample portler.yml to adapt\n');
  }
  return 0;
}
