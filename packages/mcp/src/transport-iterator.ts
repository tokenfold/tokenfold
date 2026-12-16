import { raceAbort, safeCall } from '@tokenfold/util';
import { McpProtocolError } from './errors/mcp-protocol-error.ts';

export function transportIterator<T>(
  source: AsyncIterable<T> | Iterable<T>,
): AsyncIterator<T> | Iterator<T> {
  return readTransportValue(() =>
    Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator](),
  );
}

/** Clean up a transport resource that becomes available after the caller has stopped waiting. */
export async function awaitOpening<T>(
  opening: Promise<T>,
  signal: AbortSignal,
  release: (value: T) => unknown,
): Promise<T> {
  try {
    const result = await raceAbort(opening, signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (signal.aborted) void opening.then(release).catch(() => undefined);
    throw error;
  }
}

export function releaseSource<T>(source: AsyncIterable<T> | Iterable<T> | undefined): unknown {
  return source === undefined ? undefined : transportIterator(source).return?.();
}

export async function* readIterator<T>(
  iterator: AsyncIterator<T> | Iterator<T>,
  signal: AbortSignal,
  maxMessages?: number,
): AsyncGenerator<T> {
  let count = 0;
  let finished = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await raceAbort(Promise.resolve(iterator.next()), signal);
      signal.throwIfAborted();
      if (next === null || typeof next !== 'object')
        throw new McpProtocolError('invalid iterator result.');
      const done = readTransportValue(() => next.done);
      if (done !== undefined && typeof done !== 'boolean')
        throw new McpProtocolError('invalid iterator result.');
      if (done) {
        finished = true;
        return;
      }
      if (maxMessages !== undefined && ++count > maxMessages)
        throw new McpProtocolError(
          `the request exceeded its limit of ${maxMessages} reply messages.`,
        );
      yield readTransportValue(() => next.value);
    }
  } finally {
    if (!finished) safeCall(() => iterator.return?.(), []);
  }
}

export function readTransportValue<T>(read: () => T): T {
  try {
    return read();
  } catch (cause) {
    throw new McpProtocolError('the transport returned an unreadable stream value.', { cause });
  }
}
