import type { Tool, ToolContext, ToolResult, ToolTraits } from '@tokenfold/agent';
import { type JsonObject, raceAbort, requireInteger } from '@tokenfold/util';
import { type ResultAccess, resultAccess } from './tool-result-store.ts';

/** Page through model-visible parts. Never expose application-only structured data. */
export class ReadToolResultTool implements Tool {
  readonly name = 'read_tool_result';
  readonly description =
    'Read a saved result by reference. Parts and text offsets start at zero. Use the returned next offset or part to continue.';
  readonly traits: ToolTraits = { readOnly: true, replaySafe: true };
  readonly #access: ResultAccess;
  readonly #maxChars: number;
  readonly #maxImageBytes: number;
  constructor(options: ResultAccess & { maxChars?: number; maxImageBytes?: number }) {
    this.#access = resultAccess(options);
    this.#maxChars = requireInteger(options.maxChars ?? 4096, 'maxChars', { min: 1 });
    this.#maxImageBytes = requireInteger(options.maxImageBytes ?? 1048576, 'maxImageBytes');
  }
  get parameters(): JsonObject {
    return {
      type: 'object',
      additionalProperties: false,
      required: ['reference'],
      properties: {
        reference: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
        part: { type: 'integer', minimum: 0 },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: this.#maxChars },
      },
    };
  }
  parse(input: JsonObject): JsonObject {
    if (
      typeof input.reference !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(input.reference) ||
      Object.keys(input).some((k) => !['reference', 'part', 'offset', 'limit'].includes(k))
    )
      throw new TypeError('Invalid reference.');
    return {
      reference: input.reference,
      part: requireInteger(input.part === undefined ? 0 : input.part, 'part'),
      offset: requireInteger(input.offset === undefined ? 0 : input.offset, 'offset'),
      limit: requireInteger(input.limit === undefined ? this.#maxChars : input.limit, 'limit', {
        min: 1,
        max: this.#maxChars,
      }),
    };
  }
  async execute(input: JsonObject, context: ToolContext): Promise<ToolResult> {
    const { reference, part, offset, limit } = this.parse(input) as {
      reference: string;
      part: number;
      offset: number;
      limit: number;
    };
    const { scope, store } = this.#access;
    const result = await raceAbort(store.get(scope, reference, context.signal), context.signal);
    const p = result?.content[part];
    if (
      !result ||
      !p ||
      (p.type === 'image'
        ? offset !== 0 || p.data.length > this.#maxImageBytes
        : offset > p.text.length)
    )
      return { isError: true, content: [{ type: 'text', text: 'Result page unavailable.' }] };
    const next =
      p.type === 'text' && offset + limit < p.text.length
        ? `part=${part} offset=${offset + limit}`
        : part + 1 < result.content.length
          ? `part=${part + 1}`
          : 'end';
    return {
      content: [
        {
          type: 'text',
          text: `[Saved ${result.isError ? 'error' : 'result'}, next ${next}]\n`,
        },
        p.type === 'image' ? p : { type: 'text', text: p.text.slice(offset, offset + limit) },
      ],
    };
  }
}
