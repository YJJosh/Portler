import './own-global-dir.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { startPhase } from '../src/cli/commands/up.ts';
import { loadConfig } from '../src/config/loader.ts';

let dir: string;
let savedPath: string | undefined;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-docker-start-')));
  savedPath = process.env.PATH;
});

afterEach(async () => {
  process.env.PATH = savedPath;
  await fs.rm(dir, { recursive: true, force: true });
});

// A `docker` that owns the project network and runs the container as `run` says. `inspect` reports the container
// `new` running once `run` has made it, or `old`, of an earlier run, until the `docker run` script removes it.
async function fakeDocker(run: string, { stale = false } = {}): Promise<void> {
  const bin = path.join(dir, 'bin');
  await fs.mkdir(bin, { recursive: true });
  // Portler's own inspects ask for JSON; the `docker run` script's for "<id> <owner>".
  const running = (id: string) =>
    `case "$*" in *'{"id"'*) printf '{"id":"${id}","labels":{"portler.project":"%s","portler.service":"db"},"running":true}\\n' '${dir}' ;; *) echo '${id} ${dir}' ;; esac`;
  await fs.writeFile(
    path.join(bin, 'docker'),
    [
      '#!/bin/sh',
      'case "$1" in',
      `  network) case "$*" in *'{"id"'*) printf '{"id":"n","labels":{"portler.project":"%s"}}\\n' '${dir}' ;; *) echo '${dir}' ;; esac ;;`,
      `  run) ${run} ;;`,
      `  inspect) if [ -e '${dir}/new' ]; then ${running('new')}; elif [ -e '${dir}/stale' ]; then ${running('old')}; else echo 'Error: No such object' >&2; exit 1; fi ;;`,
      `  stop|rm) rm -f '${dir}/new' '${dir}/stale' ;;`,
      '  ps) ;;',
      // The `docker run` script finds its volume labelled as this project's; Portler's own checks find none yet.
      `  volume) case "$*" in *'index .Labels'*) echo '${dir}' ;; *) echo 'Error: No such volume' >&2; exit 1 ;; esac ;;`,
      "  *) echo 'Error: No such object' >&2; exit 1 ;;",
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  if (stale) await fs.writeFile(path.join(dir, 'stale'), '');
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
}

async function project(extra = ''): Promise<Awaited<ReturnType<typeof loadConfig>>> {
  await fs.writeFile(path.join(dir, 'portler.yml'), `services:\n  db:\n    image: example/db\n${extra}`);
  return loadConfig(dir);
}

describe('a Docker service counts as started once its container runs', () => {
  it('fails with the exit code and the last log lines when the container exits at once, even with a check that passes', async () => {
    await fakeDocker("echo 'FATAL: data directory has wrong ownership' >&2; exit 3");
    const config = await project('    healthcheck: {command: "true"}\n');
    await assert.rejects(
      startPhase(config, 'docker', ['db'], { detach: true }),
      /^Error: service "db" exited during startup \(exit code 3\)\. The last lines of its log:\n {2}FATAL: data directory has wrong ownership\nThe full output is in .*db\.log/,
    );
  });

  it('waits for the container a slow image pull delays, then reports it started', async () => {
    await fakeDocker(`sleep 1; touch '${dir}/new'; exec sleep 30`);
    const config = await project();
    const startedAt = Date.now();
    const stack = await startPhase(config, 'docker', ['db'], { detach: true });
    try {
      assert.ok(Date.now() - startedAt >= 1_000, 'startup waited for the container');
      await fs.access(path.join(dir, 'new'));
    } finally {
      await stack.teardown({ keepAdopted: false });
    }
  });

  it('ends the wait for a container that does not run within the healthcheck timeout, which counts from the spawn', async () => {
    await fakeDocker('exec sleep 30');
    const config = await project('    healthcheck: {command: "true", timeout_ms: 600}\n');
    const startedAt = Date.now();
    await assert.rejects(startPhase(config, 'docker', ['db'], { detach: true }), /service "db" was not ready after 1s: its container did not run yet/);
    assert.ok(Date.now() - startedAt < 5_000, 'it did not wait for the shell');
  });

  it('ends a start that missed its timeout, so a sibling waiting for the same volume set does not hang', async () => {
    await fakeDocker('exec sleep 30');
    await fs.writeFile(
      path.join(dir, 'portler.yml'),
      [
        'services:',
        '  db:',
        '    image: example/db',
        '    volumes: ["@pgdata:/data"]',
        '    healthcheck: {command: "true", timeout_ms: 600}',
        '  cache:',
        '    image: example/cache',
        '    volumes: ["@redis:/data"]',
        '    healthcheck: {command: "true", timeout_ms: 600}',
        '',
      ].join('\n'),
    );
    const startedAt = Date.now();
    await assert.rejects(startPhase(await loadConfig(dir), 'docker', ['db', 'cache'], { detach: true }), /was not ready after 1s: its container did not run yet/);
    assert.ok(Date.now() - startedAt < 8_000, 'neither start waited for the other');
  });

  it('does not take a container of an earlier run, still running under the name, for the new one', async () => {
    await fakeDocker("sleep 1; echo 'boom' >&2; exit 4", { stale: true });
    const config = await project();
    await assert.rejects(startPhase(config, 'docker', ['db'], { detach: true }), /service "db" exited during startup \(exit code 4\)/);
  });
});
