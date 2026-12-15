import { requireInteger } from '@tokenfold/util';
import type { Model, ModelEvent, ModelInfo, ModelRequest } from '../types.ts';
import { attemptEvents, requireSignal } from './attempt-events.ts';

/**
 * Tries each model in order, moving to the next only when one fails before its first event. A
 * failure after streaming has started passes through. The caller's abort is never a reason to fall
 * back. When every model fails, the last error is thrown.
 */
export class FallbackModel implements Model {
  readonly id: string;
  readonly provider: string;
  readonly info: ModelInfo;
  readonly models: readonly Model[];

  constructor(models: readonly Model[], options: { readonly maxModels?: number } = {}) {
    const max = requireInteger(options.maxModels ?? 64, 'maxModels', { min: 1 });
    if (!Array.isArray(models)) throw new TypeError('models must be an array.');
    const count = models.length;
    if (count === 0) throw new TypeError('FallbackModel needs at least one model.');
    if (count > max) throw new RangeError('Too many fallback models.');
    const snapshot: Model[] = [];
    for (let index = 0; index < count; index++) {
      const model: Model | undefined = models[index];
      if (typeof model?.stream !== 'function')
        throw new TypeError('Every model needs a stream method.');
      snapshot.push(model);
    }
    this.models = Object.freeze(snapshot);
    const first = this.models[0]!;
    this.id = first.id;
    this.provider = first.provider;
    this.info = first.info;
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    requireSignal(request);
    let lastError: unknown;
    for (const model of this.models) {
      let committed = false;
      try {
        for await (const event of attemptEvents(model, request)) {
          request.signal.throwIfAborted();
          committed = true;
          yield event;
        }
        return;
      } catch (error) {
        request.signal.throwIfAborted();
        if (committed) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }
}
