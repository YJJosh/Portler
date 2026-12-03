import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatYaml } from '../src/parse/yaml-format.ts';
import { YamlParseError } from '../src/parse/errors.ts';
import { parseYaml } from '../src/parse/yaml.ts';

describe('parseYaml', () => {
  it('parses nested mappings by indentation', () => {
    const text = ['services:', '  api:', '    command: npm run dev', '    port: 4000'].join('\n');
    assert.deepEqual(parseYaml(text), {
      services: { api: { command: 'npm run dev', port: 4000 } },
    });
  });

  it('parses scalar types', () => {
    const text = [
      'a: true',
      'b: false',
      'c: null',
      'd: ~',
      'e: 42',
      'f: -7',
      'g: 3.14',
      'h: plain string',
      'i: ""',
    ].join('\n');
    assert.deepEqual(parseYaml(text), {
      a: true,
      b: false,
      c: null,
      d: null,
      e: 42,
      f: -7,
      g: 3.14,
      h: 'plain string',
      i: '',
    });
  });

  it('parses quoted strings, keeping colons and hashes', () => {
    const text = ['a: "postgres://user:pass@host:5432/db"', "b: 'it''s quoted'", 'c: "with # hash"'].join('\n');
    assert.deepEqual(parseYaml(text), {
      a: 'postgres://user:pass@host:5432/db',
      b: "it's quoted",
      c: 'with # hash',
    });
  });

  it('parses unquoted values containing colons (URL-style)', () => {
    assert.deepEqual(parseYaml('url: http://localhost:3000'), { url: 'http://localhost:3000' });
  });

  it('strips comments (full-line and trailing)', () => {
    const text = ['# heading', 'a: 1 # trailing', 'b: "quoted # kept"'].join('\n');
    assert.deepEqual(parseYaml(text), { a: 1, b: 'quoted # kept' });
  });

  it('parses block sequences of scalars', () => {
    const text = ['depends_on:', '  - postgres', '  - redis'].join('\n');
    assert.deepEqual(parseYaml(text), { depends_on: ['postgres', 'redis'] });
  });

  it('parses inline arrays and objects', () => {
    const text = ['arr: [1, two, "three, four"]', 'obj: {a: 1, b: [2, 3]}', 'empty_arr: []', 'empty_obj: {}'].join('\n');
    assert.deepEqual(parseYaml(text), {
      arr: [1, 'two', 'three, four'],
      obj: { a: 1, b: [2, 3] },
      empty_arr: [],
      empty_obj: {},
    });

  it('parses flow collections as block sequence items', () => {
    const text = ['steps:', '  - {run: npm install, if_missing: node_modules}', '  - [a, {b: c}]', '  - plain: {x: 1}'].join('\n');
    assert.deepEqual(parseYaml(text), {
      steps: [{ run: 'npm install', if_missing: 'node_modules' }, ['a', { b: 'c' }], { plain: { x: 1 } }],
    });
  });
  });

  it('parses a bare key as null when nothing nests under it', () => {
    assert.deepEqual(parseYaml('key:'), { key: null });
  });

  it('handles dedenting back to shallower levels', () => {
    const text = ['a:', '  b:', '    c: 1', '  d: 2', 'e: 3'].join('\n');
    assert.deepEqual(parseYaml(text), { a: { b: { c: 1 }, d: 2 }, e: 3 });
  });

  it('ignores blank lines and a UTF-8 BOM', () => {
    assert.deepEqual(parseYaml('﻿a: 1\r\n\r\nb: 2\r\n'), { a: 1, b: 2 });
  });

  it('rejects tab indentation', () => {
    assert.throws(() => parseYaml('a:\n\tb: 1', 'portler.yml'), /portler\.yml:2: tab character used for indentation/);
  });

  it('rejects lines without a key/value separator', () => {
    assert.throws(() => parseYaml('just some text'), /the top level of the file must be a mapping of "key: value" pairs/);
  });

  it('rejects empty keys', () => {
    assert.throws(() => parseYaml(': value'), /empty keys are not supported/);
  });

  it('rejects array items that are not nested under a key', () => {
    const text = ['key: value', '- item'].join('\n');
    assert.throws(() => parseYaml(text), /unexpected "-" sequence item inside a mapping/);
  });

  it('rejects mapping entries mixed into an array block', () => {
    const text = ['key:', '  - item', '  nested: 1'].join('\n');
    assert.throws(() => parseYaml(text), /bad indentation/);
  });

  it('parses a realistic portler.yml document', () => {
    const text = [
      'use_env: .env',
      '',
      'services:',
      '  postgres:',
      '    image: postgres:16-alpine',
      '    port: 5432',
      '    env:',
      '      POSTGRES_USER: app',
      '    volumes:',
      "      - '@postgres-data:/var/lib/postgresql/data'",
      '  backend:',
      '    command: npm run dev',
      '    port: 4000',
      '    depends_on:',
      '      - postgres',
      '    env:',
      '      DATABASE_URL: postgres://app:app@localhost:${postgres.port}/app',
    ].join('\n');

    assert.deepEqual(parseYaml(text), {
      use_env: '.env',
      services: {
        postgres: {
          image: 'postgres:16-alpine',
          port: 5432,
          env: { POSTGRES_USER: 'app' },
          volumes: ['@postgres-data:/var/lib/postgresql/data'],
        },
        backend: {
          command: 'npm run dev',
          port: 4000,
          depends_on: ['postgres'],
          env: { DATABASE_URL: 'postgres://app:app@localhost:${postgres.port}/app' },
        },
      },
    });
  });
});

describe('formatYaml', () => {
  it('quotes YAML indicator prefixes and YAML 1.1/1.2 typed-looking strings', () => {
    const input = {
      env: {
        AT: '@scope/pkg',
        DASH: '-',
        INF: '.inf',
        NEG_INF: '-.inf',
        NAN: '.nan',
        HEX: '0x10',
        OCT: '0o17',
        BIN: '0b1010',
        UNDERSCORE_BIN: '0_b0',
        UNDERSCORE_NUM: '1_000',
        UNDERSCORE_EXP: '1e3_0',
        UPPER_EXP: '2E_9',
        LEADING_DOT: '.5',
        DATE: '2026-01-01',
        SHORT_DATE: '2026-1-2',
        SHORT_DATE_TIME: '2026-01-02T1:02:03Z',
        SEXAGESIMAL: '12:34',
        SHORT_YES: 'y',
        SHORT_NO: 'n',
        NEL: 'a\u0085b',
        PLAIN: 'production',
      },
    };

    const text = formatYaml(input);
    for (const key of [
      'AT',
      'DASH',
      'INF',
      'NEG_INF',
      'NAN',
      'HEX',
      'OCT',
      'BIN',
      'UNDERSCORE_BIN',
      'UNDERSCORE_NUM',
      'UNDERSCORE_EXP',
      'UPPER_EXP',
      'LEADING_DOT',
      'DATE',
      'SHORT_DATE',
      'SHORT_DATE_TIME',
      'SEXAGESIMAL',
      'SHORT_YES',
      'SHORT_NO',
    ]) {
      assert.match(text, new RegExp(`${key}: '`), `${key} should be quoted`);
    }
    assert.match(text, /NEL: "/, 'NEL should use double-quoted JSON escaping');
    assert.match(text, /PLAIN: production/);
    assert.deepEqual(parseYaml(text), input);
  });
});

describe('parseYaml edge cases from formatYaml output', () => {
  it('reads back single-quoted strings with an escaped quote before " #" or ": "', () => {
    for (const value of ["it's # fine", "a'': b", "'", "x: y 'z' # w"]) {
      assert.deepEqual(parseYaml(formatYaml({ msg: value })), { msg: value });
    }
    assert.deepEqual(parseYaml("'it''s: key': val\n"), { "it's: key": 'val' });
  });

  it('keeps an apostrophe inside a plain flow item literal', () => {
    assert.deepEqual(parseYaml("items: [it's fine, b]\n"), { items: ["it's fine", 'b'] });
    assert.deepEqual(parseYaml("items: [\n  it's,\n  b\n]\n"), { items: ["it's", 'b'] });
  });

  it('fails with a YamlParseError, not a stack overflow, on absurd nesting', () => {
    assert.throws(() => parseYaml(`a: ${'['.repeat(10_000)}${']'.repeat(10_000)}\n`), YamlParseError);
    const block = Array.from({ length: 4_000 }, (_, depth) => `${' '.repeat(depth)}k${depth}:`).join('\n');
    assert.throws(() => parseYaml(block), YamlParseError);
    assert.deepEqual(parseYaml(`a: ${'['.repeat(50)}${']'.repeat(50)}\n`).a !== undefined, true);
  });

  it('writes an empty nested list as []', () => {
    assert.equal(formatYaml([[]]), '- []\n');
    assert.deepEqual(parseYaml(formatYaml({ x: [[], {}] })), { x: [[], {}] });
  });
});
