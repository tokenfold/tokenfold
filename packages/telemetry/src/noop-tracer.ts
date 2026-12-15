import { Tracer } from './tracer.ts';

/** A tracer that records nothing. Spans still carry contexts, so propagation keeps working. */
export class NoopTracer extends Tracer {
  constructor() {
    super({ enabled: false });
  }
}
