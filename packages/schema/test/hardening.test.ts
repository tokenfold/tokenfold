import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SchemaCompiler, SchemaError } from '../src/index.ts';

const within = (ms: number, work: () => void): void => {
  const started = performance.now();
  work();
  const elapsed = performance.now() - started;
  assert.ok(elapsed < ms, `took ${elapsed.toFixed(0)} ms`);
};

describe('pattern safety', () => {
  it('refuses nested quantifiers and backreferences by default', () => {
    const compiler = new SchemaCompiler();
    for (const pattern of [
      '^(a+)+$',
      '^(a*)*$',
      '(\\w+\\s?)+$',
      '^(x+x+)+y$',
      '^(?:a|b+)*$',
      '^(\\d+\\.?)+$',
      '^([a-z]+a)+$',
      '(a)\\1',
      '(?<x>a)\\k<x>',
    ]) {
      assert.throws(
        () => compiler.compile({ type: 'string', pattern }),
        (e) => e instanceof SchemaError && /pattern/.test(e.message),
        pattern,
      );
      assert.throws(
        () => compiler.compile({ type: 'object', patternProperties: { [pattern]: true } }),
        SchemaError,
        pattern,
      );
    }
  });

  it('accepts common patterns whose repeats are separated by a literal', () => {
    const compiler = new SchemaCompiler();
    for (const [pattern, good, bad] of [
      ['^[a-z0-9]+(?:-[a-z0-9]+)*$', 'my-skill-2', 'my--skill'],
      ['^\\d+(\\.\\d+)*$', '1.2.3', '1..2'],
      ['^([^,]+,)*[^,]+$', 'a,b,c', 'a,,b'],
      ['^[A-Z]{2,3}$', 'ABC', 'A'],
      ['^\\S+@\\S+$', 'a@b', 'a b'],
      ['^(ab|cd){1,3}$', 'abcd', 'ac'],
    ] as const) {
      const validator = compiler.compile({ type: 'string', pattern });
      assert.equal(validator.is(good), true, pattern);
      assert.equal(validator.is(bad), false, pattern);
    }
  });

  it('runs a nested quantifier only after opting out, and bounds the input', () => {
    const trusted = new SchemaCompiler({ untrustedPatterns: false, maxPatternInputLength: 30 });
    const validator = trusted.compile({ type: 'string', pattern: '^(a|b)\\1$' });
    assert.equal(validator.is('aa'), true);
    const bounded = trusted.compile({ type: 'string', pattern: '^a+$' });
    assert.equal(bounded.is('a'.repeat(30)), true);
    assert.equal(bounded.is('a'.repeat(31)), false);
    const issues = bounded.issues('a'.repeat(31));
    assert.deepEqual(
      issues.map((i) => i.keyword),
      ['pattern'],
    );
    assert.match(issues[0]!.message, /too long/);
  });

  it('bounds pattern-tested strings and property names by default', () => {
    const compiler = new SchemaCompiler();
    assert.equal(compiler.maxPatternInputLength, 10_000);
    const validator = compiler.compile({ type: 'string', pattern: '^a*$' });
    assert.equal(validator.is('a'.repeat(10_000)), true);
    assert.equal(validator.is('a'.repeat(10_001)), false);
    const names = compiler.compile({
      type: 'object',
      patternProperties: { '^a*$': { type: 'number' } },
      additionalProperties: false,
    });
    assert.equal(names.is({ ['a'.repeat(10_001)]: 1 }), false);
  });

  it('refuses patterns longer than maxPatternLength', () => {
    const compiler = new SchemaCompiler({ maxPatternLength: 10 });
    assert.equal(compiler.maxPatternLength, 10);
    assert.doesNotThrow(() => compiler.compile({ type: 'string', pattern: 'a'.repeat(10) }));
    assert.throws(() => compiler.compile({ type: 'string', pattern: 'a'.repeat(11) }), SchemaError);
    assert.equal(new SchemaCompiler().maxPatternLength, 1000);
    assert.throws(() => new SchemaCompiler({ maxPatternLength: 0 }), RangeError);
    assert.throws(() => new SchemaCompiler({ maxPatternInputLength: -1 }), RangeError);
    assert.throws(() => new SchemaCompiler({ untrustedPatterns: 'yes' as never }), TypeError);
  });

  it('keeps an invalid-pattern error message short', () => {
    const compiler = new SchemaCompiler({ maxPatternLength: 100_000 });
    try {
      compiler.compile({ type: 'string', pattern: `(${'a'.repeat(5000)}` });
      assert.fail('expected a SchemaError');
    } catch (error) {
      assert.ok(error instanceof SchemaError);
      assert.ok(error.message.length < 400, `${error.message.length}`);
    }
  });
});

describe('uniqueItems performance', () => {
  it('checks 50,000 distinct objects quickly', () => {
    const validator = new SchemaCompiler().compile({ type: 'array', uniqueItems: true });
    const items = Array.from({ length: 50_000 }, (_, i) => ({ id: i, tags: [i % 7, 'x'] }));
    within(2000, () => assert.equal(validator.is(items), true));
    within(2000, () => assert.equal(validator.validate(items).ok, true));
    const duplicated = [...items, { tags: [3, 'x'], id: 3 }];
    within(2000, () => assert.equal(validator.is(duplicated), false));
    within(2000, () =>
      assert.deepEqual(
        validator.issues(duplicated).map((i) => i.keyword),
        ['uniqueItems'],
      ),
    );
  });

  it('keeps JSON equality semantics', () => {
    const validator = new SchemaCompiler().compile({ uniqueItems: true });
    assert.equal(
      validator.is([
        { a: 1, b: 2 },
        { b: 2, a: 1 },
      ]),
      false,
    );
    assert.equal(
      validator.is([
        [1, 2],
        [2, 1],
      ]),
      true,
    );
    assert.equal(validator.is([{ a: '1' }, { a: 1 }]), true);
    assert.equal(validator.is([[], {}]), true);
    assert.equal(validator.is([{ a: [] }, { a: {} }]), true);
    assert.equal(validator.is([0, -0]), false);
    assert.equal(validator.is([{ a: 0 }, { a: -0 }]), false);
    assert.equal(validator.is([1, '1', true, null]), true);
    assert.equal(validator.is([{ 'a"': 1 }, { a: '"1' }]), true);
  });
});

describe('bounded issue text', () => {
  const compiler = new SchemaCompiler();

  it('clips long const values, patterns and enum values in messages', () => {
    const long = 'x'.repeat(5000);
    const constIssue = compiler.compile({ const: long }).issues('y')[0]!;
    assert.ok(constIssue.message.length <= 300, `${constIssue.message.length}`);
    const enumIssue = compiler.compile({ enum: [long, `${long}y`] }).issues('y')[0]!;
    assert.ok(enumIssue.message.length <= 600, `${enumIssue.message.length}`);
    const patternIssue = new SchemaCompiler({ maxPatternLength: 10_000 })
      .compile({ type: 'string', pattern: `^${long}$` })
      .issues('y')[0]!;
    assert.ok(patternIssue.message.length <= 300, `${patternIssue.message.length}`);
  });

  it('clips long property names in issue paths', () => {
    const key = 'k'.repeat(5000);
    const issues = compiler
      .compile({ type: 'object', additionalProperties: false })
      .issues({ [key]: 1 });
    assert.ok(issues[0]!.path.length <= 210, `${issues[0]!.path.length}`);
    const required = compiler.compile({ type: 'object', required: [key] }).issues({});
    assert.ok(required[0]!.path.length <= 210);
  });
});

it('keeps rejected pattern text out of compilation errors and their causes', () => {
  const compiler = new SchemaCompiler();
  for (const pattern of ['private-marker[', 'private-marker'.repeat(100), 'private-marker(a+)+']) {
    assert.throws(
      () => compiler.compile({ type: 'string', pattern }),
      (error) => {
        assert.ok(error instanceof SchemaError);
        assert.doesNotMatch(error.message, /private-marker/);
        assert.doesNotMatch(String(error.cause), /private-marker/);
        return true;
      },
    );
  }
});
