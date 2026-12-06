/**
 * schema/portler.schema.json is written by hand. These checks keep it in step with the
 * loader and keep the built-in presets to service keys.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { describe, it } from 'node:test';
import { parseYaml } from '../src/parse/yaml.ts';

interface SchemaNode {
  properties?: Record<string, unknown>;
  $defs?: Record<string, SchemaNode>;
}

const schema = JSON.parse(await fs.readFile(new URL('../schema/portler.schema.json', import.meta.url), 'utf8')) as SchemaNode;
const source = async (file: string) => fs.readFile(new URL(`../src/config/${file}`, import.meta.url), 'utf8');
const readKeys = (text: string, variable: string) => new Set([...text.matchAll(new RegExp(`\\b${variable}\\.([A-Za-z_][A-Za-z0-9_]*)`, 'g'))].map((match) => match[1]!));

describe('portler.yml JSON schema', () => {
  it('names every key the loader reads, and lists the same top-level and service keys it accepts', async () => {
    const rootKeys = readKeys((await Promise.all(['loader.ts', 'proxy.ts', 'volumes.ts'].map(source))).join('\n'), 'root');
    assert.ok(rootKeys.size > 10);
    for (const key of rootKeys) assert.ok(schema.properties?.[key], `top-level "${key}" is missing from the schema`);

    const service = schema.$defs!.service!.properties!;
    const serviceKeys = readKeys((await Promise.all(['loader.ts', 'docker.ts', 'k8s.ts', 'presets.ts'].map(source))).join('\n'), 'rawService');
    assert.ok(serviceKeys.has('use') && serviceKeys.has('exports'));
    for (const key of serviceKeys) assert.ok(service[key], `service key "${key}" is missing from the schema`);

    const { SERVICE_KEYS, TOP_LEVEL_KEYS } = await import('../src/config/loader.ts');
    assert.deepEqual([...TOP_LEVEL_KEYS].sort(), Object.keys(schema.properties!).sort());
    assert.deepEqual([...SERVICE_KEYS].sort(), Object.keys(service).sort());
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
