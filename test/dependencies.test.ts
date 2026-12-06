import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeDependsOn } from '../src/config/dependencies.ts';
import { dependencyLevels, expandAndOrderServices } from '../src/cli/services.ts';
import type { DependencyConfig, PortlerConfig, ServiceConfig } from '../src/types/index.ts';

describe('normalizeDependsOn', () => {
  it('normalizes strings, arrays, objects and compose-style aliases to started or ready', () => {
    const ready = (...names: string[]): DependencyConfig[] => names.map((service) => ({ service, condition: 'ready' }));
    const cases: Array<[unknown, DependencyConfig[]]> = [
      [undefined, []],
      [null, []],
      ['postgres', ready('postgres')],
      [['postgres', 'redis'], ready('postgres', 'redis')],
      [{ postgres: 'started', redis: 'ready' }, [{ service: 'postgres', condition: 'started' }, ...ready('redis')]],
      [{ a: 'healthy', b: 'service_healthy' }, ready('a', 'b')],
      [{ a: null, b: true, c: {} }, ready('a', 'b', 'c')],
      [{ a: { condition: 'started' } }, [{ service: 'a', condition: 'started' }]],
    ];
    for (const [raw, expected] of cases) assert.deepEqual(normalizeDependsOn(raw, 'api'), expected, JSON.stringify(raw));
  });

  it('rejects non-string items, unknown conditions and invalid shapes', () => {
    const cases: Array<[unknown, RegExp]> = [
      [['postgres', 42], /must only contain service names/],
      [{ a: 'sideways' }, /condition must be started or ready/],
      [42, /must be a string, array, or object/],
      [{ a: 42 }, /must be a string or object/],
    ];
    for (const [raw, error] of cases) assert.throws(() => normalizeDependsOn(raw, 'api'), error, JSON.stringify(raw));
  });
});

function makeConfig(services: Record<string, string[]>): PortlerConfig {
  const service = (name: string, deps: string[]): ServiceConfig => ({
    name, cwd: '.', portEnv: [], env: {}, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', preferDeclaredPort: false,
    dependsOn: deps.map((dep) => ({ service: dep, condition: 'ready' })),
  });
  return {
    filePath: '/project/portler.yml', projectDir: '/project', useEnv: [], env: {}, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http',
    portRange: { start: 51000, end: 59999 }, preferDeclaredPort: false, dockerNetwork: 'portler-net', volumeRoot: '/project', volumes: [],
    k8sNamespace: 'portler-test',
    services: Object.fromEntries(Object.entries(services).map(([name, deps]) => [name, service(name, deps)])),
  };
}

const stack = makeConfig({ frontend: ['backend'], backend: ['postgres', 'redis'], postgres: [], redis: [] });

describe('expandAndOrderServices', () => {
  it('orders dependency-first, expands requested roots, and visits shared dependencies once', () => {
    const order = expandAndOrderServices(stack, []);
    assert.equal(order.length, 4);
    assert.ok(order.indexOf('postgres') < order.indexOf('backend'));
    assert.ok(order.indexOf('redis') < order.indexOf('backend'));
    assert.ok(order.indexOf('backend') < order.indexOf('frontend'));
    assert.deepEqual(expandAndOrderServices(stack, ['backend']), ['postgres', 'redis', 'backend']);
    assert.deepEqual(expandAndOrderServices(stack, ['redis']), ['redis'], 'leaves out unrelated services');

    const diamond = makeConfig({ top: ['left', 'right'], left: ['base'], right: ['base'], base: [] });
    assert.deepEqual(expandAndOrderServices(diamond, ['top']), ['base', 'left', 'right', 'top']);
  });

  it('throws on unknown requested services and dependency cycles', () => {
    assert.throws(() => expandAndOrderServices(stack, ['nope']), /unknown service "nope"/);
    assert.throws(() => expandAndOrderServices(makeConfig({ a: ['b'], b: ['a'] }), []), /dependency cycle includes service/);
  });
});

describe('dependencyLevels', () => {
  it('groups independent services into concurrent levels, ignoring dependencies outside the selection', () => {
    assert.deepEqual(dependencyLevels(stack, expandAndOrderServices(stack, [])), [['postgres', 'redis'], ['backend'], ['frontend']]);
    assert.deepEqual(dependencyLevels(stack, ['backend']), [['backend']]);
  });
});
