import './own-global-dir.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { holdersOfOldPorts, portUseReader } from '../src/cli/moved-ports.ts';
import { loadConfig } from '../src/config/index.ts';
import { makeAssignment, servicesToAllocate } from '../src/ports/index.ts';

it('a service records the ports of the services it uses, and is named once one has another port', async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-moved-')));
  try {
    await fs.writeFile(path.join(dir, 'portler.yml'), `services:
  db: {image: "postgres:17", port: 5432}
  api: {image: "example/api", port: 4000, env: {DATABASE: "\${db.address}"}, depends_on: db}
  migrate: {command: "sleep 1", env: {DATABASE: "\${db.address}"}}
  job: {command: "sleep 1", depends_on: db}
  web: {command: "sleep 1", port: 3000, env: {API: "\${api.url}", OWN: "\${self.url}"}}
  reader: {command: "echo $PORTLER_API_URL"}
  alone: {command: "echo $PORTLER_API_DESIRED_PORT $PORTLER_API_URLS", env: {TEXT: "db api 20000 20001 20003 20004", WANTED: "\${api.desired_port}"}}
`);
    const config = await loadConfig(dir);
    const assignmentsOf = (ports: Record<string, number>) => Object.fromEntries(servicesToAllocate(config).map((service) => [service.name, makeAssignment(service, ports[service.name]!)]));
    const before = assignmentsOf({ db: 28101, api: 28102, web: 28103 });
    const portsUsedBy = portUseReader(config, before, {});
    const running = Object.fromEntries(Object.values(config.services).map((service) => [service.name, { usesPorts: portsUsedBy(service) }]));
    // The api container reaches db by its container name and container port, which stay the same.
    assert.deepEqual(running, {
      db: { usesPorts: {} }, api: { usesPorts: {} }, migrate: { usesPorts: { db: 28101 } },
      job: { usesPorts: { db: 28101 } }, web: { usesPorts: { api: 28102 } }, reader: { usesPorts: { api: 28102 } }, alone: { usesPorts: {} },
    });

    const names = new Set(Object.keys(running));
    assert.deepEqual(holdersOfOldPorts(running, names, before), { holders: [], moved: [] });
    const after = assignmentsOf({ db: 28111, api: 28112, web: 28113 });
    assert.deepEqual(holdersOfOldPorts(running, names, after), {
      holders: ['migrate', 'job', 'web', 'reader'], moved: [{ name: 'db', from: 28101, to: 28111 }, { name: 'api', from: 28102, to: 28112 }],
    });
    // Neither a service that does not run nor an entry of an older Portler counts.
    assert.deepEqual(holdersOfOldPorts({ web: {}, job: running.job! }, new Set(['api']), after), { holders: [], moved: [] });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
