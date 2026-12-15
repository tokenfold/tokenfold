import type { Schema, Static } from '@tokenfold/schema';
import { BaseTool, type BaseToolOptions } from './base-tool.ts';
import type { ToolContext, ToolResult } from './types.ts';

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
