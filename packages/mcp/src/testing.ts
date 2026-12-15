import { requireInteger, TokenfoldError } from '@tokenfold/util';
import { type ConformanceCase, conformanceCases } from '@tokenfold/util/testing';
import type { TokenStore } from './oauth/token-store.ts';
import type { McpTransport, Replies } from './transport.ts';
import { readIterator } from './transport-iterator.ts';

export type { ConformanceCase } from '@tokenfold/util/testing';
export { LoopbackTransport, type LoopbackTransportOptions } from './testing/loopback-transport.ts';

/** Collect one bounded reply under the running probe's deadline. */
async function drain<T>(
  replies: AsyncIterable<T> | Iterable<T>,
  signal: AbortSignal,
  max: number,
): Promise<T[]> {
  const iterator =
    Symbol.asyncIterator in replies ? replies[Symbol.asyncIterator]() : replies[Symbol.iterator]();
  const values: T[] = [];
  for await (const value of readIterator(iterator, signal)) {
    if (values.length >= max)
      throw new TokenfoldError('conformance_failed', 'Too many replies in a test exchange.');
    values.push(value);
  }
  return values;
}

async function checkPingReply(
  replies: Replies,
  id: number,
  signal: AbortSignal,
  max: number,
): Promise<void> {
  let matches = 0;
  for (const reply of await drain(replies, signal, max)) {
    if ('result' in reply && reply.id === id) matches++;
  }
  if (matches !== 1)
    throw new TokenfoldError('conformance_failed', 'Expected one matching ping result.');
}

/**
 * Supply a fresh transport connected to a test peer that answers JSON-RPC ping. A peer that
 * offers no session stream is fine: `openStream` may resolve to `undefined`.
 */
export function mcpTransportConformance(
  create: (signal?: AbortSignal) => McpTransport | Promise<McpTransport>,
  options: { maxReplyMessages?: number; timeoutMs?: number } = {},
): ConformanceCase[] {
  const max = requireInteger(options.maxReplyMessages ?? 256, 'maxReplyMessages', { min: 1 });
  const ms = requireInteger(options.timeoutMs ?? 5000, 'timeoutMs', { min: 1, max: 2_147_483_647 });
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' } as const;
  return conformanceCases(
    [
      {
        name: 'receives a reply correlated with the request and resets the session',
        async run(signal) {
          const transport = await create(signal);
          try {
            const replies = await transport.send({ ...ping }, { signal });
            await checkPingReply(replies, ping.id, signal, max);
            transport.resetSession();
            if (transport.sessionId !== undefined)
              throw new TokenfoldError('conformance_failed', 'Session was retained after reset.');
          } finally {
            await transport.close(signal);
          }
        },
      },
      {
        name: 'rejects a cancelled request with the abort reason',
        async run(signal) {
          const transport = await create(signal);
          const aborted = AbortSignal.abort(new Error('cancelled'));
          try {
            await transport.send({ ...ping }, { signal: aborted });
          } catch (error) {
            if (error === aborted.reason) return;
            throw error;
          } finally {
            await transport.close(signal);
          }
          throw new TokenfoldError('conformance_failed', 'A cancelled send succeeded.');
        },
      },
      {
        name: 'ends or rejects replies aborted mid-stream and stays usable',
        async run(signal) {
          const transport = await create(signal);
          try {
            const controller = new AbortController();
            const reason = new Error('stopped reading');
            const replies = await transport.send(
              { ...ping },
              {
                signal: AbortSignal.any([signal, controller.signal]),
              },
            );
            controller.abort(reason);
            try {
              await drain(replies, signal, max);
            } catch (error) {
              if (error !== reason) throw error;
            }
            const recoveryId = ping.id + 1;
            const again = await transport.send({ ...ping, id: recoveryId }, { signal });
            await checkPingReply(again, recoveryId, signal, max);
          } finally {
            await transport.close(signal);
          }
        },
      },
      {
        name: 'opens the session stream, or reports none, and ends it on abort',
        async run(signal) {
          const transport = await create(signal);
          try {
            if (transport.openStream === undefined) return;
            const controller = new AbortController();
            const reason = new Error('stopped listening');
            const stream = await transport.openStream({
              signal: AbortSignal.any([signal, controller.signal]),
            });
            if (stream === undefined) return;
            if (typeof stream[Symbol.asyncIterator] !== 'function')
              throw new TokenfoldError(
                'conformance_failed',
                'openStream returned something that is not an async iterable.',
              );
            controller.abort(reason);
            try {
              await drain(stream, signal, max);
            } catch (error) {
              if (error !== reason) throw error;
            }
          } finally {
            await transport.close(signal);
          }
        },
      },
      {
        name: 'closes idempotently and refuses to send after close',
        async run(signal) {
          const transport = await create(signal);
          await transport.close(signal);
          await transport.close(signal);
          if (transport.sessionId !== undefined)
            throw new TokenfoldError('conformance_failed', 'Session was retained after close.');
          try {
            const replies = await transport.send({ ...ping }, { signal });
            await drain(replies, signal, max);
          } catch (error) {
            if (error instanceof TokenfoldError && error.code === 'conformance_failed') throw error;
            return;
          }
          throw new TokenfoldError('conformance_failed', 'A send after close succeeded.');
        },
      },
    ],
    { timeoutMs: ms },
  );
}

/** Supply an empty token store. Each probe uses its own instance. */
export function tokenStoreConformance(
  create: (signal?: AbortSignal) => TokenStore | Promise<TokenStore>,
): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'round-trips, replaces and deletes a token store entry',
      async run(signal) {
        const store = await create(signal);
        await store.set('sample', 'one', signal);
        if ((await store.get('sample', signal)) !== 'one')
          throw new TokenfoldError('conformance_failed', 'Token store lost a write.');
        await store.set('sample', 'two', signal);
        if ((await store.get('sample', signal)) !== 'two')
          throw new TokenfoldError('conformance_failed', 'Token store lost a replacement.');
        await store.delete('sample', signal);
        if ((await store.get('sample', signal)) !== undefined)
          throw new TokenfoldError('conformance_failed', 'Token store retained a deleted value.');
      },
    },
    {
      name: 'refuses cancelled token reads, writes and deletions',
      async run(signal) {
        const store = await create(signal);
        await store.set('sample', 'saved', signal);
        const aborted = AbortSignal.abort(new Error('cancelled'));
        for (const op of [
          () => store.get('sample', aborted),
          () => store.set('sample', 'changed', aborted),
          () => store.delete('sample', aborted),
        ]) {
          try {
            await op();
          } catch (error) {
            if (error === aborted.reason) continue;
            throw error;
          }
          throw new TokenfoldError('conformance_failed', 'Token store ignored cancellation.');
        }
        if ((await store.get('sample', signal)) !== 'saved')
          throw new TokenfoldError('conformance_failed', 'Cancelled operation changed the store.');
      },
    },
  ]);
}
