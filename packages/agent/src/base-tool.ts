import { type Schema, SchemaCompiler, type Validator } from '@tokenfold/schema';
import type { JsonObject } from '@tokenfold/util';
import { ToolInputError } from './tool-input-error.ts';
import { TOOL_NAME } from './tool-name.ts';
import type { Tool, ToolContext, ToolResult, ToolTraits } from './types.ts';

export interface BaseToolOptions<I> {
  readonly name: string;
  readonly description: string;
  /** The input schema, from the `s` builders or plain JSON Schema typed with `s.unsafe`. */
  readonly input: Schema<I>;
  readonly traits?: ToolTraits;
  readonly strict?: 'prefer' | 'require';
  /** The compiler for the input schema. Share one across tools to share compiled patterns. */
  readonly compiler?: SchemaCompiler;
}

/**
 * A tool whose input is validated against its schema before the gate sees it, and whose string
 * results are normalized into a `ToolResult`. Subclasses implement `run` with typed input.
 */
export abstract class BaseTool<I> implements Tool {
  readonly name: string;
  readonly description: string;
  declare readonly parameters: JsonObject;
  readonly traits: ToolTraits;
  readonly strict: 'prefer' | 'require' | undefined;
  readonly #validator: Validator<I>;

  protected constructor(options: BaseToolOptions<I>) {
    if (typeof options.name !== 'string' || !TOOL_NAME.test(options.name)) {
      throw new TypeError('A tool name must be 1-64 letters, digits, underscores or hyphens.');
    }
    if (typeof options.description !== 'string' || options.description.trim() === '') {
      throw new TypeError(`Tool ${options.name} needs a description.`);
    }
    this.name = options.name;
    this.description = options.description;
    this.traits = { ...options.traits };
    this.strict = options.strict;
    this.#validator = (options.compiler ?? new SchemaCompiler()).compile(
      options.input,
    ) as Validator<I>;
    // Keep the tool declaration enumerable for callers that copy a tool specification.
    Object.defineProperty(this, 'parameters', {
      enumerable: true,
      configurable: true,
      get: () => this.#validator.schema as JsonObject,
    });
  }

  parse(input: JsonObject): JsonObject {
    const result = this.#validator.validate(input);
    if (result.ok) return input;
    throw new ToolInputError(this.name, result.issues);
  }

  async execute(input: JsonObject, context: ToolContext): Promise<ToolResult> {
    const result = await this.run(input as I, context);
    return typeof result === 'string' ? { content: [{ type: 'text', text: result }] } : result;
  }

  protected abstract run(input: I, context: ToolContext): Promise<ToolResult | string>;
}
