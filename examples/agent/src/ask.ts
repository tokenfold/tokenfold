import { FunctionTool, type Tool } from '@tokenfold/agent';
import { s } from '@tokenfold/schema';
import { raceAbort, requireInteger } from '@tokenfold/util';

export type Ask = (
  prompt: { readonly question: string; readonly choices?: readonly string[] },
  signal: AbortSignal,
) => Promise<string>;

export function askTool(ask: Ask, timeoutMs = 60_000): Tool {
  requireInteger(timeoutMs, 'askTimeoutMs', { min: 1, max: 2_147_483_647 });
  return new FunctionTool({
    name: 'ask',
    description: 'Ask the user a clarifying question, optionally suggesting answers.',
    input: s.object({
      question: s.string({ minLength: 1, maxLength: 1000 }),
      choices: s.optional(s.array(s.string({ minLength: 1, maxLength: 200 }), { maxItems: 8 })),
    }),
    traits: { sequential: true },
    run: async ({ question, choices }, context) => {
      const controller = new AbortController();
      const signal = AbortSignal.any([context.signal, controller.signal]);
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        signal.throwIfAborted();
        const answer = await raceAbort(
          ask({ question, ...(choices && { choices }) }, signal),
          signal,
        );
        if (typeof answer === 'string' && answer.length > 0 && answer.length <= 4000) return answer;
      } catch {
        context.signal.throwIfAborted();
      } finally {
        clearTimeout(timer);
      }
      return { isError: true, content: [{ type: 'text', text: 'No usable answer was received.' }] };
    },
  });
}
