import { raceAbort, safeCall } from '@tokenfold/util';
import { InvalidResponseError } from './errors/invalid-response-error.ts';
import { closeIterator } from './stream-iterator.ts';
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
  const { signal } = request;
  signal.throwIfAborted();
  const lifetime = new AbortController();
  const providerSignal = AbortSignal.any([signal, lifetime.signal]);
  let iterator: AsyncIterator<ModelEvent> | undefined;
  let finished = false;
  let usage: Usage | undefined;
  try {
    iterator = model.stream({ ...request, signal: providerSignal })[Symbol.asyncIterator]();
    while (true) {
      const next = await raceAbort(iterator.next(), signal);
      signal.throwIfAborted();
      if (next.done) {
        finished = true;
        break;
      }
      const event = next.value;
      if (observer !== undefined) safeCall(observer, [structuredClone(event)]);
      signal.throwIfAborted();
      if (event.type === 'usage') usage = event.usage;
      if (event.type === 'done') {
        usage = event.usage ?? usage;
        return { message: event.message, ...(usage === undefined ? {} : { usage }) };
      }
    }
  } finally {
    lifetime.abort();
    if (iterator && !finished) await raceAbort(closeIterator(iterator), signal);
  }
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
