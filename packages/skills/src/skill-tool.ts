import { isJsonObject, type JsonObject, raceAbort } from '@tokenfold/util';
import { SkillError } from './errors.ts';
import type { SkillProvider } from './types.ts';

/** What the tool returns; structurally an agent `ToolResult`. */
export interface SkillToolResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
}

/** The part of an agent `ToolContext` this tool uses. */
export interface SkillToolContext {
  readonly signal: AbortSignal;
}

/**
 * The tool a model uses to load a skill's instructions. Structurally an `@tokenfold/agent` `Tool`,
 * without depending on that package. Only skills with `activation: model` can be loaded by the
 * model; `manual` skills are for a person to ask for.
 */
export class SkillTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonObject;
  readonly traits: { readonly readOnly: true; readonly replaySafe: true };
  readonly #provider: SkillProvider;

  constructor(provider: SkillProvider, options: { name?: string } = {}) {
    if (typeof provider?.activate !== 'function' || typeof provider.list !== 'function') {
      throw new TypeError(
        'provider must be a SkillRegistry, a SkillBundle or another SkillProvider.',
      );
    }
    this.#provider = provider;
    this.name = options.name ?? 'skill';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(this.name))
      throw new TypeError('A tool name must be 1-64 letters, digits, underscores or hyphens.');
    this.description =
      'Load the full instructions of a skill listed in <available_skills>. Call it before doing a task that matches the skill.';
    this.parameters = {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The skill name, as listed.', maxLength: 64 },
        args: {
          type: 'string',
          description: 'Optional arguments for the skill.',
          maxLength: 32768,
        },
      },
      required: ['name'],
      additionalProperties: false,
    };
    this.traits = { readOnly: true, replaySafe: true };
  }

  parse(input: JsonObject): JsonObject {
    if (!isJsonObject(input)) throw new TypeError('Expected a skill argument object.');
    const { name, args } = input;
    if (typeof name !== 'string' || name === '') throw new TypeError('name is required.');
    if (tooLong(name, 64)) throw new TypeError('The skill name exceeds 64 characters.');
    if (args !== undefined && (typeof args !== 'string' || tooLong(args, 32768)))
      throw new TypeError('args must be text of at most 32,768 characters.');
    for (const key in input)
      if (Object.hasOwn(input, key) && key !== 'name' && key !== 'args')
        throw new TypeError('Unexpected skill argument.');
    return args === undefined ? { name } : { name, args };
  }

  async execute(input: JsonObject, context?: SkillToolContext): Promise<SkillToolResult> {
    const signal = context?.signal;
    signal?.throwIfAborted();
    const { name, args } = this.parse(input) as { name: string; args?: string };
    const skills = this.#provider.list();
    const meta = skills.find((s) => s.name === name);
    if (meta === undefined) {
      const available = skills.filter((s) => s.activation === 'model').map((s) => s.name);
      throw new SkillError(
        'unknown_skill',
        `No skill named ${name}. Available: ${available.join(', ') || 'none'}.`,
      );
    }
    if (meta.activation === 'manual')
      throw new SkillError(
        'manual_skill',
        `Skill ${name} can only be loaded when a person asks for it.`,
      );
    if (meta.activation !== 'model')
      throw new SkillError(
        'invalid_activation',
        'This skill does not support on-demand activation.',
      );
    signal?.throwIfAborted();
    const pending = this.#provider.activate(name, args, signal);
    const body = await (signal ? raceAbort(pending, signal) : pending);
    signal?.throwIfAborted();
    if (typeof body !== 'string')
      throw new SkillError('invalid_source', 'Expected skill instructions as text.');
    return { content: [{ type: 'text', text: `<skill name="${name}">\n${body}\n</skill>` }] };
  }
}

function tooLong(text: string, max: number): boolean {
  return text.length > max && (text.length > 2 * max || Array.from(text).length > max);
}
