import assert from 'node:assert/strict';
import { closeSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { writeManifestFiles } from '../src/k8s/render.ts';
import { openServiceLog, serviceLogPath } from '../src/process/logs.ts';
import { portlerDir, runtimeEnvPath, writeRuntimeEnv } from '../src/state/index.ts';

let projectDir: string;
let previousUmask: number;

beforeEach(async () => {
  // A typical shared-group umask: without explicit modes, files would be 0664 in 0775 folders.
  previousUmask = process.umask(0o002);
  projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-private-')));
});

afterEach(async () => {
  process.umask(previousUmask);
  await fs.rm(projectDir, { recursive: true, force: true });
});

async function mode(file: string): Promise<number> {
  return (await fs.stat(file)).mode & 0o777;
}

describe('files under .portler/ that hold secrets are owner-only', () => {
  it('runtime.env, also when an older Portler left it readable', async () => {
    await writeRuntimeEnv(projectDir, { TOKEN: 'secret' });
    assert.equal(await mode(portlerDir(projectDir)), 0o700);
    assert.equal(await mode(runtimeEnvPath(projectDir)), 0o600);

    await fs.chmod(runtimeEnvPath(projectDir), 0o644);
    await fs.chmod(portlerDir(projectDir), 0o775);
    await writeRuntimeEnv(projectDir, { TOKEN: 'secret' });
    assert.equal(await mode(runtimeEnvPath(projectDir)), 0o600);
    assert.equal(await mode(portlerDir(projectDir)), 0o700, 'and the folder, which guards the logs and manifests in it');
  });

  it('service logs', async () => {
    const log = serviceLogPath(projectDir, 'api');
    closeSync(openServiceLog(log));
    assert.equal(await mode(log), 0o600);
    assert.equal(await mode(path.dirname(log)), 0o700);
  });

  it('rendered Kubernetes manifests', async () => {
    const dir = await writeManifestFiles(projectDir, { files: [{ fileName: 'api.yml', text: 'kind: Deployment\n' }], names: new Map(), baseEnv: {} });
    assert.equal(await mode(dir), 0o700);
    assert.equal(await mode(path.join(dir, 'api.yml')), 0o600);
  });
});
