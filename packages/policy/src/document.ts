import { Glob, isJsonObject } from '@tokenfold/util';
import { PolicyError } from './errors.ts';
import type { Constraint, InputType, PolicyDocument, Rule } from './types.ts';

const limits = {
  rules: 1000,
  globsPerList: 100,
  constraintsPerRule: 50,
  valuesPerConstraint: 1000,
  idChars: 128,
} as const;

export const LIMITS: typeof limits = Object.freeze(limits);

const INPUT_TYPES: ReadonlySet<string> = new Set(['string', 'path', 'int']);
const EFFECTS: ReadonlySet<string> = new Set(['permit', 'forbid', 'escalate']);
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Names that would reach an object's prototype when used as a key. */
const RESERVED: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function notReserved(name: string, at: string): string {
  if (RESERVED.has(name))
    throw new PolicyError(
      `${JSON.stringify(name)} is reserved and cannot name a tool or input`,
      at,
    );
  return name;
}

function keysOnly(value: Record<string, unknown>, allowed: readonly string[], at: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new PolicyError(`Unknown field ${JSON.stringify(key)}`, at);
  }
}

function id(value: unknown, at: string): string {
  if (typeof value !== 'string' || !ID.test(value)) {
    throw new PolicyError('An id must be 1-128 letters, digits, or . _ : -', at);
  }
  return value;
}

function globs(value: unknown, at: string, required: boolean): string[] | undefined {
  if (value === undefined && !required) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > LIMITS.globsPerList) {
    throw new PolicyError(`Expected 1-${LIMITS.globsPerList} glob strings`, at);
  }
  return value.map((g, i) => {
    if (typeof g !== 'string') throw new PolicyError('A glob must be a string', `${at}[${i}]`);
    try {
      new Glob(g);
    } catch (cause) {
      throw new PolicyError('Invalid glob', `${at}[${i}]`, { cause });
    }
    return g;
  });
}

function strings(value: unknown, at: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > LIMITS.valuesPerConstraint) {
    throw new PolicyError(`Expected 1-${LIMITS.valuesPerConstraint} strings`, at);
  }
  return value.map((v, i) => {
    if (typeof v !== 'string') throw new PolicyError('Expected a string', `${at}[${i}]`);
    return v;
  });
}

function constraint(value: unknown, at: string): Constraint {
  if (!isJsonObject(value)) throw new PolicyError('A constraint must be an object', at);
  const cid = id(value.id, `${at}.id`);
  if (typeof value.input !== 'string' || value.input === '')
    throw new PolicyError('input must name an input', `${at}.input`);
  const input = notReserved(value.input, `${at}.input`);
  switch (value.kind) {
    case 'one_of':
      keysOnly(value, ['id', 'input', 'kind', 'values'], at);
      return { id: cid, input, kind: value.kind, values: strings(value.values, `${at}.values`) };
    case 'prefix': {
      keysOnly(value, ['id', 'input', 'kind', 'values', 'ignoreCase'], at);
      if (value.ignoreCase !== undefined && typeof value.ignoreCase !== 'boolean') {
        throw new PolicyError('ignoreCase must be a boolean', `${at}.ignoreCase`);
      }
      return {
        id: cid,
        input,
        kind: 'prefix',
        values: strings(value.values, `${at}.values`),
        ...(value.ignoreCase === true ? { ignoreCase: true } : {}),
      };
    }
    case 'deny_glob': {
      keysOnly(value, ['id', 'input', 'kind', 'values', 'ignoreCase'], at);
      if (value.ignoreCase !== undefined && typeof value.ignoreCase !== 'boolean') {
        throw new PolicyError('ignoreCase must be a boolean', `${at}.ignoreCase`);
      }
      return {
        id: cid,
        input,
        kind: 'deny_glob',
        values: globs(value.values, `${at}.values`, true)!,
        ...(value.ignoreCase === true ? { ignoreCase: true } : {}),
      };
    }
    case 'min':
    case 'max':
      keysOnly(value, ['id', 'input', 'kind', 'value'], at);
      if (typeof value.value !== 'number' || !Number.isFinite(value.value)) {
        throw new PolicyError('value must be a finite number', `${at}.value`);
      }
      return { id: cid, input, kind: value.kind, value: value.value };
    default:
      throw new PolicyError('kind must be prefix, deny_glob, one_of, min or max', `${at}.kind`);
  }
}

function rule(value: unknown, at: string): Rule {
  if (!isJsonObject(value)) throw new PolicyError('A rule must be an object', at);
  keysOnly(value, ['id', 'effect', 'agents', 'tools', 'constraints', 'onBehalfOf'], at);
  if (typeof value.effect !== 'string' || !EFFECTS.has(value.effect)) {
    throw new PolicyError('effect must be permit, forbid or escalate', `${at}.effect`);
  }
  let constraints: Constraint[] | undefined;
  if (value.constraints !== undefined) {
    if (!Array.isArray(value.constraints) || value.constraints.length > LIMITS.constraintsPerRule) {
      throw new PolicyError(
        `constraints must be an array of at most ${LIMITS.constraintsPerRule}`,
        `${at}.constraints`,
      );
    }
    constraints = value.constraints.map((c, i) => constraint(c, `${at}.constraints[${i}]`));
  }
  const agents = globs(value.agents, `${at}.agents`, false);
  const onBehalfOf = globs(value.onBehalfOf, `${at}.onBehalfOf`, false);
  return {
    id: id(value.id, `${at}.id`),
    effect: value.effect as Rule['effect'],
    tools: globs(value.tools, `${at}.tools`, true)!,
    ...(agents === undefined ? {} : { agents }),
    ...(constraints === undefined ? {} : { constraints }),
    ...(onBehalfOf === undefined ? {} : { onBehalfOf }),
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Validates a policy document and returns a frozen copy. Throws `PolicyError` naming the first problem. */
export function parsePolicyDocument(value: unknown): PolicyDocument {
  if (!isJsonObject(value)) throw new PolicyError('A policy document must be an object');
  keysOnly(value, ['schema', 'version', 'inputs', 'rules', 'revoked'], '');
  if (value.schema !== 'tokenfold.policy.v1')
    throw new PolicyError('schema must be tokenfold.policy.v1', 'schema');
  if (
    typeof value.version !== 'string' ||
    value.version === '' ||
    value.version.length > LIMITS.idChars
  ) {
    throw new PolicyError('version must be a non-empty string', 'version');
  }
  if (!Array.isArray(value.rules) || value.rules.length > LIMITS.rules) {
    throw new PolicyError(`rules must be an array of at most ${LIMITS.rules}`, 'rules');
  }
  const rules = value.rules.map((r, i) => rule(r, `rules[${i}]`));
  const ids = new Set<string>();
  for (const r of rules) {
    if (ids.has(r.id)) throw new PolicyError(`Duplicate rule id ${r.id}`, 'rules');
    ids.add(r.id);
  }
  let inputs: Record<string, Record<string, InputType>> | undefined;
  if (value.inputs !== undefined) {
    if (!isJsonObject(value.inputs))
      throw new PolicyError('inputs must map tool globs to input declarations', 'inputs');
    inputs = {};
    for (const [tool, declared] of Object.entries(value.inputs)) {
      notReserved(tool, `inputs.${tool}`);
      globs([tool], `inputs.${tool}`, true);
      if (!isJsonObject(declared))
        throw new PolicyError('Declarations must be an object', `inputs.${tool}`);
      const entry: Record<string, InputType> = {};
      for (const [name, type] of Object.entries(declared)) {
        notReserved(name, `inputs.${tool}.${name}`);
        if (typeof type !== 'string' || !INPUT_TYPES.has(type)) {
          throw new PolicyError(
            'An input type must be string, path or int',
            `inputs.${tool}.${name}`,
          );
        }
        entry[name] = type as InputType;
      }
      inputs[tool] = entry;
    }
  }
  let revoked: { agents?: string[]; tools?: string[] } | undefined;
  if (value.revoked !== undefined) {
    if (!isJsonObject(value.revoked)) throw new PolicyError('revoked must be an object', 'revoked');
    keysOnly(value.revoked, ['agents', 'tools'], 'revoked');
    const agents = globs(value.revoked.agents, 'revoked.agents', false);
    const tools = globs(value.revoked.tools, 'revoked.tools', false);
    revoked = {
      ...(agents === undefined ? {} : { agents }),
      ...(tools === undefined ? {} : { tools }),
    };
  }
  return deepFreeze({
    schema: 'tokenfold.policy.v1',
    version: value.version,
    ...(inputs === undefined ? {} : { inputs }),
    rules,
    ...(revoked === undefined ? {} : { revoked }),
  });
}
