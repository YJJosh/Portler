/**
 * schema/portler.schema.json is written by hand. These checks keep it in step with the
 * loader and keep the built-in presets to service keys.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { describe, it } from 'node:test';
import { parseYaml } from '../src/parse/yaml.ts';

interface SchemaNode {
  properties?: Record<string, SchemaNode>;
  patternProperties?: Record<string, unknown>;
  additionalProperties?: SchemaNode | boolean;
  oneOf?: SchemaNode[];
  $defs?: Record<string, SchemaNode>;
}

const schema = JSON.parse(await fs.readFile(new URL('../schema/portler.schema.json', import.meta.url), 'utf8')) as SchemaNode;
const source = async (file: string) => fs.readFile(new URL(`../src/config/${file}`, import.meta.url), 'utf8');
const readKeys = (text: string, variable: string) => new Set([...text.matchAll(new RegExp(`\\b${variable}\\.([A-Za-z_][A-Za-z0-9_]*)`, 'g'))].map((match) => match[1]!));

describe('portler.yml JSON schema', () => {
  it('needs services, or tasks, a top-level runtime or setup, as the loader does', async () => {
    const alternatives = (schema as { anyOf?: Array<{ required: string[] }> }).anyOf?.map((entry) => entry.required);
    assert.deepEqual(alternatives, [['services'], ['tasks'], ['runtime'], ['setup']]);
    assert.equal((schema as { required?: unknown }).required, undefined);
    const loader = await source('loader.ts');
    for (const key of ['tasks', 'runtime', 'setup']) assert.match(loader, new RegExp(`\\['${key}', 'portler `), `the loader takes ${key} instead of services`);
  });

  it('names every key the loader reads, and lists the same top-level and service keys it accepts', async () => {
    const rootKeys = readKeys((await Promise.all(['loader.ts', 'proxy.ts', 'volumes.ts'].map(source))).join('\n'), 'root');
    assert.ok(rootKeys.size > 10);
    for (const key of rootKeys) assert.ok(schema.properties?.[key], `top-level "${key}" is missing from the schema`);

    const service = schema.$defs!.service!.properties!;
    const serviceKeys = readKeys((await Promise.all(['loader.ts', 'docker.ts', 'k8s.ts', 'presets.ts'].map(source))).join('\n'), 'rawService');
    assert.ok(serviceKeys.has('use') && serviceKeys.has('exports'));
    for (const key of serviceKeys) assert.ok(service[key], `service key "${key}" is missing from the schema`);

    const { SERVICE_KEYS, TOP_LEVEL_KEYS } = await import('../src/config/keys.ts');
    assert.deepEqual([...TOP_LEVEL_KEYS].sort(), Object.keys(schema.properties!).sort());
    assert.deepEqual([...SERVICE_KEYS].sort(), Object.keys(service).sort());
  });

  it('lists the same keys as the loader in every nested block, and allows x- notes in the same ones', async () => {
    const { HEALTHCHECK_KEYS } = await import('../src/config/healthcheck.ts');
    const { BUILD_KEYS, DOCKER_KEYS } = await import('../src/config/docker.ts');
    const { K8S_KEYS, K8S_VOLUME_KEYS } = await import('../src/config/k8s.ts');
    const { PROXY_KEYS } = await import('../src/config/proxy.ts');
    const { SETUP_STEP_KEYS } = await import('../src/config/production.ts');
    const { SPEC_KEYS } = await import('../src/config/env-spec.ts');
    const { TASK_KEYS } = await import('../src/config/loader.ts');
    const service = schema.$defs!.service!.properties!;
    const docker = service.docker!.oneOf![2]!;
    const k8s = service.k8s!.oneOf![1]!;
    const dependency = (service.depends_on!.oneOf![2]!.additionalProperties as SchemaNode).oneOf![3]!;
    const blocks: Array<[string, SchemaNode, readonly string[], boolean]> = [
      ['healthcheck', schema.$defs!.healthcheck!.oneOf![1]!, HEALTHCHECK_KEYS, true],
      ['build', service.build!.oneOf![1]!, BUILD_KEYS, true],
      ['docker', docker, DOCKER_KEYS, true],
      ['docker.build', docker.properties!.build!.oneOf![1]!, BUILD_KEYS, true],
      ['k8s', k8s, K8S_KEYS, true],
      ['k8s.volume', k8s.properties!.volume!.oneOf![1]!, K8S_VOLUME_KEYS, true],
      ['depends_on.<service>', dependency, ['condition'], true],
      ['proxy', schema.properties!.proxy!, PROXY_KEYS, true],
      ['port_range', schema.properties!.port_range!, ['start', 'end'], true],
      ['prod', schema.properties!.prod!, ['setup', 'env', 'require', 'services'], false],
      ['services.<name>.prod', service.prod!, ['setup', 'env', 'command', 'require'], false],
      ['setup step', schema.$defs!.setupStep!.oneOf![1]!, SETUP_STEP_KEYS, false],
      ['env spec', schema.$defs!.envSpec!, SPEC_KEYS, false],
      ['tasks.<name>', (schema.properties!.tasks!.additionalProperties as SchemaNode).oneOf![1]!, TASK_KEYS, false],
    ];
    for (const [name, node, keys, notes] of blocks) {
      assert.deepEqual(Object.keys(node.properties!).sort(), [...keys].sort(), name);
      assert.equal(node.additionalProperties, false, name);
      assert.equal(Boolean(node.patternProperties?.['^x-']), notes, `${name}: x- notes`);
    }
    assert.deepEqual(service.dependsOn, service.depends_on);
  });

  it('describes the built-in presets as services', async () => {
    const service = schema.$defs!.service!.properties!;
    const dir = new URL('../presets/', import.meta.url);
    for (const file of await fs.readdir(dir)) {
      const preset = parseYaml(await fs.readFile(new URL(file, dir), 'utf8'));
      const { versions, ...keys } = preset as { versions: Record<string, Record<string, unknown> | null> };
      const versionKeys = Object.values(versions).flatMap((override) => Object.keys(override ?? {}));
      for (const key of [...Object.keys(keys), ...versionKeys]) assert.ok(service[key], `${file}: "${key}" is not a service key`);
    }
  });
});
