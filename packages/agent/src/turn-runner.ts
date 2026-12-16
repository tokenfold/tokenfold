import {
  type AssistantMessage,
  ContextOverflowError,
  type Message,
  type Model,
  type ModelEvent,
  type ModelRequest,
  ProviderError,
  type ToolSpec,
  type Usage,
  userMessage,
} from '@tokenfold/ai';
import type { BudgetTracker } from './budget-tracker.ts';
import type { EventDispatcher } from './event-dispatcher.ts';
import { PendingCheckpointError } from './pending-checkpoint-error.ts';
import { raceSignal } from './support.ts';
import type { UsageMeter } from './task-budget.ts';
import type { Transcript } from './transcript.ts';
import type { ContextPreparer, LimitKind, OverflowRecovery } from './types.ts';

export interface TurnRunnerOptions {
  readonly model: Model;
  readonly transcript: Transcript;
  readonly events: EventDispatcher;
  readonly budget: BudgetTracker;
  readonly signal: AbortSignal;
  readonly context: ContextPreparer | undefined;
  readonly overflow: OverflowRecovery | undefined;
  readonly request: Omit<ModelRequest, 'messages' | 'signal' | 'tools' | 'system'>;
  /** The window for saving a partial reply after a stop. */
  readonly stopSaveMs: number;
}

/**
 * One model turn. Streams deltas to observers and returns the completed reply. When the provider
 * says the context is too large before anything streamed, it asks `OverflowRecovery` once for a
 * smaller context and tries again. Text that streamed before a stop or a failure is saved as an
 * interrupted reply, so the next turn knows what was said.
 */
export class TurnRunner {
  readonly #o: TurnRunnerOptions;

  constructor(options: TurnRunnerOptions) {
    this.#o = options;
  }

  async run(
    turn: number,
    system: string | undefined,
    tools: readonly ToolSpec[],
    note?: string,
  ): Promise<{ message: AssistantMessage; usage?: Usage } | { limit: LimitKind }> {
    const { signal, transcript, events, budget } = this.#o;
    const meter: UsageMeter = {
      begin: (s) => budget.begin(s),
      record: async (usage, s) => {
        await budget.record(usage, s);
        await events.emit({ type: 'usage', turn, usage });
      },
    };
    let visible: readonly Message[] = await this.#prepare(meter);
    let recovered = false;
    while (true) {
      const limit = budget.runLimit();
      if (limit !== undefined) return { limit };
      if (!(await budget.begin(signal))) return { limit: budget.runLimit() ?? 'task' };
      let streamed = false;
      let partial = '';
      let reported: Usage | undefined;
      try {
        for await (const event of this.#events({
          ...this.#o.request,
          ...(system === undefined ? {} : { system }),
          messages: note ? [...visible, userMessage(note)] : visible,
          ...(tools.length > 0 ? { tools } : {}),
          signal,
        })) {
          signal.throwIfAborted();
          switch (event.type) {
            case 'text':
              streamed = true;
              partial += event.text;
              await events.emit({ type: 'text', turn, text: event.text });
              break;
            case 'reasoning':
              streamed = true;
              await events.emit({ type: 'reasoning', turn, text: event.text });
              break;
            case 'tool_call_delta':
              streamed = true;
              await events.emit({
                type: 'tool_call_delta',
                turn,
                index: event.index,
                name: event.name,
                ...(event.id === undefined ? {} : { callId: event.id }),
                text: event.text,
              });
              break;
            case 'usage':
              reported = event.usage;
              break;
            case 'done':
              reported = event.usage ?? reported;
              return {
                message: event.message,
                ...(reported === undefined ? {} : { usage: reported }),
              };
          }
        }
        signal.throwIfAborted();
        throw new ProviderError(
          this.#o.model.provider,
          'incomplete',
          `${this.#o.model.provider}: the stream ended without a reply.`,
          {
            retryable: true,
          },
        );
      } catch (error) {
        // The provider counted this turn's input even though it never completed.
        if (reported !== undefined) {
          if (signal.aborted) budget.add(reported);
          else await meter.record(reported, signal);
        }
        if (partial.trim() !== '') {
          const interrupted: AssistantMessage = {
            role: 'assistant',
            content: [{ type: 'text', text: partial }],
            model: this.#o.model.id,
            interrupted: true,
          };
          try {
            await transcript.save(
              interrupted,
              signal.aborted ? AbortSignal.timeout(this.#o.stopSaveMs) : signal,
            );
          } catch (saveError) {
            if (saveError instanceof PendingCheckpointError) throw saveError;
            // Keeping the partial reply is best effort; the original failure is what matters.
          }
        }
        signal.throwIfAborted();
        if (
          !(error instanceof ContextOverflowError) ||
          streamed ||
          recovered ||
          this.#o.overflow === undefined
        ) {
          throw error;
        }
        const recoveryLimit = budget.runLimit();
        if (recoveryLimit !== undefined) return { limit: recoveryLimit };
        recovered = true;
        const smaller = await raceSignal(
          this.#o.overflow.recover(structuredClone(transcript.messages), signal, meter),
          signal,
        );
        signal.throwIfAborted();
        if (smaller !== undefined) checkMessages(smaller, 'OverflowRecovery.recover');
        await events.emit({ type: 'context_overflow', turn, recovered: smaller !== undefined });
        const afterRecovery = budget.runLimit();
        if (afterRecovery !== undefined) return { limit: afterRecovery };
        if (smaller === undefined) throw error;
        visible = smaller;
      }
    }
  }

  async *#events(request: ModelRequest): AsyncGenerator<ModelEvent> {
    const { signal } = request;
    signal.throwIfAborted();
    const iterator = this.#o.model.stream(request)[Symbol.asyncIterator]();
    let finished = false;
    try {
      while (true) {
        signal.throwIfAborted();
        const next = await raceSignal(iterator.next(), signal);
        signal.throwIfAborted();
        if (next.done) {
          finished = true;
          return;
        }
        yield next.value;
      }
    } finally {
      if (!finished && iterator.return) {
        try {
          const closing = iterator.return();
          if (signal.aborted) void closing.catch(() => undefined);
          else await raceSignal(closing, signal);
        } catch {
          signal.throwIfAborted();
        }
      }
    }
  }

  async #prepare(meter: UsageMeter): Promise<readonly Message[]> {
    const { context, transcript, signal } = this.#o;
    // A snapshot: the transcript keeps growing while a provider may still read its request.
    if (context === undefined) return [...transcript.messages];
    const prepared = await raceSignal(
      context.prepare(structuredClone(transcript.messages), signal, meter),
      signal,
    );
    signal.throwIfAborted();
    checkMessages(prepared, 'ContextPreparer.prepare');
    return prepared;
  }
}

const ROLES: ReadonlySet<unknown> = new Set(['user', 'assistant', 'tool']);

/** A port's returned context must be a list of messages; anything else is a bug in the port. */
function checkMessages(value: unknown, port: string): asserts value is readonly Message[] {
  const valid =
    Array.isArray(value) &&
    value.every(
      (message: unknown) =>
        typeof message === 'object' &&
        message !== null &&
        ROLES.has((message as { role?: unknown }).role) &&
        Array.isArray((message as { content?: unknown }).content),
    );
  if (!valid) throw new TypeError(`${port} must return an array of messages.`);
}
