// Test helpers: a scripted model and a conformance suite every `Model` implementation should pass.
// No test framework is imported; the suite returns cases for whichever runner the caller uses.

import { BoundedQueue, requireInteger, TokenfoldError } from '@tokenfold/util';
import { type ConformanceCase, conformanceCases } from '@tokenfold/util/testing';

export type { ConformanceCase } from '@tokenfold/util/testing';

import { parseMessage, userMessage } from './messages.ts';
import type {
  AssistantMessage,
  Model,
  ModelEvent,
  ModelInfo,
  ModelRequest,
  Part,
  Usage,
} from './types.ts';

/** One scripted reply: events to stream, or an error to throw before (or after) them. */
export interface ScriptedReply {
  readonly events?: readonly ModelEvent[];
  /** Thrown after `events` have streamed (before any, when `events` is empty). */
  readonly error?: unknown;
}

/** A reply that streams `text` and completes, for the common case. */
export function textReply(text: string, usage?: Usage): ScriptedReply {
  const message: AssistantMessage = {
    role: 'assistant',
    content: [{ type: 'text', text }],
    stopReason: 'stop',
  };
  return {
    events: [
      { type: 'text', index: 0, text },
      { type: 'done', message, ...(usage === undefined ? {} : { usage }) },
    ],
  };
}

/** A reply that calls one tool and completes. */
export function toolCallReply(
  name: string,
  args: Record<string, unknown>,
  id = 'call_1',
): ScriptedReply {
  const part = { type: 'tool_call', id, name, arguments: args } as Part;
  const message: AssistantMessage = {
    role: 'assistant',
    content: [part],
    stopReason: 'tool_calls',
  };
  return {
    events: [
      { type: 'tool_call_delta', index: 0, id, name, text: JSON.stringify(args) },
      { type: 'done', message },
    ],
  };
}

function copyRequest({ signal, ...data }: ModelRequest): ModelRequest {
  return { ...structuredClone(data), signal };
}

/**
 * A model that replays scripted replies in order and retains its most recent requests. Replies
 * may be a list or a function of the request. It honors the request's abort signal.
 */
export class ScriptedModel implements Model {
  readonly id: string;
  readonly provider = 'scripted';
  readonly info: ModelInfo;
  readonly #requests: BoundedQueue<ModelRequest>;
  #calls = 0;
  readonly #replies:
    | readonly ScriptedReply[]
    | ((request: ModelRequest, call: number) => ScriptedReply);

  constructor(
    replies: readonly ScriptedReply[] | ((request: ModelRequest, call: number) => ScriptedReply),
    options: { id?: string; info?: ModelInfo; maxRequests?: number } = {},
  ) {
    this.#requests = new BoundedQueue({ maxItems: options.maxRequests ?? 10_000 });
    this.#replies = replies;
    this.id = options.id ?? 'scripted-model';
    this.info = options.info ?? {};
  }

  /** Detached request data with the original cancellation signal. */
  get requests(): ModelRequest[] {
    return this.#requests.toArray().map(copyRequest);
  }

  close(): void {
    this.#requests.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    if (!(request?.signal instanceof AbortSignal))
      throw new TypeError('request.signal is required.');
    request.signal.throwIfAborted();
    const snapshot = copyRequest(request);
    request.signal.throwIfAborted();
    this.#requests.push(snapshot);
    const call = this.#calls++;
    const reply =
      typeof this.#replies === 'function' ? this.#replies(request, call) : this.#replies[call];
    if (reply === undefined)
      throw new TokenfoldError(
        'script_exhausted',
        `ScriptedModel has no reply for call ${call + 1}.`,
      );
    for (const event of reply.events ?? []) {
      await Promise.resolve();
      request.signal.throwIfAborted();
      yield event.type === 'done' && event.message.model === undefined
        ? { ...event, message: { ...event.message, model: this.id } }
        : event;
    }
    if (reply.error !== undefined) throw reply.error;
  }
}

/**
 * Checks that hold for every `Model`: `create` returns a model set up to answer a plain user
 * message successfully (a real provider pointed at a fake `fetch`, for example).
 */
export function modelConformance(
  create: () => Model,
  options: { readonly maxEvents?: number; readonly timeoutMs?: number } = {},
): ConformanceCase[] {
  const maxEvents = requireInteger(options.maxEvents ?? 10_000, 'maxEvents', { min: 1 });
  const timeoutMs = requireInteger(options.timeoutMs ?? 5000, 'timeoutMs', {
    min: 1,
    max: 2_147_483_647,
  });
  const request = (signal: AbortSignal): ModelRequest => ({
    messages: [userMessage('Say hello.')],
    signal,
  });
  const fail = (message: string): never => {
    throw new TokenfoldError('conformance_failed', `Model contract: ${message}`);
  };
  const probes: { name: string; run(signal: AbortSignal): Promise<void> }[] = [
    {
      name: 'ends with exactly one done event, last',
      async run(signal) {
        let seen = 0;
        let done = 0;
        let last: ModelEvent['type'] | undefined;
        for await (const event of create().stream(request(signal))) {
          if (++seen > maxEvents) fail('too many events');
          last = event.type;
          if (last === 'done') done++;
        }
        if (done !== 1) fail(`expected one done event, got ${done}`);
        if (last !== 'done') fail('done must be the last event');
      },
    },
    {
      name: 'the done message is an assistant message that round-trips through parseMessage',
      async run(signal) {
        let seen = 0;
        for await (const event of create().stream(request(signal))) {
          if (++seen > maxEvents) fail('too many events');
          if (event.type !== 'done') continue;
          if (event.message.role !== 'assistant') fail('done.message must be an assistant message');
          parseMessage(JSON.parse(JSON.stringify(event.message)));
        }
      },
    },
    {
      name: 'rejects with the signal reason when aborted before starting',
      async run() {
        const controller = new AbortController();
        const reason = new Error('aborted-before-start');
        controller.abort(reason);
        try {
          for await (const _ of create().stream(request(controller.signal))) {
            fail('no event may arrive after abort');
          }
        } catch (error) {
          if (error !== reason) fail('must reject with the signal reason');
          return;
        }
        fail('must reject when the signal is already aborted');
      },
    },
    {
      name: 'honors cancellation between streamed events',
      async run(signal) {
        const controller = new AbortController();
        const iterator = create()
          .stream(request(AbortSignal.any([signal, controller.signal])))
          [Symbol.asyncIterator]();
        try {
          const first = await iterator.next();
          if (first.done || first.value.type === 'done') return;
          controller.abort(new Error('stopped after the first event'));
          try {
            await iterator.next();
          } catch (error) {
            if (error === controller.signal.reason) return;
            fail('must preserve the cancellation reason between events');
          }
          fail('a cancelled reply must not deliver another event');
        } finally {
          await iterator.return?.();
        }
      },
    },
    {
      name: 'rejects a request without an abort signal',
      async run() {
        const bare = { messages: [userMessage('Say hello.')] } as unknown as ModelRequest;
        try {
          for await (const _ of create().stream(bare)) {
            fail('no event may arrive without a signal');
          }
        } catch (error) {
          if (!(error instanceof TypeError)) fail('a missing signal must be a TypeError');
          return;
        }
        fail('must reject a request without a signal');
      },
    },
    {
      name: 'identifies itself',
      async run() {
        const model = create();
        if (typeof model.id !== 'string' || model.id === '') fail('id must be a non-empty string');
        if (typeof model.provider !== 'string' || model.provider === '')
          fail('provider must be set');
        if (typeof model.info !== 'object' || model.info === null) fail('info must be an object');
      },
    },
  ];
  return conformanceCases(probes, { timeoutMs });
}
