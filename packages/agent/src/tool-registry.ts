import type { ToolSpec } from '@tokenfold/ai';
import { requireInteger, TokenfoldError } from '@tokenfold/util';
import { TOOL_NAME } from './tool-name.ts';
import type { Tool } from './types.ts';

/** Tools by unique name, and the specs declared to a model. */
export class ToolRegistry {
  readonly #tools = new Map<string, Tool>();

  readonly maxTools: number;

  constructor(tools: readonly Tool[] = [], options: { maxTools?: number } = {}) {
    this.maxTools = requireInteger(options.maxTools ?? 10_000, 'maxTools');

    for (const tool of tools) this.add(tool);
  }

  add(tool: Tool): this {
    const name = tool?.name;
    if (typeof name !== 'string' || !TOOL_NAME.test(name)) {
      throw new TypeError('A tool name must be 1-64 letters, digits, underscores or hyphens.');
    }
    if (typeof tool.execute !== 'function')
      throw new TypeError(`Tool ${name} has no execute method.`);
    if (this.#tools.has(name)) throw new TypeError(`Duplicate tool name: ${name}.`);
    if (this.#tools.size >= this.maxTools)
      throw new TokenfoldError('registry_full', 'The tool registry is full.');
    this.#tools.set(name, tool);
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
