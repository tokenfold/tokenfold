import type { TokenStore } from './oauth/token-store.ts';
import type { McpTransport } from './transport.ts';

export interface ConformanceCase {
  readonly name: string;
  run(): Promise<void>;
}

/** Supply a fresh transport connected to a test peer that answers JSON-RPC ping. */
export function mcpTransportConformance(
  create: () => McpTransport | Promise<McpTransport>,
): ConformanceCase[] {
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' } as const;
  return [
    {
      name: 'receives a reply correlated with the request and resets the session',
      async run() {
        const transport = await create();
        try {
          const replies = await transport.send(ping, { signal: AbortSignal.timeout(5000) });
          let matches = 0;
          for await (const reply of replies) {
            if ('result' in reply && reply.id === ping.id) matches++;
          }
          if (matches !== 1) throw new Error('Expected one matching ping result.');
          transport.resetSession();
          if (transport.sessionId !== undefined)
            throw new Error('Session was retained after reset.');
        } finally {
          await transport.close();
        }
      },
    },
    {
      name: 'rejects a cancelled request with the abort reason',
      async run() {
        const transport = await create();
        const signal = AbortSignal.abort(new Error('cancelled'));
        try {
          await transport.send(ping, { signal });
        } catch (error) {
          if (error === signal.reason) return;
          throw error;
        } finally {
          await transport.close();
        }
        throw new Error('A cancelled send succeeded.');
      },
    },
  ];
}

/** Supply an empty token store. Each probe uses its own instance. */
export function tokenStoreConformance(
  create: () => TokenStore | Promise<TokenStore>,
): ConformanceCase[] {
  return [
    {
      name: 'round-trips, replaces and deletes a token store entry',
      async run() {
        const store = await create();
        const signal = AbortSignal.timeout(5000);
        await store.set('sample', 'one', signal);
        if ((await store.get('sample', signal)) !== 'one')
          throw new Error('Token store lost a write.');
        await store.set('sample', 'two', signal);
        if ((await store.get('sample', signal)) !== 'two')
          throw new Error('Token store lost a replacement.');
        await store.delete('sample', signal);
        if ((await store.get('sample', signal)) !== undefined)
          throw new Error('Token store retained a deleted value.');
      },
    },
    {
      name: 'refuses cancelled token reads, writes and deletions',
      async run() {
        const store = await create();
        await store.set('sample', 'saved');
        const signal = AbortSignal.abort(new Error('cancelled'));
        for (const op of [
          () => store.get('sample', signal),
          () => store.set('sample', 'changed', signal),
          () => store.delete('sample', signal),
        ]) {
          try {
            await op();
          } catch (error) {
            if (error === signal.reason) continue;
            throw error;
          }
          throw new Error('Token store ignored cancellation.');
        }
        if ((await store.get('sample')) !== 'saved')
          throw new Error('Cancelled operation changed the store.');
      },
    },
  ];
}
