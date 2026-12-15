import { raceAbort } from '@tokenfold/util';
import { ProviderError } from '../errors/provider-error.ts';
import { closeIterator } from '../stream-iterator.ts';
import type { Model, ModelEvent, ModelRequest } from '../types.ts';

/** A decorator's stream needs the caller's signal, like every model call. */
export function requireSignal(request: ModelRequest): AbortSignal {
  if (!(request?.signal instanceof AbortSignal)) throw new TypeError('request.signal is required.');
  return request.signal;
}

/** The error for a stream that ended without its final `done` event. */
export function incomplete(provider: string): ProviderError {
  return new ProviderError(
    provider,
    'incomplete',
    'The provider stream ended before its final reply.',
    {
      retryable: true,
    },
  );
}

/** Each attempt owns the signal sent to the provider, including during iterator cleanup. */
export async function* attemptEvents(
  model: Model,
  request: ModelRequest,
): AsyncGenerator<ModelEvent> {
  request.signal.throwIfAborted();
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, request.signal]);
  let iterator: AsyncIterator<ModelEvent> | undefined;
  let finished = false;
  try {
    iterator = model.stream({ ...request, signal })[Symbol.asyncIterator]();
    while (true) {
      signal.throwIfAborted();
      const next = await raceAbort(iterator.next(), signal);
      signal.throwIfAborted();
      if (next.done) {
        finished = true;
        throw incomplete(model.provider);
      }
      if (next.value.type === 'done') {
        yield next.value;
        return;
      }
      yield next.value;
    }
  } finally {
    lifetime.abort();
    if (iterator && !finished) await raceAbort(closeIterator(iterator), request.signal);
  }
}
