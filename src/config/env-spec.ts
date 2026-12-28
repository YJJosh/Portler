import { isObject } from '../util/guards.ts';
import { UnknownConfigError } from '../update/hint.ts';
import { assertKnownKeys } from './keys.ts';
import type { UnknownMap } from '../types/index.ts';

export const SPEC_KEYS = ['value', 'default', 'required', 'secret', 'description', 'generate'];

/** The lengths `generate: <length>` takes. 12 random letters and digits (71 bits) are the shortest a secret should be. */
export const GENERATE_LENGTH = { min: 12, max: 256 };

export interface EnvSpecFields {
  value?: unknown;
  default?: unknown;
  required?: boolean | 'prod';
  secret?: boolean;
  description?: string;
  generate?: boolean | number;
  generated?: () => string;
}

/** An env entry written as a mapping (`KEY: { default: dev }`). Every env mapping becomes one, so `instanceof` tells them apart. */
export class EnvSpec {
  /** The config value. Like a plain value, it wins over the shell and use_env files in development. */
  declare value?: unknown;
  /** Used only when neither the shell nor a use_env file sets the key. */
  declare default?: unknown;
  /** true: must end up non-empty wherever it runs. 'prod': under --prod the deployment must supply it. */
  declare required?: boolean | 'prod';
  /** Hidden by `portler env`. false keeps a secret-looking name visible, except while `generate` is true. */
  declare secret?: boolean;
  declare description?: string;
  /** true or a length: in development, a random value stored once (withGeneratedValues); under --prod the deployment supplies it. */
  declare generate?: boolean | number;
  /** Reads or creates the stored value; set by withGeneratedValues, never under --prod. */
  declare generated?: () => string;

  constructor(fields: EnvSpecFields) {
    if (fields.value !== undefined) this.value = fields.value;
    if (fields.default !== undefined) this.default = fields.default;
    if (fields.required !== undefined) this.required = fields.required;
    if (fields.secret !== undefined) this.secret = fields.secret;
    if (fields.description !== undefined) this.description = fields.description;
    if (fields.generate !== undefined) this.generate = fields.generate;
    if (fields.generated !== undefined) this.generated = fields.generated;
  }
}

export function isEnvSpec(value: unknown): value is EnvSpec {
  return value instanceof EnvSpec;
}

function isScalar(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isGenerateLength(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= GENERATE_LENGTH.min && value <= GENERATE_LENGTH.max;
}

/** Whether the entry asks for a generated value: `generate: true` or `generate: <length>`. */
export function isGenerated(entry: EnvSpec): boolean {
  return entry.generate !== undefined && entry.generate !== false;
}

function normalizeEnvSpec(raw: UnknownMap, name: string): EnvSpec {
  assertKnownKeys(raw, SPEC_KEYS, `${name}.`, { notes: false });
  if (raw.value !== undefined && raw.default !== undefined) {
    throw new Error(`${name} cannot set both value and default: value wins over your shell and .env files, default does not`);
  }
  for (const key of ['value', 'default']) {
    if (raw[key] !== undefined && !isScalar(raw[key])) throw new Error(`${name}.${key} must be a string, number or boolean`);
  }
  const required = raw.required;
  if (required !== undefined && required !== null && typeof required !== 'boolean' && required !== 'prod') {
    throw new (typeof required === 'string' ? UnknownConfigError : Error)(`${name}.required must be true, false or "prod"`);
  }
  if (raw.secret !== undefined && raw.secret !== null && typeof raw.secret !== 'boolean') throw new Error(`${name}.secret must be true or false`);
  if (raw.description !== undefined && raw.description !== null && typeof raw.description !== 'string') {
    throw new Error(`${name}.description must be a string`);
  }
  const generate = raw.generate === null ? undefined : raw.generate;
  if (generate !== undefined && typeof generate !== 'boolean' && !isGenerateLength(generate)) {
    throw new Error(`${name}.generate must be true, false or a length from ${GENERATE_LENGTH.min} to ${GENERATE_LENGTH.max}`);
  }
  const generates = generate !== undefined && generate !== false;
  if (generates && raw.value !== undefined) {
    throw new Error(`${name} cannot set both value and generate: a value is never replaced by a generated one`);
  }
  if (generates && raw.secret === false) throw new Error(`${name}: a generated value is always secret; remove secret: false`);
  return new EnvSpec({
    value: raw.value,
    default: raw.default,
    required: required === null ? undefined : (required as boolean | 'prod' | undefined),
    secret: raw.secret === null ? undefined : (raw.secret as boolean | undefined),
    description: raw.description === null ? undefined : (raw.description as string | undefined),
    generate: generate as boolean | number | undefined,
  });
}

/** Turn every mapping value of an env block into an EnvSpec. Other values are kept as they are. */
export function normalizeEnvSpecs(env: UnknownMap, name: string): UnknownMap {
  const output: UnknownMap = {};
  for (const [key, value] of Object.entries(env)) {
    // Assigning it would replace the object's prototype instead of adding a key.
    if (key === '__proto__') throw new Error(`${name}.__proto__ is not a valid env key`);
    if (isEnvSpec(value)) output[key] = value;
    else if (isObject(value)) output[key] = normalizeEnvSpec(value, `${name}.${key}`);
    else output[key] = value;
  }
  return output;
}

/** Where an entry's value comes from, without generating one: a generated value counts as a default. */
export function envEntrySource(entry: unknown): 'value' | 'default' | undefined {
  if (!isEnvSpec(entry) || entry.value !== undefined) return 'value';
  if (entry.default !== undefined || (isGenerated(entry) && entry.generated)) return 'default';
  return undefined;
}

/** Whether printing hides the entry's value; undefined leaves it to the key's name. A generated key is hidden,
 * unless a value set over it says `secret: false`. */
export function envEntrySecret(entry: unknown): boolean | undefined {
  if (!isEnvSpec(entry)) return undefined;
  if (!isGenerated(entry)) return entry.secret;
  return isGeneratedInDevOnly(entry) ? true : (entry.secret ?? true);
}

/** A plain value or `value` (isDefault false), or `default`, or a generated value (isDefault true). Undefined for a spec with none.
 * Reads or creates the stored value of a generated entry: to classify an entry, use envEntrySource. */
export function envEntryValue(entry: unknown): { value: unknown; isDefault: boolean } | undefined {
  if (!isEnvSpec(entry)) return { value: entry, isDefault: false };
  if (entry.value !== undefined) return { value: entry.value, isDefault: false };
  if (entry.default !== undefined) return { value: entry.default, isDefault: true };
  if (isGenerated(entry) && entry.generated) return { value: entry.generated(), isDefault: true };
  return undefined;
}

/**
 * One key of a higher env layer over a lower one: the upper value or default replaces the lower one, and `required`,
 * `secret`, `description` and `generate` stay unless the upper entry sets them. A metadata-only upper entry keeps the lower value.
 */
export function mergeEnvEntry(lower: unknown, upper: unknown): unknown {
  if (!isEnvSpec(lower) && !isEnvSpec(upper)) return upper;
  const base = isEnvSpec(lower) ? lower : new EnvSpec({ value: lower ?? null });
  if (!isEnvSpec(upper)) {
    return new EnvSpec({
      value: upper ?? null, required: base.required, secret: base.secret, description: base.description, generate: base.generate, generated: base.generated,
    });
  }
  const ownValue = upper.value !== undefined || upper.default !== undefined;
  const generate = upper.generate ?? base.generate;
  // A config value would always win over the generated one, so `generate` replaces it; a default stays for development.
  const dropsValue = isGenerated(upper) && !ownValue;
  return new EnvSpec({
    value: ownValue ? upper.value : dropsValue ? undefined : base.value,
    default: ownValue ? upper.default : base.default,
    required: upper.required ?? base.required,
    secret: upper.secret ?? base.secret,
    description: upper.description ?? base.description,
    generate,
    generated: generate ? upper.generated ?? base.generated : undefined,
  });
}

/** `entry` as one the shell or a use_env file must supply, not empty. Its own value stays as the default, for messages. */
export function suppliedEntry(entry: unknown): EnvSpec {
  const spec = isEnvSpec(entry) ? entry : new EnvSpec({ value: entry });
  return new EnvSpec({ ...spec, value: undefined, default: spec.value ?? spec.default, required: true });
}

/** Whether the deployment must supply `entry` under --prod because it is generated in development only. */
export function isGeneratedInDevOnly(entry: unknown): boolean {
  // A blank value over `generate` gives the key no value, so the deployment still has to.
  return isEnvSpec(entry) && isGenerated(entry) && (entry.value === undefined || entry.value === null || entry.value === '');
}

function mapGenerated(env: UnknownMap, change: (entry: EnvSpec, key: string) => EnvSpec): UnknownMap {
  const output: UnknownMap = {};
  for (const [key, entry] of Object.entries(env)) output[key] = isEnvSpec(entry) && isGenerated(entry) ? change(entry, key) : entry;
  return output;
}

/** `env` with each generated entry reading its stored value through `generatedValue(key, length)`; no length for `generate: true`. */
export function withGeneratedValues(env: UnknownMap, generatedValue: (key: string, length?: number) => string): UnknownMap {
  return mapGenerated(env, (entry, key) => {
    const length = typeof entry.generate === 'number' ? entry.generate : undefined;
    return new EnvSpec({ ...entry, generated: () => generatedValue(key, length) });
  });
}

/** `env` with no entry generating a value: under --prod the deployment supplies it. */
export function withoutGeneratedValues(env: UnknownMap): UnknownMap {
  return mapGenerated(env, (entry) => new EnvSpec({ ...entry, generated: undefined }));
}

/** Every key of `upper` merged over `lower` with mergeEnvEntry. */
export function mergeEnvMaps(lower: UnknownMap, upper: UnknownMap | undefined): UnknownMap {
  const output: UnknownMap = { ...lower };
  for (const [key, value] of Object.entries(upper ?? {})) {
    output[key] = Object.hasOwn(lower, key) ? mergeEnvEntry(lower[key], value) : value;
  }
  return output;
}
