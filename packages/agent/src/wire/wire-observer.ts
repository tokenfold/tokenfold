import type { JsonObject } from '@tokenfold/util';
import type { AgentEvent, AgentObserver } from '../types.ts';
import { toRunEvent } from './events.ts';
import type { ReplayBuffer } from './replay-buffer.ts';

/** Feeds a run's events into a `ReplayBuffer`, closing it when the run ends. */
export class WireObserver implements AgentObserver {
  readonly #buffer: ReplayBuffer;

  constructor(buffer: ReplayBuffer) {
    this.#buffer = buffer;
  }

  onEvent(event: AgentEvent): void {
    if (this.#buffer.closed) return;
    const wire = toRunEvent(event);
    if (wire !== undefined) this.#buffer.push(wire);
    if (event.type === 'end') this.#buffer.close();
  }

  /** Tells the client a call is waiting for a person's approval. */
  approvalRequired(callId: string, name: string, input: JsonObject, prompt: string): void {
    if (!this.#buffer.closed)
      this.#buffer.push({ type: 'approval_required', callId, name, input, prompt });
  }

  /** Tells the client the run failed, in words safe to show. */
  error(code: string, message: string): void {
    if (!this.#buffer.closed) this.#buffer.push({ type: 'error', code, message });
  }
}
