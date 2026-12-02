import { requireInteger, requireOneOf } from '@tokenfold/util';
import type { Static } from './builders.ts';
import { Compiler } from './compiler.ts';
import { SchemaError } from './errors.ts';
import { inspectSchema } from './inspector.ts';
import { RegexCache } from './regex-cache.ts';
import { isSchemaObject } from './resolver.ts';
import type { Draft, FormatCheck, JsonSchema } from './types.ts';
import { Validator } from './validator.ts';

export interface SchemaCompilerOptions {
  /**
   * The draft whose rules apply when a schema does not say. A schema's own `$schema` naming draft 7
   * or 2020-12 wins. Defaults to `'2020-12'`.
   */
  draft?: Draft;
  /**
   * Format checks by name. Without one, `format` is an annotation only, as draft 2020-12 specifies.
   * The standard set is `standardFormats` from `@tokenfold/schema/formats`.
   */
  formats?: Readonly<Record<string, FormatCheck>>;
  /** Other schema documents by URI, for `$ref`s that leave the schema being compiled. */
  documents?: Readonly<Record<string, JsonSchema>>;
  /**
   * What a keyword the compiler does not know does: `'ignore'` (the default, as JSON Schema
   * specifies) or `'reject'`, which makes `compile` throw so a misspelled keyword is never silently
   * unchecked.
   */
  unknownKeywords?: 'ignore' | 'reject';
  /**
   * What a `$ref` that names nothing does: `'throw'` (default) makes `compile` throw; `'reject'`
   * compiles it as `false`, so only values reaching it fail.
   */
  unresolvedRefs?: 'throw' | 'reject';
  /** Most issues `validate` reports for one value. Defaults to 20. */
  maxIssues?: number;
  /** Deepest schema nesting `compile` accepts. Defaults to 64. */
  maxDepth?: number;
  /** Most distinct `pattern` regular expressions kept compiled. Defaults to 1,000. */
  maxPatterns?: number;
}

const DRAFT_7 = /^https?:\/\/json-schema\.org\/draft-07\/schema#?$/;
const DRAFT_2020 = /^https?:\/\/json-schema\.org\/draft\/2020-12\/schema#?$/;

/**
 * Compiles JSON Schemas into `Validator`s. Holds the options and the compiled regular expressions
 * shared by every schema it compiles, so create one per set of options and reuse it.
 *
 * Compiling never uses `eval` or `new Function`, so it works under a strict Content Security Policy
 * and on every runtime. Patterns from untrusted schemas run as ECMAScript regular expressions; a
 * pathological pattern can be slow on a long string, so bound string lengths where schemas come from
 * parties you do not trust.
 */
export class SchemaCompiler {
  readonly draft: Draft;
  readonly unknownKeywords: 'ignore' | 'reject';
  readonly unresolvedRefs: 'throw' | 'reject';
  readonly maxIssues: number;
  readonly maxDepth: number;
  readonly #formats: Readonly<Record<string, FormatCheck>> | undefined;
  readonly #documents: Readonly<Record<string, JsonSchema>>;
  readonly #regexes: RegexCache;

  constructor(options: SchemaCompilerOptions = {}) {
    this.draft = requireOneOf(options.draft ?? '2020-12', 'draft', ['2020-12', '7']);
    this.unknownKeywords = requireOneOf(options.unknownKeywords ?? 'ignore', 'unknownKeywords', [
      'ignore',
      'reject',
    ]);
    this.unresolvedRefs = requireOneOf(options.unresolvedRefs ?? 'throw', 'unresolvedRefs', [
      'throw',
      'reject',
    ]);
    this.maxIssues = requireInteger(options.maxIssues ?? 20, 'maxIssues', { min: 1 });
    this.maxDepth = requireInteger(options.maxDepth ?? 64, 'maxDepth', { min: 1, max: 1024 });
    const maxPatterns = requireInteger(options.maxPatterns ?? 1000, 'maxPatterns', { min: 1 });
    if (options.formats !== undefined) {
      for (const [name, check] of Object.entries(options.formats)) {
        if (typeof check !== 'function') throw new TypeError(`formats.${name} must be a function.`);
      }
    }
    this.#formats = options.formats;
    this.#documents = { ...options.documents };
    this.#regexes = new RegexCache(maxPatterns);
    for (const [uri, document] of Object.entries(this.#documents)) {
      try {
        inspectSchema(document, { maxDepth: this.maxDepth, unknownKeywords: this.unknownKeywords });
      } catch (error) {
        if (error instanceof SchemaError) {
          throw new SchemaError(`In document ${uri}: ${error.message}`, error.at, { cause: error });
        }
        throw error;
      }
    }
  }

  /**
   * Compiles `schema`. Throws `SchemaError` when it is malformed, too deeply nested, uses an unknown
   * keyword (with `unknownKeywords: 'reject'`) or has a `$ref` that names nothing. The schema is
   * read, never modified.
   */
  compile<const S extends JsonSchema>(schema: S): Validator<Static<S>> {
    inspectSchema(schema, { maxDepth: this.maxDepth, unknownKeywords: this.unknownKeywords });
    let compiler: Compiler;
    try {
      compiler = Compiler.for(schema, {
        draft: this.#draftOf(schema),
        formats: this.#formats,
        documents: this.#documents,
        rejectUnresolved: this.unresolvedRefs === 'reject',
        regexes: this.#regexes,
      });
    } catch (error) {
      if (error instanceof SchemaError) throw error;
      if (error instanceof RangeError) {
        throw new SchemaError('The schema is too deeply recursive to compile', '', {
          cause: error,
        });
      }
      throw new SchemaError('The schema could not be compiled', '', { cause: error });
    }
    return new Validator<Static<S>>(schema, compiler, this.maxIssues);
  }

  #draftOf(schema: JsonSchema): Draft {
    if (!isSchemaObject(schema) || typeof schema.$schema !== 'string') return this.draft;
    if (DRAFT_7.test(schema.$schema)) return '7';
    if (DRAFT_2020.test(schema.$schema)) return '2020-12';
    return this.draft;
  }
}
