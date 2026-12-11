// A refund assistant run as a durable step with `DurableAgent`. The conversation lives in a
// transcript that outlives the process, and each prompt is recorded by a `DurableStep`, so a crash
// partway through a run is picked up where it stopped instead of starting over.
//
// Two tools show the two kinds of call a crash can interrupt:
// - `look_up_order` only reads, so it is replay-safe: after a crash it simply runs again.
// - `issue_refund` moves money, so it is not. After a crash, its outcome is recorded as unknown
//   and the model has to check before trying again. It also sends the call's `operationId` to the
//   payments service as an idempotency key, so even a repeated request refunds once.
//
// `MemoryStep` and the in-memory classes here stand in for a durable-execution engine and a
// database. In production the same code runs on any engine that implements `DurableStep`.

import { Agent, FunctionTool, type Tool } from '@tokenfold/agent';
import { type Message, type Model, type ToolMessage, userMessage } from '@tokenfold/ai';
import {
  DurableAgent,
  type DurableRunSummary,
  type DurableTranscript,
  MemoryStep,
} from '@tokenfold/runtime';
import { s } from '@tokenfold/schema';
import { type Json, MemoryPromptLock } from '@tokenfold/util';

export interface Order {
  readonly id: string;
  readonly total: number;
  readonly refunds: readonly { readonly amount: number; readonly key: string }[];
}

/** A payments service. Refunds are idempotent by key, as real payment APIs are. */
export class Payments {
  readonly #orders = new Map<string, Order>();
  /** Requests that actually moved money. */
  executed = 0;

  constructor(orders: readonly Omit<Order, 'refunds'>[]) {
    for (const order of orders) this.#orders.set(order.id, { ...order, refunds: [] });
  }

  order(id: string): Order | undefined {
    const order = this.#orders.get(id);
    return order === undefined ? undefined : structuredClone(order);
  }

  refund(id: string, amount: number, key: string): Order {
    const order = this.#orders.get(id);
    if (order === undefined) throw new Error(`No order ${id}.`);
    if (order.refunds.some((r) => r.key === key)) return structuredClone(order);
    this.executed++;
    const next = { ...order, refunds: [...order.refunds, { amount, key }] };
    this.#orders.set(id, next);
    return structuredClone(next);
  }
}

/** Thrown by `Storage` to stand in for the process dying. */
export class Crash extends Error {
  override readonly name = 'Crash';
}

/**
 * Durable storage for the conversation and the step records: it outlives any one "process". It can
 * be told to crash once, just before it saves a matching message.
 */
export class Storage implements DurableTranscript {
  readonly messages: Message[] = [];
  steps: Record<string, Json> = {};
  readonly promptLock: MemoryPromptLock = new MemoryPromptLock();
  readonly #operationIds = new Set<string>();
  #crashBefore: ((message: Message) => boolean) | undefined;

  crashOnceBefore(match: (message: Message) => boolean): void {
    this.#crashBefore = match;
  }

  async read(signal?: AbortSignal): Promise<readonly Message[]> {
    signal?.throwIfAborted();
    return structuredClone(this.messages);
  }

  async append(message: Message, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#append(message);
  }

  async appendOnce(operationId: string, message: Message, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#operationIds.has(operationId)) return;
    const open = message.role === 'user' ? Agent.unresolvedCalls(this.messages) : [];
    const results = open.map(
      (call): ToolMessage => ({
        role: 'tool',
        callId: call.id,
        isError: true,
        content: [
          { type: 'text', text: 'The previous call was interrupted. Its outcome is unknown.' },
        ],
      }),
    );
    this.#append(message, results);
    this.#operationIds.add(operationId);
  }

  #append(message: Message, results: readonly ToolMessage[] = []): void {
    const batch = [...results, structuredClone(message)];
    if (batch.some((entry) => this.#crashBefore?.(entry))) {
      this.#crashBefore = undefined;
      throw new Crash('The process died before this message was saved.');
    }
    for (const entry of batch) this.messages.push(entry);
  }
}

export function refundTools(payments: Payments): Tool[] {
  const lookUp = new FunctionTool({
    name: 'look_up_order',
    description: 'Look up an order: its total and the refunds already issued.',
    input: s.object({ order: s.string() }),
    traits: { readOnly: true, replaySafe: true },
    run: async ({ order }) => {
      const found = payments.order(order);
      return found === undefined ? `No order ${order}.` : JSON.stringify(found);
    },
  });
  const refund = new FunctionTool({
    name: 'issue_refund',
    description: 'Refund an amount, in dollars, on an order.',
    input: s.object({ order: s.string(), amount: s.number() }),
    run: async ({ order, amount }, ctx) => {
      const after = payments.refund(order, amount, ctx.operationId);
      return `Refunded $${amount} on ${order}. Refunds now: ${after.refunds.length}.`;
    },
  });
  return [lookUp, refund];
}

/**
 * One "process": an agent and a `DurableAgent` over the shared storage. Starting a new one after a
 * crash is what a restart looks like: the step records and the conversation come back from
 * storage, and running the same prompt again continues it.
 */
export class RefundProcess {
  readonly #durable: DurableAgent;
  readonly #step: MemoryStep;
  readonly #storage: Storage;

  constructor(options: { model: Model; payments: Payments; storage: Storage }) {
    const agent = new Agent({
      model: options.model,
      tools: refundTools(options.payments),
      limits: { maxTurns: 6 },
    });
    this.#storage = options.storage;
    this.#step = new MemoryStep({ completed: options.storage.steps });
    this.#durable = new DurableAgent({ agent, step: this.#step, transcript: options.storage });
  }

  /**
   * Runs a prompt as a durable step. `name` identifies the request, such as a request id, so
   * running it again after it completed returns the recorded summary.
   */
  async prompt(name: string, text: string, signal: AbortSignal): Promise<DurableRunSummary> {
    try {
      return await this.#durable.run({
        name,
        message: userMessage(text),
        system: 'You handle refunds. Check an order before refunding it, and never refund twice.',
        signal,
        operationScope: name,
      });
    } finally {
      // An engine records each step as it completes; the example saves them after every attempt.
      this.#storage.steps = this.#step.snapshot();
    }
  }
}
