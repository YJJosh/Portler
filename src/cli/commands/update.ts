import fs from 'node:fs/promises';
import { VERSION } from '../../constants.ts';
import { available, installKind, isNewer, latestVersion, NPM_UPDATE, replaceBinary, replaceProblem, saveCheck, sourceOf, sourceUrl } from '../../update/index.ts';
import type { ParsedArgs } from '../args.ts';

/** `portler update [--check]`. */
export async function commandUpdate(args: ParsedArgs): Promise<number> {
  const kind = installKind();
  if (kind === 'source') {
    process.stdout.write(`portler ${VERSION} runs from a source checkout; update it with git pull and npm run build.\n`);
    return 0;
  }
  const source = sourceOf(kind);
  const latest = await latestVersion(source, AbortSignal.timeout(30_000)).catch((error: Error) => {
    throw error.name === 'TimeoutError' ? new Error(`${sourceUrl(source)} did not answer within 30 s`) : error;
  });
  await saveCheck(source, { checkedAt: Date.now(), latest });
  if (!isNewer(latest, VERSION)) {
    process.stdout.write(`portler ${VERSION} is up to date.\n`);
    return 0;
  }
  if (args.check) {
    process.stdout.write(`${available(latest)}\n`);
    return 0;
  }
  if (kind === 'npm') {
    throw new Error(`portler ${latest} is available (you have ${VERSION}). This portler was installed with npm; update it with: ${NPM_UPDATE} (or npm install portler@latest in a project)`);
  }
  const target = await fs.realpath(process.execPath);
  const problem = await replaceProblem(target);
  if (problem) throw new Error(`cannot replace ${target}: ${problem}`);
  process.stdout.write(`Downloading portler ${latest} for ${process.platform}-${process.arch}\n`);
  await replaceBinary(target, latest);
  process.stdout.write(`Updated portler ${VERSION} to ${latest} at ${target}\nServices started before the update keep running the old version until they restart.\n`);
  return 0;
}
