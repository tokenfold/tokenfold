import type { ToolSpec } from '@tokenfold/ai';
import { type Schema, SchemaCompiler, type Static, type Validator } from '@tokenfold/schema';
import type { JsonObject } from '@tokenfold/util';
import { ToolInputError } from './tool-input-error.ts';
import type { Tool, ToolContext, ToolResult, ToolTraits } from './types.ts';

const NAME = /^[A-Za-z0-9_-]{1,64}$/;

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
    if (typeof options.name !== 'string' || !NAME.test(options.name)) {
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

export interface FunctionToolOptions<S extends Schema>
  extends Omit<BaseToolOptions<Static<S>>, 'input'> {
  readonly input: S;
  run(input: Static<S>, context: ToolContext): Promise<ToolResult | string>;
}

/** A tool that is a single function. */
export class FunctionTool<S extends Schema> extends BaseTool<Static<S>> {
  readonly #run: FunctionToolOptions<S>['run'];

  constructor(options: FunctionToolOptions<S>) {
    super(options as BaseToolOptions<Static<S>>);
    if (typeof options.run !== 'function')
      throw new TypeError(`Tool ${options.name} needs a run function.`);
    this.#run = options.run;
  }

  protected run(input: Static<S>, context: ToolContext): Promise<ToolResult | string> {
    return this.#run(input, context);
  }
}

/** Tools by unique name, and the specs declared to a model. */
export class ToolRegistry {
  readonly #tools = new Map<string, Tool>();

  constructor(tools: readonly Tool[] = []) {
    for (const tool of tools) this.add(tool);
  }

  add(tool: Tool): this {
    if (typeof tool?.name !== 'string' || !NAME.test(tool.name)) {
      throw new TypeError('A tool name must be 1-64 letters, digits, underscores or hyphens.');
    }
    if (typeof tool.execute !== 'function')
      throw new TypeError(`Tool ${tool.name} has no execute method.`);
    if (this.#tools.has(tool.name)) throw new TypeError(`Duplicate tool name: ${tool.name}.`);
    this.#tools.set(tool.name, tool);
    return this;
  }

  get(name: string): Tool | undefined {
    return this.#tools.get(name);
  }

  list(): readonly Tool[] {
    return [...this.#tools.values()];
  }

  get names(): readonly string[] {
    return [...this.#tools.keys()];
  }

  /** The specs to declare, limited to `active` when given. */
  specs(active?: ReadonlySet<string>): ToolSpec[] {
    return this.list()
      .filter((tool) => active === undefined || active.has(tool.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...(tool.strict === undefined ? {} : { strict: tool.strict }),
      }));
  }
}
