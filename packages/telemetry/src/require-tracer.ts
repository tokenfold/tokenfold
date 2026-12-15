import type { Tracer } from './tracer.ts';

export function requireTracer(tracer: Tracer): void {
  if (
    typeof tracer?.startSpan !== 'function' ||
    typeof tracer.meter?.histogram !== 'function' ||
    typeof tracer.meter.counter !== 'function' ||
    typeof tracer.clock?.now !== 'function'
  )
    throw new TypeError('tracer must be a Tracer.');
}
