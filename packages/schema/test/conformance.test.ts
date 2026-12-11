// The official JSON-Schema-Test-Suite (vendored under fixtures/, MIT licensed), drafts 2020-12 and 7.
// Every test must pass except those matched by a rule in KNOWN_FAILURES, each with its reason. A
// failure no rule explains fails the run, and so does a rule that no longer matches any failure.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { standardFormats } from '../src/formats.ts';
import { type JsonSchema, SchemaCompiler } from '../src/index.ts';

interface SuiteGroup {
  readonly description: string;
  readonly schema: JsonSchema;
  readonly tests: readonly {
    readonly description: string;
    readonly data: unknown;
    readonly valid: boolean;
  }[];
}

const fixtures = fileURLToPath(new URL('fixtures', import.meta.url));
const suiteRoot = join(fixtures, 'json-schema-test-suite');

function jsonFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...jsonFiles(path));
    else if (entry.endsWith('.json')) out.push(path);
  }
  return out;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function documents(): Record<string, JsonSchema> {
  const docs: Record<string, JsonSchema> = {};
  const remotes = join(suiteRoot, 'remotes');
  for (const path of jsonFiles(remotes)) {
    docs[`http://localhost:1234/${relative(remotes, path).replaceAll('\\', '/')}`] = readJson(path);
  }
  const meta = join(fixtures, 'meta-schemas');
  docs['http://json-schema.org/draft-07/schema'] = readJson(join(meta, 'draft-07-schema.json'));
  docs['https://json-schema.org/draft/2020-12/schema'] = readJson(
    join(meta, 'draft2020-12-schema.json'),
  );
  for (const vocabulary of [
    'core',
    'applicator',
    'unevaluated',
    'validation',
    'meta-data',
    'format-annotation',
    'content',
  ]) {
    docs[`https://json-schema.org/draft/2020-12/meta/${vocabulary}`] = readJson(
      join(meta, `draft2020-12-meta-${vocabulary}.json`),
    );
  }
  return docs;
}

/** What tokenfold deliberately does not support: a substring of `file > group > test`, and why. */
const KNOWN_FAILURES: readonly (readonly [match: string, reason: string])[] = [
  [
    '/vocabulary > schema that uses custom metaschema with with no validation vocabulary',
    'Vocabularies switched off by a custom meta-schema are not supported.',
  ],
  [
    '/optional/format-assertion > ',
    "Format assertion is set by the compiler's formats option, not by a meta-schema.",
  ],
  ['/optional/cross-draft > ', 'A $ref into a document of another draft uses the compiling draft.'],
  ['draft7/optional/content > ', 'contentEncoding and contentMediaType are annotations only.'],
  [
    '/optional/format/hostname > validation of A-label (punycode) host names',
    'Punycode labels are checked as ASCII labels; IDNA 2008 rules are not applied.',
  ],
  ['/optional/format/idn-email > ', 'Internationalized formats are not provided.'],
  ['/optional/format/idn-hostname > ', 'Internationalized formats are not provided.'],
  ['/optional/format/iri > ', 'Internationalized formats are not provided.'],
  ['/optional/format/iri-reference > ', 'Internationalized formats are not provided.'],
  ['/optional/format/uri-template > ', 'The uri-template format is not provided.'],
];

interface Outcome {
  readonly id: string;
  readonly passed: boolean;
}

function runFile(
  path: string,
  draft: '2020-12' | '7',
  docs: Record<string, JsonSchema>,
): Outcome[] {
  const name = relative(join(suiteRoot, 'tests'), path).replace(/\.json$/, '');
  const isFormat = name.includes('/optional/format/');
  const compiler = new SchemaCompiler({
    draft,
    documents: docs,
    ...(isFormat ? { formats: standardFormats } : {}),
  });
  const outcomes: Outcome[] = [];
  for (const group of readJson<SuiteGroup[]>(path)) {
    let validate: ((value: unknown) => boolean) | undefined;
    let compileError: unknown;
    try {
      const validator = compiler.compile(group.schema);
      validate = (value) => {
        const result = validator.validate(value);
        assert.equal(result.ok, validator.is(value), group.description);
        if (result.ok) assert.equal(result.value, value);
        else {
          assert.ok(result.issues.length > 0 && result.issues.length <= compiler.maxIssues);
          for (const issue of result.issues) {
            assert.ok(issue.path === '' || issue.path.startsWith('/'), issue.path);
            assert.ok(issue.message.length > 0 && issue.keyword.length > 0);
          }
        }
        return result.ok;
      };
    } catch (error) {
      compileError = error;
    }
    for (const test of group.tests) {
      const id = `${name} > ${group.description} > ${test.description}`;
      const passed = validate !== undefined && validate(test.data) === test.valid;
      if (!passed && compileError !== undefined && !name.includes('/optional/')) {
        throw new Error(`${id}: compile failed: ${String(compileError)}`);
      }
      outcomes.push({ id, passed });
    }
  }
  return outcomes;
}

describe('JSON-Schema-Test-Suite', () => {
  const docs = documents();
  const outcomes: Outcome[] = [];
  for (const [dir, draft] of [
    ['draft2020-12', '2020-12'],
    ['draft7', '7'],
  ] as const) {
    for (const path of jsonFiles(join(suiteRoot, 'tests', dir))) {
      outcomes.push(...runFile(path, draft, docs));
    }
  }

  it('runs the whole suite', () => {
    assert.ok(outcomes.length > 3000, `expected the full suite, found ${outcomes.length} tests`);
  });

  it('passes every test that no known-failure rule explains', () => {
    const failed = outcomes.filter((o) => !o.passed).map((o) => o.id);
    const unexplained = failed.filter(
      (id) => !KNOWN_FAILURES.some(([match]) => id.includes(match)),
    );
    assert.deepEqual(unexplained, []);
  });

  it('has no stale known-failure rules', () => {
    const failed = outcomes.filter((o) => !o.passed).map((o) => o.id);
    const stale = KNOWN_FAILURES.filter(([match]) => !failed.some((id) => id.includes(match)));
    assert.deepEqual(stale, []);
  });

  it('passes every required (non-optional) test except vocabularies', () => {
    const required = outcomes.filter((o) => !o.id.includes('/optional/') && !o.passed);
    assert.ok(required.every((o) => o.id.includes('/vocabulary > ')));
  });
});
