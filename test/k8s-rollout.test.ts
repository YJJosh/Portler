/** A failed rollout names why its pods did not start, not only "timed out". */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';
import { waitForRollout } from '../src/k8s/kubectl.ts';
import type { PortlerConfig } from '../src/types/index.ts';

// `rollout status` fails like a real timeout; `get pods` reports FAKE_PODS.
const kubectl = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('rollout')) {
  console.error('error: timed out waiting for the condition');
  process.exit(1);
}
if (args.includes('pods')) {
  if (process.env.FAKE_PODS === 'fail') process.exit(1);
  console.log(process.env.FAKE_PODS);
}
`;

let dir = '';
let savedPath: string | undefined;
const cluster = { type: 'unknown', context: 'lab' } as never;
const config = { k8sNamespace: 'ns' } as PortlerConfig;
const pods = (...waiting: Array<{ reason: string; message?: string }>) =>
  JSON.stringify({ items: [{ status: { containerStatuses: waiting.map((state) => ({ state: { waiting: state } })) } }] });

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-rollout-'));
  await fs.writeFile(path.join(dir, 'kubectl'), kubectl, { mode: 0o755 });
  savedPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
});

afterEach(async () => {
  process.env.PATH = savedPath;
  delete process.env.FAKE_PODS;
  await fs.rm(dir, { recursive: true, force: true });
});

it('names why the pod did not start, with the image hint only for a pull failure, else keeps the rollout error', async () => {
  const rows: Array<[string, string, RegExp[], RegExp?]> = [
    ['image pull', pods({ reason: 'ImagePullBackOff', message: 'Back-off pulling image "app:latest"\nmore' }),
      [/web's pod did not start: ImagePullBackOff: Back-off pulling image "app:latest"$/m, /must pull it from a registry/]],
    ['crash loop', pods({ reason: 'CrashLoopBackOff' }, { reason: 'ContainerCreating' }),
      [/web's pod did not start: CrashLoopBackOff$/m], /registry|ContainerCreating/],
    ['pods unreadable', 'fail', [/^command failed \(exit 1\): kubectl .*rollout status/], /did not start/],
    ['no pods', pods(), [/^command failed \(exit 1\): kubectl .*rollout status/], /did not start/],
  ];
  for (const [name, value, present, absent] of rows) {
    process.env.FAKE_PODS = value;
    await assert.rejects(waitForRollout(cluster, config, 'web', 'web'), (error: Error) => {
      for (const pattern of present) assert.match(error.message, pattern, name);
      if (absent) assert.doesNotMatch(error.message, absent, name);
      return true;
    });
  }
});
