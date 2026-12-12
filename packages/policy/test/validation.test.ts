import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type DecisionRequest,
  LIMITS,
  Policy,
  PolicyError,
  parsePolicyDocument,
} from '../src/index.ts';

const document = { schema: 'tokenfold.policy.v1', version: '1', rules: [] };
const rule = { id: 'read', effect: 'permit', tools: ['read'] };
const withRule = (value: unknown) => ({ ...document, rules: [value] });
const withConstraint = (value: unknown) => withRule({ ...rule, constraints: [value] });
const prefix = { id: 'path', input: 'path', kind: 'prefix', values: ['/'] };

describe('policy document diagnostics', () => {
  const cases: [string, unknown, string][] = [
    ['non-object document', null, ''],
    ['empty version', { ...document, version: '' }, 'version'],
    ['oversized rule list', { ...document, rules: Array(LIMITS.rules + 1).fill(rule) }, 'rules'],
    ['non-object rule', withRule(null), 'rules[0]'],
    ['non-string glob', withRule({ ...rule, tools: [4] }), 'rules[0].tools[0]'],
    ['empty glob', withRule({ ...rule, tools: [''] }), 'rules[0].tools[0]'],
    [
      'oversized constraint list',
      withRule({ ...rule, constraints: Array(LIMITS.constraintsPerRule + 1).fill(prefix) }),
      'rules[0].constraints',
    ],
    ['non-object constraint', withConstraint(null), 'rules[0].constraints[0]'],
    [
      'missing input name',
      withConstraint({ ...prefix, input: '' }),
      'rules[0].constraints[0].input',
    ],
    [
      'unknown kind',
      withConstraint({ ...prefix, kind: 'unknown' }),
      'rules[0].constraints[0].kind',
    ],
    [
      'empty prefix list',
      withConstraint({ ...prefix, values: [] }),
      'rules[0].constraints[0].values',
    ],
    [
      'non-string prefix',
      withConstraint({ ...prefix, values: [4] }),
      'rules[0].constraints[0].values[0]',
    ],
    ['non-object inputs', { ...document, inputs: [] }, 'inputs'],
    ['non-object declaration', { ...document, inputs: { read: [] } }, 'inputs.read'],
  ];
  for (const [name, value, at] of cases) {
    it(`reports the field for ${name}`, () => {
      assert.throws(
        () => parsePolicyDocument(value),
        (error: unknown) => error instanceof PolicyError && error.at === at,
      );
    });
  }
});

it('denies malformed requests and preserves valid audit identifiers', async () => {
  const policy = await Policy.create({
    ...document,
    inputs: { read: { path: 'string' } },
    rules: [rule],
  });
  const request = { agent: 'agent', tool: 'read', inputs: {} };
  for (const invalid of [null, { ...request, runId: 1 }, { ...request, inputs: [] }]) {
    const decision = policy.decide(invalid as unknown as DecisionRequest);
    assert.equal(decision.outcome, 'deny');
    assert.equal(decision.code, 'invalid_request');
  }
  assert.equal(
    policy.decide({ ...request, inputs: { path: 'a'.repeat(4097) } }).code,
    'invalid_input',
  );
  const audited = { ...request, onBehalfOf: 'person', runId: 'run', callId: 'call' };
  assert.deepEqual(policy.recordable(audited).request, audited);
});

it('protects shared policy document limits from writes', () => {
  assert.equal(Reflect.set(LIMITS, 'rules', LIMITS.rules), false);
});
