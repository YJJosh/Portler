import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadBaseEnv, loadConfig } from '../src/config/loader.ts';
import { buildGeneratedEnv } from '../src/env/generate.ts';
import { buildPrintableEnv, buildServiceEnv } from '../src/env/service.ts';
import { parseDotEnv } from '../src/parse/dotenv.ts';
import { allocateAssignments, releasePorts } from '../src/ports/allocate.ts';
import { readState, runtimeEnvPath, writeRuntimeEnv, writeState } from '../src/state/index.ts';

const PORTLER_YML = `use_env: .env
services:
  postgres:
    image: postgres:16-alpine
    port: 5432
  backend:
    command: npm run dev
    port: 4000
    port_env: PORT
    depends_on: [postgres]
    env:
      DATABASE_URL: postgres://app:app@localhost:\${postgres.port}/app
      CORS_ALLOWED_ORIGIN: frontend.url
  frontend:
    command: npm run dev
    port: 3000
    port_env: PORT
    depends_on: [backend]
`;

describe('integration: config load -> port allocate -> env generate', () => {
  let previousGlobalDir: string | undefined;
  let globalDir: string;
  let projectDir: string;

  before(async () => {
    previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
    globalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-global-'));
    process.env.PORTLER_GLOBAL_DIR = globalDir;

    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-app-'));
    await fs.writeFile(path.join(projectDir, 'portler.yml'), PORTLER_YML, 'utf8');
    await fs.writeFile(path.join(projectDir, '.env'), 'APP_SECRET=from-dotenv\n', 'utf8');
  });

  after(async () => {
    if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
    else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
    await fs.rm(globalDir, { recursive: true, force: true });
    await fs.rm(projectDir, { recursive: true, force: true });
  });

  it('runs the full local flow with stable port reuse', async () => {
    const config = await loadConfig(projectDir);
    assert.ok(config.services.postgres?.docker, 'postgres should be a Docker service');
    assert.equal(config.services.backend?.docker, undefined, 'a local service has no Docker config');
    const baseEnv = await loadBaseEnv(config);

    const serviceNames = ['postgres', 'backend', 'frontend'];
    const assignments = await allocateAssignments(config, null, serviceNames, new Set());
    const ports = serviceNames.map((name) => assignments[name]!.port);
    assert.equal(new Set(ports).size, 3, 'ports must be unique');
    for (const port of ports) {
      assert.ok(port >= config.portRange.start && port <= config.portRange.end, `port ${port} out of range`);
    }

    const generatedEnv = buildGeneratedEnv(assignments);
    const backend = config.services.backend!;
    const { env, explicitKeys } = buildServiceEnv(config, backend, baseEnv, generatedEnv, assignments);
    assert.equal(env.DATABASE_URL, `postgres://app:app@localhost:${assignments.postgres!.port}/app`);
    assert.equal(env.CORS_ALLOWED_ORIGIN, assignments.frontend!.url);
    assert.equal(env.PORT, String(assignments.backend!.port));
    assert.equal(env.APP_SECRET, 'from-dotenv');
    assert.ok(explicitKeys.has('APP_SECRET'));

    await writeState(projectDir, assignments);
    const state = await readState(projectDir);
    assert.equal(state?.project, projectDir);

    // A state file copied from another checkout is not this project's cache, and not broken either.
    await fs.writeFile(path.join(projectDir, '.portler', 'state.json'), JSON.stringify({ ...state, project: '/some/other/checkout' }), 'utf8');
    assert.equal(await readState(projectDir), null);
    await fs.writeFile(path.join(projectDir, '.portler', 'state.json'), JSON.stringify({ ...state, services: [] }), 'utf8');
    await assert.rejects(readState(projectDir), /invalid Portler state file/);
    await writeState(projectDir, assignments);

    await writeRuntimeEnv(projectDir, buildPrintableEnv(config, backend, generatedEnv, assignments));
    const runtimeEnv = parseDotEnv(await fs.readFile(runtimeEnvPath(projectDir), 'utf8'));
    assert.equal(runtimeEnv.DATABASE_URL, env.DATABASE_URL);
    assert.equal(runtimeEnv.PORTLER_BACKEND_URL, assignments.backend!.url);

    const second = await allocateAssignments(config, await readState(projectDir), serviceNames, new Set());
    for (const name of serviceNames) {
      assert.equal(second[name]!.port, assignments[name]!.port, `port for ${name} should be stable`);
    }

    await releasePorts(projectDir);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(globalDir, 'ports.json'), 'utf8')).ports, {});
  });
});
