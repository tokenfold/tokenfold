import { type ConformanceCase, conformanceCases } from '@tokenfold/util/testing';
// Conformance checks for `Sink` implementations, and a text renderer for traces. No test framework
// is imported; the cases run in whichever runner the caller uses.

import { TokenfoldError } from '@tokenfold/util';
import type { Batch, Sink } from './types.ts';

export type { ConformanceCase } from '@tokenfold/util/testing';
export { TraceRenderer } from './trace-renderer.ts';

/** A small, typical batch: a parent and child span and one counter series. */
export function sampleBatch(): Batch {
  return {
    spans: [
      {
        traceId: '0af7651916cd43dd8448eb211c80319c',
        spanId: 'b7ad6b7169203331',
        name: 'parent',
        kind: 'internal',
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_000_250,
        attributes: { 'service.part': 'api', retries: 2, cached: true, tags: ['a', 'b'] },
        events: [{ name: 'checkpoint', timeMs: 1_700_000_000_100, attributes: {} }],
        links: [],
        status: { code: 'ok' },
        dropped: { attributes: 0, events: 0, links: 0 },
      },
      {
        traceId: '0af7651916cd43dd8448eb211c80319c',
        spanId: '00f067aa0ba902b7',
        parentSpanId: 'b7ad6b7169203331',
        name: 'child',
        kind: 'client',
        startMs: 1_700_000_000_010,
        endMs: 1_700_000_000_200,
        attributes: {},
        events: [],
        links: [],
        status: { code: 'error', message: 'failed' },
        dropped: { attributes: 0, events: 0, links: 0 },
      },
    ],
    metrics: [
      {
        name: 'requests',
        kind: 'counter',
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_010_000,
        attributes: { route: '/' },
        count: 3,
        sum: 3,
        min: 1,
        max: 1,
      },
    ],
    droppedSpans: 0,
    droppedMetrics: 0,
  };
}

/**
 * Checks every `Sink` should pass. `create` returns a sink ready to export. A failed check throws
 * `TokenfoldError` with code `conformance_failed`.
 */
export function sinkConformance(
  create: (signal?: AbortSignal) => Sink | Promise<Sink>,
): ConformanceCase[] {
  const fail = (message: string): never => {
    throw new TokenfoldError('conformance_failed', `Sink contract: ${message}`);
  };
  return conformanceCases([
    {
      name: 'exports an empty batch',
      async run(signal) {
        const sink = await create(signal);
        signal.throwIfAborted();
        await sink.export({ spans: [], metrics: [], droppedSpans: 0, droppedMetrics: 0 }, signal);
      },
    },
    {
      name: 'exports a typical batch without changing it',
      async run(signal) {
        const sink = await create(signal);
        signal.throwIfAborted();
        const batch = sampleBatch();
        const before = JSON.stringify(batch);
        await sink.export(batch, signal);
        if (JSON.stringify(batch) !== before) fail('export must not change the batch');
      },
    },
    {
      name: 'rejects with the abort reason when the signal is already aborted',
      async run(signal) {
        const sink = await create(signal);
        signal.throwIfAborted();
        const controller = new AbortController();
        controller.abort(new Error('stop'));
        let result: unknown;
        try {
          result = sink.export(sampleBatch(), controller.signal);
        } catch {
          fail('export must not throw synchronously');
        }
        if (!(result instanceof Promise)) fail('export must return a promise');
        try {
          await result;
        } catch (error) {
          if (error === controller.signal.reason) return;
          fail('export must reject with the abort reason');
        }
        fail('an aborted export must reject');
      },
    },
  ]);
}
