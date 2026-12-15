import { raceAbort, safeCall } from '@tokenfold/util';
import { McpProtocolError } from './errors/mcp-protocol-error.ts';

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
