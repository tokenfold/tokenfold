# @tokenfold/schema

JSON Schema validation for tool parameters and other untrusted input. Supports drafts 2020-12 and
7, including `$ref`, `$dynamicRef` and `unevaluated*`. Schemas compile into plain closures without
`eval`, so validation runs under a strict Content Security Policy on Node 24+, Deno, Bun, Cloudflare
Workers and browsers. No dependencies besides `@tokenfold/util`.

```sh
pnpm add @tokenfold/schema
```

## Validate

```ts
import { SchemaCompiler, s } from '@tokenfold/schema';

const compiler = new SchemaCompiler();
const searchArgs = compiler.compile(
  s.object({
    query: s.string({ minLength: 1, maxLength: 200 }),
    limit: s.optional(s.integer({ minimum: 1, maximum: 50 })),
  }),
);

const result = searchArgs.validate(input);
if (result.ok) {
  result.value.query; // typed as string
} else {
  result.issues; // [{ path: '/limit', keyword: 'maximum', message: 'expected <= 50' }]
}
```

A `Validator` has four ways to check a value:

| Method | Returns |
|---|---|
| `is(value)` | A boolean that narrows the type. The fast path: no issues are built |
| `validate(value)` | `{ ok: true, value }` or `{ ok: false, issues }`, with at most `maxIssues` issues |
| `assert(value)` | The typed value, or throws `ValidationError` |
| `issues(value)` | The issues, `[]` when valid |

Validators also implement [Standard Schema](https://standardschema.dev), so they plug into any
library that accepts one.

Validating never throws for any input. A value nested deeply enough to exhaust the stack fails
with a `depth` issue instead.

## Compiler options

| Option | Default | Effect |
|---|---|---|
| `draft` | `'2020-12'` | Draft for schemas whose `$schema` doesn't name one |
| `formats` | none | Format checks by name. Without them `format` is an annotation, as 2020-12 specifies |
| `documents` | `{}` | Other schemas by URI, for `$ref`s that leave the schema |
| `unknownKeywords` | `'ignore'` | `'reject'` throws on keywords the compiler doesn't know, so a typo like `maxLenght` can't silently skip a check |
| `unresolvedRefs` | `'throw'` | `'reject'` compiles a `$ref` to nothing as `false` instead of throwing |
| `maxIssues` | `20` | Most issues reported for one value |
| `maxSchemaBytes` | `1_048_576` | Maximum snapshot size in bytes |
| `maxDepth` | `64` | Deepest schema nesting accepted |
| `maxPatterns` | `1000` | Compiled `pattern` regular expressions kept |
| `maxPatternLength` | `1000` | Longest `pattern` or `patternProperties` source accepted |
| `maxPatternInputLength` | `10_000` | Longest string or property name a pattern runs on; longer ones do not match |
| `untrustedPatterns` | `true` | Refuse patterns prone to catastrophic backtracking (see below) |

Create one `SchemaCompiler` per set of options and reuse it; it shares compiled patterns across
schemas.

Patterns run as ECMAScript regular expressions, which can backtrack exponentially. With
`untrustedPatterns: true`, the default, `compile` throws `SchemaError` for a pattern with a
backreference, or with a repeated group that contains a quantifier and is not anchored by a literal
character the inner quantifier cannot match. `^(a+)+$` and `^(\w+\s?)+$` are refused;
`^[a-z0-9]+(-[a-z0-9]+)*$` and `^\d+(\.\d+)*$` are accepted. The screen catches the common
shapes, not every slow pattern, so every pattern also runs only on strings up to
`maxPatternInputLength`. Set `untrustedPatterns: false` only for schemas you wrote.

`uniqueItems` runs in time linear in the array's size. Issue messages and paths quote at most 200
characters of any value, pattern or property name.

The compiler snapshots external documents at construction and the root schema at compilation. Each root and the entire document registry have separate `maxSchemaBytes` budgets, measured in UTF-8 bytes of compact JSON. The default is 1 MiB. Reading `validator.schema` returns a copy.

## Formats

```ts
import { standardFormats } from '@tokenfold/schema/formats';

const compiler = new SchemaCompiler({ formats: standardFormats });
```

Included: `date`, `time`, `date-time`, `duration`, `hostname`, `email`, `ipv4`, `ipv6`, `uri`,
`uri-reference`, `uuid`, `regex`, `json-pointer` and `relative-json-pointer`. The internationalized
formats (`idn-*`, `iri*`) and `uri-template` aren't included. Pass your own check under that name
to support one.

## Builders

`s` builds plain JSON Schema objects that carry their TypeScript type:

```ts
import { type Static, s } from '@tokenfold/schema';

const user = s.object({ name: s.string(), tags: s.array(s.string()), age: s.optional(s.integer()) });
type User = Static<typeof user>; // { name: string; tags: string[]; age?: number }
```

`s.object` is closed (no other properties) unless you pass `{ open: true }`. The other builders are
`string`, `number`, `integer`, `boolean`, `null`, `unknown`, `literal`, `enum`, `array`, `tuple`,
`record`, `optional`, `nullable`, `union`, `recursive` and `unsafe`.

## Strict tool mode

Some model providers sample tool arguments against the schema, but only accept a strict dialect:
every property required and no extra properties. `StrictSchemaTransform` converts both ways:

```ts
import { StrictSchemaTransform } from '@tokenfold/schema';

const strict = new StrictSchemaTransform();
const sent = strict.toStrict(toolSchema);          // optional properties become nullable and required
const args = strict.fromStrict(sampled, toolSchema); // the nulls standing for omitted properties are removed
```

`toStrict` throws `StrictSchemaError` for schemas the dialect can't express: tuples, unions of
objects, open objects and recursive references. Limits it drops, such as `maximum`, are still
enforced when you validate against the original schema.

## Conformance

Tests run the official [JSON Schema Test Suite](https://github.com/json-schema-org/JSON-Schema-Test-Suite)
for drafts 2020-12 and 7: 4,213 tests. Every required test passes except one. That test switches off
the validation vocabulary through a custom meta-schema, which isn't supported. Optional tests pass
except for the unsupported formats above and `contentEncoding`/`contentMediaType`, which are
annotations only.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/schema` | `s` builders, `SchemaCompiler`, validation and strict tool mode |
| `@tokenfold/schema/formats` | Format checks such as `date`, `dateTime`, `email`, `uri` and `uuid` |

## Related

- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share

## Credits

The compiler is adapted from [pi-schema](https://github.com/earendil-works/pi) (MIT). See
[NOTICE](NOTICE).
