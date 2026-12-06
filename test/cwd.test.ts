import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertServiceCwd } from '../src/config/index.ts';
import type { PortlerConfig, ServiceConfig } from '../src/types/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function project(yaml: string): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-cwd-')));
  dirs.push(dir);
  const projectDir = path.join(dir, 'app');
  await fs.mkdir(projectDir);
  await fs.writeFile(path.join(projectDir, 'portler.yml'), yaml);
  return projectDir;
}

function portler(projectDir: string, ...args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd: projectDir,
    env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(path.dirname(projectDir), 'global'), PORT: '45678', MARKERS: projectDir },
    encoding: 'utf8',
  });
}

describe('a service whose cwd is missing', () => {
  it('reports a filesystem error as itself, and only absence as missing', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-cwd-')));
    dirs.push(dir);
    const config = { projectDir: dir, filePath: path.join(dir, 'portler.yml') } as PortlerConfig;
    const check = (cwd: string) => () => assertServiceCwd(config, { name: 'api', cwd } as ServiceConfig);

    // A symlink loop: ELOOP for every user on every platform.
    await fs.symlink('loop-b', path.join(dir, 'loop-a'));
    await fs.symlink('loop-a', path.join(dir, 'loop-b'));
    assert.throws(check('loop-a/sub'), /cwd "loop-a\/sub" resolves to .*, which cannot be checked: ELOOP/);

    await fs.writeFile(path.join(dir, 'file'), 'x');
    assert.throws(check('file'), /which is not a directory\./);
    assert.throws(
      () => assertServiceCwd({ ...config, filePath: path.join(path.dirname(dir), 'portler.yml') }, { name: 'api', cwd: 'missing' } as ServiceConfig),
      /relative to the project root \(.*\), the folder Portler runs in, not to the folder of .*portler\.yml\.$/,
    );
  });

  it('is refused by up, setup and start before the project setup or any other step runs', async () => {
    const projectDir = await project(
      [
        // Absolute markers: a command run in any folder would leave them.
        'setup: node -e "require(\'fs\').writeFileSync(process.env.MARKERS + \'/project-setup-ran\', \'x\')"',
        'services:',
        '  api:',
        '    command: node -e ""',
        '    setup: node -e "require(\'fs\').writeFileSync(process.env.MARKERS + \'/api-setup-ran\', \'x\')"',
        '  svc:',
        '    cwd: does-not-exist',
        '    depends_on: [api]',
        '    command: node -e "require(\'fs\').writeFileSync(process.env.MARKERS + \'/started\', \'x\'); setInterval(() => {}, 1000)"',
        '    setup: node -e "require(\'fs\').writeFileSync(process.env.MARKERS + \'/setup-ran\', \'x\')"',
        '',
      ].join('\n'),
    );
    await fs.writeFile(path.join(projectDir, 'file'), 'not a folder');

    for (const args of [['up', '-d'], ['setup'], ['setup', 'svc'], ['start', 'svc']]) {
      const result = portler(projectDir, ...args);
      const label = args.join(' ');
      assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`);
      assert.match(
        result.stderr,
        /service "svc": cwd "does-not-exist" resolves to .*\/app\/does-not-exist, which does not exist\. cwd is relative to the project root/,
        label,
      );
      assert.doesNotMatch(result.stderr + result.stdout, /ENOENT|pid unknown/, label);
      for (const marker of ['project-setup-ran', 'api-setup-ran', 'setup-ran', 'started']) {
        await assert.rejects(fs.access(path.join(projectDir, marker)), `${label}: ${marker}`);
      }
    }
    assert.doesNotMatch(portler(projectDir, 'ps').stdout, /\b(api|svc)\b/);

    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  svc:\n    cwd: file\n    command: node -e ""\n');
    const result = portler(projectDir, 'up', '-d');
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /cwd "file" resolves to .*\/app\/file, which is not a directory/);
  });
});
