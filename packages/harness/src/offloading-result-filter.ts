import type { ToolCall, ToolResult, ToolResultFilter } from '@tokenfold/agent';
import { raceAbort, requireInteger } from '@tokenfold/util';
import { type ResultAccess, resultAccess } from './tool-result-store.ts';

export class OffloadingResultFilter implements ToolResultFilter {
  readonly #access: ResultAccess;
  readonly #threshold: number;
  constructor(options: ResultAccess & { thresholdChars?: number }) {
    this.#access = resultAccess(options);
    this.#threshold = requireInteger(options.thresholdChars ?? 4096, 'thresholdChars', { min: 1 });
  }
  async filter(call: ToolCall, result: ToolResult, signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    if (
      call.name === 'read_tool_result' ||
      result.content.reduce((n, p) => n + (p.type === 'text' ? p.text.length : p.data.length), 0) <=
        this.#threshold
    )
      return result;
    const { scope, store } = this.#access;
    const reference = await raceAbort(store.put(scope, result, signal), signal);
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(reference)) throw new TypeError('Invalid result reference.');
    return {
      ...result,
      content: [{ type: 'text', text: `[read_tool_result reference=${reference}]` }],
    };
  }
}
