import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatYaml } from '../src/parse/yaml-format.ts';
import { YamlParseError } from '../src/parse/errors.ts';
import { parseYaml } from '../src/parse/yaml.ts';

describe('parseYaml', () => {
  it('parses mappings, scalars, quoting, comments, block sequences and dedents', () => {
    const cases: Array<[string, unknown]> = [
      ['services:\n  api:\n    command: npm run dev\n    port: 4000', { services: { api: { command: 'npm run dev', port: 4000 } } }],
      [
        'a: true\nb: false\nc: null\nd: ~\ne: 42\nf: -7\ng: 3.14\nh: plain string\ni: ""',
        { a: true, b: false, c: null, d: null, e: 42, f: -7, g: 3.14, h: 'plain string', i: '' },
      ],
      [
        'a: "postgres://user:pass@host:5432/db"\nb: \'it\'\'s quoted\'\nc: "with # hash"',
        { a: 'postgres://user:pass@host:5432/db', b: "it's quoted", c: 'with # hash' },
      ],
      ['url: http://localhost:3000', { url: 'http://localhost:3000' }],
      ['# heading\na: 1 # trailing\nb: "quoted # kept"', { a: 1, b: 'quoted # kept' }],
      ["message: it's fine # a comment\nother: 2\n", { message: "it's fine", other: 2 }],
      ["command: echo it's alive\n", { command: "echo it's alive" }],
      ["depends_on:\n  - postgres\n  - '@data:/var/lib/data'", { depends_on: ['postgres', '@data:/var/lib/data'] }],
      ['key:', { key: null }],
      ['a:\n  b:\n    c: 1\n  d: 2\ne: 3', { a: { b: { c: 1 }, d: 2 }, e: 3 }],
      ['\uFEFFa: 1\r\n\r\nb: 2\r\n', { a: 1, b: 2 }],
    ];
    for (const [text, expected] of cases) assert.deepEqual(parseYaml(text), expected, JSON.stringify(text));
  });

  it('parses flow collections inline and as block sequence items', () => {
    const cases: Array<[string, unknown]> = [
      [
        'arr: [1, two, "three, four"]\nobj: {a: 1, b: [2, 3]}\nempty_arr: []\nempty_obj: {}',
        { arr: [1, 'two', 'three, four'], obj: { a: 1, b: [2, 3] }, empty_arr: [], empty_obj: {} },
      ],
      [
        'steps:\n  - {run: npm install, if_missing: node_modules}\n  - [a, {b: c}]\n  - plain: {x: 1}',
        { steps: [{ run: 'npm install', if_missing: 'node_modules' }, ['a', { b: 'c' }], { plain: { x: 1 } }] },
      ],
      ["items: [it's fine, b]\n", { items: ["it's fine", 'b'] }],
      ["items: [\n  it's,\n  b\n]\n", { items: ["it's", 'b'] }],
    ];
    for (const [text, expected] of cases) assert.deepEqual(parseYaml(text), expected, JSON.stringify(text));
  });

  it('rejects malformed documents with a clear reason', () => {
    const cases: Array<[string, RegExp]> = [
      ['a:\n\tb: 1', /portler\.yml:2: tab character used for indentation/],
      ['just some text', /the top level of the file must be a mapping of "key: value" pairs/],
      [': value', /empty keys are not supported/],
      ['key: value\n- item', /unexpected "-" sequence item inside a mapping/],
      ['key:\n  - item\n  nested: 1', /bad indentation/],
    ];
    for (const [text, error] of cases) assert.throws(() => parseYaml(text, 'portler.yml'), error, JSON.stringify(text));
  });
});

describe('formatYaml', () => {
  it('quotes YAML indicator prefixes and YAML 1.1/1.2 typed-looking strings, and writes an empty nested list as []', () => {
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
    for (const key of Object.keys(input.env).filter((key) => key !== 'NEL' && key !== 'PLAIN')) {
      assert.match(text, new RegExp(`${key}: '`), `${key} should be quoted`);
    }
    assert.match(text, /NEL: "/, 'NEL should use double-quoted JSON escaping');
    assert.match(text, /PLAIN: production/);
    assert.deepEqual(parseYaml(text), input);
    assert.equal(formatYaml([[]]), '- []\n');
    assert.deepEqual(parseYaml(formatYaml({ x: [[], {}] })), { x: [[], {}] });
  });
});

describe('parseYaml edge cases from formatYaml output', () => {
  it('reads back single-quoted strings with an escaped quote before " #" or ": "', () => {
    for (const value of ["it's # fine", "a'': b", "'", "x: y 'z' # w"]) {
      assert.deepEqual(parseYaml(formatYaml({ msg: value })), { msg: value });
    }
    assert.deepEqual(parseYaml("'it''s: key': val\n"), { "it's: key": 'val' });
  });

  it('fails with a YamlParseError, not a stack overflow, on absurd nesting', () => {
    assert.throws(() => parseYaml(`a: ${'['.repeat(10_000)}${']'.repeat(10_000)}\n`), YamlParseError);
    const block = Array.from({ length: 4_000 }, (_, depth) => `${' '.repeat(depth)}k${depth}:`).join('\n');
    assert.throws(() => parseYaml(block), YamlParseError);
    assert.deepEqual(parseYaml(`a: ${'['.repeat(50)}${']'.repeat(50)}\n`).a !== undefined, true);
  });
});

describe('quoted strings over several lines', () => {
  it('say that a quoted string ends on its line and what to use instead', () => {
    for (const text of ['env:\n  ML: "a\n    b"\n', "env:\n  ML: 'a\n    b'\n", '- "a\n  b"\n']) {
      assert.throws(() => parseYaml(text, 'portler.yml'), /unterminated (double|single)-quoted string: Portler's YAML reads a quoted string only within one line; for text over several lines use a block scalar \(\| or >\)/, text);
    }
  });
});
