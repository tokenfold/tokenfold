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
