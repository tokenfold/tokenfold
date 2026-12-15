import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TokenfoldError } from '@tokenfold/util';
import { dateTime, email, standardFormats, uri, uriReference } from '../src/formats.ts';
import {
  type JsonSchema,
  jsonEqual,
  SchemaCompiler,
  SchemaError,
  type Static,
  StrictSchemaError,
  StrictSchemaTransform,
  s,
  ValidationError,
} from '../src/index.ts';

const compiler = new SchemaCompiler();

describe('SchemaCompiler', () => {
  it('validates its options', () => {
    assert.throws(() => new SchemaCompiler({ draft: '4' as never }), /draft must be one of/);
    assert.throws(() => new SchemaCompiler({ maxIssues: 0 }), RangeError);
    assert.throws(() => new SchemaCompiler({ formats: { x: 'no' as never } }), /formats.x/);
  });

  it('reports unreadable values through each validation entry point', () => {
    const validator = compiler.compile(s.object({ count: s.integer() }));
    const value = {
      get count(): number {
        throw new Error('unavailable');
      },
    };
    assert.equal(validator.is(value), false);
    assert.equal(validator.validate(value).ok, false);
    assert.ok(validator.issues(value).length);
    assert.ok('issues' in validator['~standard'].validate(value));
    assert.throws(() => validator.assert(value), ValidationError);
  });

  it('rejects a schema that is not an object or boolean', () => {
    assert.throws(() => compiler.compile(42 as never), SchemaError);
  });

  it('throws SchemaError for a $ref that names nothing, or rejects at that place', () => {
    const schema = { properties: { a: { $ref: '#/$defs/missing' } } };
    assert.throws(
      () => compiler.compile(schema),
      (e: unknown) => e instanceof SchemaError,
    );
    const lenient = new SchemaCompiler({ unresolvedRefs: 'reject' }).compile(schema);
    assert.equal(lenient.is({}), true);
    const result = lenient.validate({ a: 1 });
    assert.equal(result.ok, false);
    assert.equal(result.ok ? '' : result.issues[0]?.keyword, '$ref');
  });

  it('rejects unknown keywords when asked, naming where they are', () => {
    const strict = new SchemaCompiler({ unknownKeywords: 'reject' });
    const schema = { type: 'object', properties: { name: { type: 'string', maxLenght: 5 } } };
    assert.doesNotThrow(() => compiler.compile(schema));
    assert.throws(
      () => strict.compile(schema),
      (e: unknown) =>
        e instanceof SchemaError && e.at === '/properties/name' && /maxLenght/.test(e.message),
    );
  });

  it('refuses schemas nested deeper than maxDepth', () => {
    let schema: JsonSchema = { type: 'string' };
    for (let i = 0; i < 100; i++) schema = { type: 'array', items: schema };
    assert.throws(() => compiler.compile(schema), /nested deeper than 64/);
    assert.doesNotThrow(() => new SchemaCompiler({ maxDepth: 200 }).compile(schema));
  });

  it('follows $schema to pick the draft', () => {
    // In draft 7, siblings of $ref are ignored; in 2020-12 they apply.
    const schema = { $ref: '#/$defs/n', maximum: 1, $defs: { n: { type: 'number' } } };
    assert.equal(compiler.compile(schema).is(5), false);
    const draft7 = {
      ...schema,
      $schema: 'http://json-schema.org/draft-07/schema#',
      definitions: schema.$defs,
    };
    assert.equal(compiler.compile({ ...draft7, $ref: '#/definitions/n' }).is(5), true);
  });

  it('resolves $refs to registered documents', () => {
    const withDocs = new SchemaCompiler({
      documents: { 'https://example.com/point.json': s.object({ x: s.number(), y: s.number() }) },
    });
    const validator = withDocs.compile({
      type: 'array',
      items: { $ref: 'https://example.com/point.json' },
    });
    assert.equal(validator.is([{ x: 1, y: 2 }]), true);
    assert.equal(validator.is([{ x: 1 }]), false);
  });

  it('treats format as an annotation unless formats are given', () => {
    const schema = { type: 'string', format: 'email' };
    assert.equal(compiler.compile(schema).is('nope'), true);
    assert.equal(
      new SchemaCompiler({ formats: standardFormats }).compile(schema).is('nope'),
      false,
    );
  });

  it('reports an invalid pattern as a SchemaError', () => {
    assert.throws(() => compiler.compile({ type: 'string', pattern: '(' }), SchemaError);
  });
});

describe('Validator', () => {
  const user = compiler.compile(
    s.object({
      name: s.string({ minLength: 1 }),
      age: s.optional(s.integer({ minimum: 0 })),
      tags: s.array(s.string(), { maxItems: 2 }),
    }),
  );

  it('validates and narrows', () => {
    const value: unknown = { name: 'Ada', tags: [] };
    assert.equal(user.is(value), true);
    if (user.is(value)) {
      const name: string = value.name;
      assert.equal(name, 'Ada');
    }
    assert.deepEqual(user.validate(value), { ok: true, value });
  });

  it('reports issues with JSON Pointer paths', () => {
    const result = user.validate({ name: '', age: -1, tags: ['a', 'b', 'c'], extra: true });
    assert.equal(result.ok, false);
    const issues = result.ok ? [] : result.issues.map((i) => `${i.path} ${i.keyword}`);
    assert.deepEqual(issues.sort(), [
      '/age minimum',
      '/extra additionalProperties',
      '/name minLength',
      '/tags maxItems',
    ]);
  });

  it('reports a missing required property at its path', () => {
    assert.deepEqual(user.issues({ tags: [] }), [
      { path: '/name', keyword: 'required', message: 'missing' },
    ]);
    assert.deepEqual(user.issues({ name: 'x', tags: [] }), []);
  });

  it('asserts with a ValidationError that carries the issues', () => {
    assert.throws(
      () => user.assert({ name: 'x' }),
      (e: unknown) =>
        e instanceof ValidationError &&
        e instanceof TokenfoldError &&
        e.code === 'invalid_value' &&
        e.issues[0]?.path === '/tags',
    );
    assert.deepEqual(user.assert({ name: 'x', tags: [] }), { name: 'x', tags: [] });
  });

  it('checks contains against indexed items even when an array customizes iteration', () => {
    const values = Object.assign([7], {
      *[Symbol.iterator]() {
        yield 'display label';
      },
    });
    for (const extra of [{}, { unevaluatedItems: false }]) {
      const valid = compiler.compile({ contains: { type: 'integer' }, ...extra });
      const invalid = compiler.compile({ contains: { type: 'string' }, ...extra });
      assert.ok(valid.is(values));
      assert.deepEqual(valid.issues(values), []);
      assert.equal(invalid.is(values), false);
      assert.equal(invalid.issues(values)[0]?.keyword, 'contains');
    }
  });

  it('stops contains checks once the lower bound decides the result', () => {
    let calls = 0;
    const configured = new SchemaCompiler({
      formats: {
        label: () => {
          calls++;
          return true;
        },
      },
    });
    const contains = { type: 'string', format: 'label' };
    assert.ok(configured.compile({ contains, minContains: 2 }).is(['a', 'b', 'c']));
    assert.equal(calls, 2);
    calls = 0;
    assert.ok(configured.compile({ contains, minContains: 0 }).is(['a']));
    assert.equal(calls, 0);
    assert.equal(configured.compile({ contains, maxContains: 1 }).is(['a', 'b', 'c']), false);
    assert.equal(calls, 2);
  });

  it('checks uniqueness across mixed primitives and structural values', () => {
    const validator = compiler.compile({ uniqueItems: true });
    const items = [null, false, 0, '0', [0], { a: 1, b: 2 }];
    assert.ok(validator.is(items));
    for (const duplicate of [null, false, -0, '0', [0], { b: 2, a: 1 }]) {
      assert.equal(validator.issues([...items, duplicate])[0]?.keyword, 'uniqueItems');
    }
  });

  it('reuses an unevaluated-items schema while locating failures in each input', () => {
    const validator = compiler.compile({ contains: { type: 'integer' }, unevaluatedItems: false });
    for (const [values, path] of [
      [[1, 'a'], '/1'],
      [['a', 1], '/0'],
    ] as const) {
      assert.deepEqual(validator.issues(values), [
        { path, keyword: 'unevaluatedItems', message: 'unexpected item' },
      ]);
    }
    assert.ok(validator.is([1, 2]));
  });

  it('caps the number of issues', () => {
    const capped = new SchemaCompiler({ maxIssues: 3 }).compile(s.array(s.string()));
    const issues = capped.issues([1, 2, 3, 4, 5, 6]);
    assert.equal(issues.length, 3);
  });

  it('implements Standard Schema v1', () => {
    const standard = user['~standard'];
    assert.equal(standard.version, 1);
    assert.equal(standard.vendor, 'tokenfold');
    assert.deepEqual(standard.validate({ name: 'x', tags: [] }), {
      value: { name: 'x', tags: [] },
    });
    const failed = standard.validate({ name: 'x', tags: [1] });
    assert.ok('issues' in failed && failed.issues !== undefined);
    assert.deepEqual(failed.issues?.[0]?.path, ['tags', '0']);
  });

  it('never throws for a value nested deeply enough to exhaust the stack', () => {
    const tree = compiler.compile(
      s.recursive<{ children: unknown[] }>('Tree', (self) => s.object({ children: s.array(self) })),
    );
    let value: { children: unknown[] } = { children: [] };
    for (let i = 0; i < 100_000; i++) value = { children: [value] };
    assert.equal(tree.is(value), false);
    const result = tree.validate(value);
    assert.equal(result.ok, false);
    assert.equal(result.ok ? '' : result.issues[0]?.keyword, 'depth');
  });

  it('checks a tagged union by its tag and blames the selected branch', () => {
    const event = compiler.compile(
      s.union(
        s.object({ type: s.literal('text'), text: s.string() }),
        s.object({ type: s.literal('image'), url: s.string() }),
      ),
    );
    assert.equal(event.is({ type: 'image', url: 'x' }), true);
    assert.deepEqual(
      event
        .issues({ type: 'image', text: 'x' })
        .map((i) => i.path)
        .sort(),
      ['/text', '/url'],
    );
    assert.equal(event.issues({ type: 'video' })[0]?.path, '/type');
  });

  it('checks multipleOf exactly for decimals', () => {
    const money = compiler.compile(s.number({ multipleOf: 0.01 }));
    assert.equal(money.is(0.07), true);
    assert.equal(money.is(19.99), true);
    assert.equal(money.is(0.075), false);
  });

  it('counts string length in code points', () => {
    const short = compiler.compile(s.string({ maxLength: 2 }));
    assert.equal(short.is('😀😀'), true);
    assert.equal(short.is('😀😀😀'), false);
  });

  it('does not read inherited properties', () => {
    const closed = compiler.compile(s.object({ a: s.optional(s.string()) }));
    const value = Object.create({ inherited: 1 }) as Record<string, unknown>;
    assert.equal(closed.is(value), true);
  });
});

describe('builders', () => {
  it('build plain JSON Schema', () => {
    const schema = s.object(
      { id: s.string(), kind: s.enum(['a', 'b']), note: s.optional(s.nullable(s.string())) },
      { description: 'A thing' },
    );
    assert.deepEqual(JSON.parse(JSON.stringify(schema)), {
      type: 'object',
      properties: {
        id: { type: 'string' },
        kind: { enum: ['a', 'b'] },
        note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
      required: ['id', 'kind'],
      additionalProperties: false,
      description: 'A thing',
    });
  });

  it('carry static types', () => {
    const schema = s.object({
      id: s.string(),
      count: s.optional(s.integer()),
      pair: s.tuple([s.string(), s.boolean()]),
      meta: s.record(s.number()),
    });
    type Value = Static<typeof schema>;
    const value: Value = { id: 'x', pair: ['a', true], meta: { n: 1 } };
    // @ts-expect-error count must be a number
    const wrong: Value = { id: 'x', count: 'one', pair: ['a', true], meta: {} };
    assert.ok(value && wrong);
  });

  it('allow open objects', () => {
    const open = compiler.compile(s.object({ a: s.string() }, { open: true }));
    assert.equal(open.is({ a: 'x', b: 1 }), true);
  });
});

describe('StrictSchemaTransform', () => {
  const strict = new StrictSchemaTransform();

  it('preserves own JSON keys through building and strict conversion', () => {
    const schema = s.object({ ['__proto__']: s.string() });
    const sample = { ['__proto__']: 'label' };
    assert.ok(compiler.compile(schema).is(sample));
    const converted = strict.toStrict(schema);
    assert.deepEqual(converted.required, ['__proto__']);
    assert.ok(compiler.compile(converted).is(sample));
    assert.deepEqual(strict.fromStrict(sample, schema), sample);
    assert.deepEqual(strict.fromStrict({ constructor: null }, schema), { constructor: null });
  });

  it('combines null constraints when round-tripping optional fields', () => {
    const schema = s.object({
      choice: s.optional(s.unsafe({ type: ['string', 'null'], enum: ['red'] })),
      label: s.optional(
        s.unsafe({ type: 'string', anyOf: [{ type: 'null' }, { type: 'string' }] }),
      ),
    });
    const sampled = { choice: null, label: null };
    assert.ok(compiler.compile(strict.toStrict(schema)).is(sampled));
    assert.deepEqual(strict.fromStrict(sampled, schema), {});
  });

  it('makes optional properties nullable and required, and closes objects', () => {
    const schema = s.object({
      path: s.string({ maxLength: 100 }),
      limit: s.optional(s.integer({ minimum: 1, maximum: 50 })),
      filter: s.optional(s.object({ glob: s.string() })),
    });
    assert.deepEqual(strict.toStrict(schema), {
      type: 'object',
      properties: {
        path: { type: 'string', maxLength: 100 },
        limit: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
        filter: {
          anyOf: [
            {
              type: 'object',
              properties: { glob: { type: 'string' } },
              required: ['glob'],
              additionalProperties: false,
            },
            { type: 'null' },
          ],
        },
      },
      required: ['path', 'limit', 'filter'],
      additionalProperties: false,
    });
  });

  it('resolves encoded pointers and array indices consistently with compilation', () => {
    const schema = {
      type: 'object',
      required: ['value'],
      properties: { value: { $ref: '#%2F$defs%2Fchoices/anyOf/0' } },
      $defs: { choices: { anyOf: [{ type: 'integer' }, { type: 'null' }] } },
    };
    const input = { value: 7 };
    assert.ok(compiler.compile(schema).is(input));
    assert.ok(compiler.compile(strict.toStrict(schema)).is(input));
  });

  it('resolves a fragment against the nearest schema resource', () => {
    const schema = {
      type: 'object',
      $defs: { field: { type: 'integer' } },
      properties: {
        detail: {
          type: 'object',
          $id: 'detail.json',
          $defs: { field: { type: 'null' } },
          properties: { value: { $ref: '#/$defs/field' } },
        },
      },
    };
    const input = { detail: { value: null } };
    assert.ok(compiler.compile(schema).is(input));
    assert.deepEqual(strict.fromStrict(input, schema), input);
    assert.ok(compiler.compile(strict.toStrict(schema)).is(input));
  });

  it('preserves nullable fields behind long local reference chains', () => {
    const defs: Record<string, JsonSchema> = { final: { type: 'null' } };
    let target = 'final';
    for (let i = 0; i < 100; i++) {
      defs[String(i)] = { $ref: `#/$defs/${target}` };
      target = String(i);
    }
    const schema = {
      type: 'object',
      $defs: defs,
      properties: { field: { $ref: `#/$defs/${target}` } },
    };
    const input = { field: null };
    assert.ok(compiler.compile(strict.toStrict(schema)).is(input));
    assert.deepEqual(strict.fromStrict(input, schema), input);
  });

  it('checks the final target of a union branch reached through multiple references', () => {
    const schema = {
      type: 'object',
      properties: { item: { anyOf: [{ $ref: '#/$defs/a' }, { type: 'null' }] } },
      $defs: { a: { $ref: '#/$defs/b' }, b: { type: 'object' } },
    };
    assert.throws(() => strict.toStrict(schema), StrictSchemaError);
  });

  it('inlines local $refs and refuses what strict mode cannot express', () => {
    const withRef = {
      type: 'object',
      properties: { at: { $ref: '#/$defs/point', description: 'Where' } },
      required: ['at'],
      $defs: { point: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] } },
    };
    const converted = strict.toStrict(withRef);
    assert.equal(
      (converted.properties as Record<string, Record<string, unknown>>).at?.description,
      'Where',
    );
    assert.equal(converted.$defs, undefined);
    assert.throws(() => strict.toStrict({ type: 'object', oneOf: [] }), StrictSchemaError);
    assert.throws(() => strict.toStrict({ type: 'string' }), /root is not an object/);
    assert.throws(
      () => strict.toStrict({ type: 'object', properties: { a: { $ref: '#' } } }),
      /recursive \$ref/,
    );
    assert.throws(
      () => strict.toStrict({ type: 'object', additionalProperties: true }),
      /open to other properties/,
    );
  });

  it('removes the nulls that stood for omitted optional properties', () => {
    const schema = s.object({
      a: s.string(),
      b: s.optional(s.string()),
      c: s.optional(s.nullable(s.string())),
      items: s.array(s.object({ d: s.optional(s.number()) })),
    });
    const sampled = { a: 'x', b: null, c: null, items: [{ d: null }, { d: 2 }] };
    const restored = strict.fromStrict(sampled, schema);
    assert.deepEqual(restored, { a: 'x', c: null, items: [{}, { d: 2 }] });
    assert.equal(compiler.compile(schema).is(restored), true);
  });
});

describe('formats', () => {
  it('check date-time, including leap seconds in UTC only', () => {
    assert.equal(dateTime('2024-02-29T12:00:00Z'), true);
    assert.equal(dateTime('2023-02-29T12:00:00Z'), false);
    assert.equal(dateTime('2016-12-31T23:59:60Z'), true);
    assert.equal(dateTime('2016-12-31T15:59:60-08:00'), true);
    assert.equal(dateTime('2016-12-31T22:59:60Z'), false);
  });

  it('check emails, including quoted local parts and address literals', () => {
    assert.equal(email('ada@example.com'), true);
    assert.equal(email('"ada lovelace"@example.com'), true);
    assert.equal(email('ada@[192.0.2.1]'), true);
    assert.equal(email('ada@[IPv6:2001:db8::1]'), true);
    assert.equal(email('ada@@example.com'), false);
    assert.equal(email('ada.@example.com'), false);
  });

  it('check URIs by the RFC 3986 grammar', () => {
    assert.equal(uri('https://example.com/a?b#c'), true);
    assert.equal(uri('urn:isbn:0451450523'), true);
    assert.equal(uri('http://999.999.999.999/'), true);
    assert.equal(uri('/relative'), false);
    assert.equal(uri('https://example.org/foo bar'), false);
    assert.equal(uriReference('../relative?x'), true);
    assert.equal(uriReference('a:b/c'), true);
    assert.equal(uriReference('//a@b@c'), false);
  });
});

describe('jsonEqual', () => {
  it('compares JSON values structurally, ignoring key order', () => {
    assert.equal(jsonEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true);
    assert.equal(jsonEqual({ a: 1, b: 2 }, { b: 2, a: 1 }), true);
    assert.equal(jsonEqual([1, 2], [2, 1]), false);
  });
});

it('refuses to close a strict object over an undeclared required property', () => {
  const schema = s.object({ child: s.unsafe({ type: 'object', required: ['name'] }) });
  assert.throws(() => new StrictSchemaTransform().toStrict(schema), StrictSchemaError);
});

it('supports primitive literals in strict tool properties and preserves sibling constraints', () => {
  const strict = new StrictSchemaTransform();
  for (const value of ['read', 2, false, null]) {
    const schema = s.object({ mode: s.literal(value) });
    const validator = compiler.compile(strict.toStrict(schema));
    assert.ok(validator.is({ mode: value }));
    assert.equal(validator.is({ mode: 'other' }), false);
  }
  const schema = s.object({ mode: s.unsafe({ const: 'read', enum: ['write'] }) });
  assert.throws(() => strict.toStrict(schema), StrictSchemaError);
});

it('rejects malformed assertions at their schema pointer', () => {
  for (const [key, value] of Object.entries({
    required: 'name',
    maxLength: -1,
    multipleOf: 0,
    properties: [],
    uniqueItems: 'yes',
  })) {
    const schema = { properties: { child: { [key]: value } } };
    assert.throws(
      () => compiler.compile(schema),
      (err: unknown) => err instanceof SchemaError && err.at === `/properties/child/${key}`,
    );
  }
});

it('checks decimal multiples across rounded, overflowing and underflowing quotients', () => {
  assert.equal(compiler.compile({ multipleOf: 3 }).is(1e17), false);
  assert.equal(compiler.compile({ multipleOf: 3 }).is(3e17), true);
  assert.equal(compiler.compile({ multipleOf: 1e300 }).is(1e-300), false);
  assert.ok(compiler.compile({ multipleOf: 1e-300 }).is(1e300));
});

it('ignores keywords belonging only to another draft when inspecting schema shapes', () => {
  const draft7 = new SchemaCompiler({ draft: '7' });
  assert.ok(draft7.compile({ type: 'string', prefixItems: [123], unevaluatedItems: 0 }).is('ok'));
  assert.ok(compiler.compile({ type: 'string', additionalItems: 'annotation' }).is('ok'));
});

it('uses the format checks validated at construction for every compile', () => {
  const formats = { custom: (text: string): boolean => text === 'valid' };
  const compiler = new SchemaCompiler({ formats });
  formats.custom = () => true;
  const validator = compiler.compile({ type: 'string', format: 'custom' });
  assert.equal(validator.is('invalid'), false);
  assert.equal(validator.is('valid'), true);
});

it('retains the registered reference document as it was validated', () => {
  const uri = 'https://example.test/limit';
  const document = { properties: { count: { maximum: 3 } } };
  const compiler = new SchemaCompiler({ documents: { [uri]: document } });
  document.properties.count.maximum = 9;
  const validator = compiler.compile({ $ref: uri });
  assert.equal(validator.is({ count: 5 }), false);
  assert.equal(validator.is({ count: 3 }), true);
});

it('keeps validation and diagnostics tied to the same schema snapshot', () => {
  const schema = { properties: { count: { maximum: 3 } } };
  const validator = new SchemaCompiler().compile(schema);
  schema.properties.count.maximum = 8;
  const published = validator.schema as typeof schema;
  published.properties.count.maximum = 12;
  const result = validator.validate({ count: 5 });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.issues[0]?.keyword, 'maximum');
  assert.deepEqual(validator.schema, { properties: { count: { maximum: 3 } } });
});

it('bounds root snapshots by compact JSON bytes and stops before later properties', () => {
  const root = { enum: ['é', '"', '\n', '😀'] };
  const bytes = new TextEncoder().encode(JSON.stringify(root)).length;
  assert.ok(new SchemaCompiler({ maxSchemaBytes: bytes }).compile(root).is('é'));
  assert.throws(() => new SchemaCompiler({ maxSchemaBytes: bytes - 1 }).compile(root), SchemaError);
  let reads = 0;
  const oversized = {
    title: 'a'.repeat(128),
    get description() {
      reads++;
      return 'unused';
    },
  };
  assert.throws(() => new SchemaCompiler({ maxSchemaBytes: 32 }).compile(oversized), SchemaError);
  assert.equal(reads, 0);
  assert.throws(() => new SchemaCompiler({ maxSchemaBytes: 0 }), RangeError);
});

it('budgets the entire registered document map, including URI keys', () => {
  const documents = { 'urn:a': true, 'urn:b': false };
  const bytes = JSON.stringify(documents).length;
  assert.doesNotThrow(() => new SchemaCompiler({ documents, maxSchemaBytes: bytes }));
  assert.throws(() => new SchemaCompiler({ documents, maxSchemaBytes: bytes - 1 }), SchemaError);
});

it('enforces the default snapshot budget and permits an explicit increase', () => {
  const root = { description: 'x'.repeat(1_048_576) };
  assert.throws(() => new SchemaCompiler().compile(root), /maxSchemaBytes/);
  assert.ok(new SchemaCompiler({ maxSchemaBytes: 2_097_152 }).compile(root).is(null));
});

it('copies own JSON keys including __proto__ and reads each property once', () => {
  let reads = 0;
  const validator = compiler.compile({
    const: {
      get ['__proto__']() {
        reads++;
        return 'data';
      },
    },
  });
  assert.equal(reads, 1);
  assert.ok(validator.is({ ['__proto__']: 'data' }));
  assert.equal(validator.is({}), false);
});

it('reads compiler registries once when taking its snapshots', () => {
  let formats = 0;
  let documents = 0;
  const compiler = new SchemaCompiler({
    get formats() {
      formats++;
      return { custom: () => true };
    },
    get documents() {
      documents++;
      return { 'urn:example': true };
    },
  });
  assert.ok(compiler.compile({ $ref: 'urn:example' }).is(0));
  assert.deepEqual({ formats, documents }, { formats: 1, documents: 1 });
});

it('preserves the own JSON data of schema records with an inherited prototype', () => {
  const attributes: Record<string, unknown> = Object.create({ ignored: true });
  attributes.type = 'integer';
  const validator = compiler.compile(attributes);
  assert.deepEqual(validator.schema, { type: 'integer' });
  assert.equal(validator.is('one'), false);
});

it('omits reference URI data from compiler and validator diagnostics', () => {
  const marker = 'private-fixture-value';
  const uri = `https://schemas.example/a?key=${marker}`;
  const check = (error: unknown) => error instanceof SchemaError && !error.message.includes(marker);
  assert.throws(() => new SchemaCompiler({ documents: { [uri]: { type: 1 } } }), check);
  const withDoc = new SchemaCompiler({ documents: { [uri]: true } });
  for (const suffix of ['/missing', '#missing', '#/missing', '#%XX']) {
    assert.throws(() => withDoc.compile({ $ref: `${uri}${suffix}` }), check);
  }
  const validator = new SchemaCompiler({ unresolvedRefs: 'reject' }).compile({ $ref: uri });
  const [issue] = validator.issues(null);
  assert.equal(issue?.keyword, '$ref');
  assert.equal(issue?.message.includes(marker), false);
});
