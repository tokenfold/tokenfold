import { safeCall } from '@tokenfold/util';
import { InvalidResponseError } from './errors.ts';
import type { AssistantMessage, Model, ModelEvent, ModelRequest, Pricing, Usage } from './types.ts';

/**
 * Streams a reply to the end and returns the completed message. `observer` sees every event as it
 * arrives (guarded: it cannot affect the result). Throws when the stream ends without `done`.
 */
export async function complete(
  model: Model,
  request: ModelRequest,
  observer?: (event: ModelEvent) => void,
): Promise<{ message: AssistantMessage; usage?: Usage }> {
  for await (const event of model.stream(request)) {
    safeCall(observer, [event]);
    if (event.type === 'done') {
      return { message: event.message, ...(event.usage ? { usage: event.usage } : {}) };
    }
  }
  request.signal.throwIfAborted();
  throw new InvalidResponseError(model.provider, 'the stream ended without a reply.');
}

/** The cost of `usage` in US dollars under `pricing` (prices per million tokens). */
export function cost(usage: Usage, pricing: Pricing): number {
  const tier =
    pricing.tiers
      ?.filter((t) => usage.inputTokens > t.inputTokensAbove)
      .sort((a, b) => b.inputTokensAbove - a.inputTokensAbove)[0] ?? pricing;
  const cached = usage.cachedInputTokens ?? 0;
  const writeLong = usage.cacheWriteLongTokens ?? 0;
  const write = usage.cacheWriteTokens ?? 0;
  const plain = Math.max(0, usage.inputTokens - cached - write - writeLong);
  const perToken = (price: number | undefined, fallback: number): number =>
    (price ?? fallback) / 1_000_000;
  return (
    plain * perToken(tier.input, tier.input) +
    cached * perToken(tier.cachedInput, tier.input) +
    write * perToken(tier.cacheWrite, tier.input) +
    writeLong * perToken(tier.cacheWriteLong, tier.cacheWrite ?? tier.input) +
    usage.outputTokens * perToken(tier.output, tier.output)
  );
}
