import { type ConformanceCase, conformanceCases } from '@tokenfold/util/testing';
// Conformance checks for `SessionStore` and `ToolPolicy` implementations, and test fakes. No test
// framework is imported.

import type { ToolCall } from '@tokenfold/agent';
import type { Message } from '@tokenfold/ai';
import {
  canonicalJson,
  isJsonObject,
  type Json,
  requireInteger,
  TokenfoldError,
} from '@tokenfold/util';
import type { PolicyDecision, ToolPolicy } from './policy.ts';
import type { SessionStore } from './session-store.ts';

export type { ConformanceCase } from '@tokenfold/util/testing';
export { type ApprovalRequest, ScriptedApprover } from './scripted-approver.ts';

/** Checks every `SessionStore` should pass. `create` returns an empty store. */
export function sessionStoreConformance(
  create: (signal?: AbortSignal) => SessionStore | Promise<SessionStore>,
): ConformanceCase[] {
  const fail = (message: string): never => {
    throw new TokenfoldError('conformance_failed', `SessionStore contract: ${message}`);
  };
  const serialized = (value: unknown): string => canonicalJson(value as Json);
  const user: Message = { role: 'user', content: [{ type: 'text', text: 'hi' }] };
  const reply: Message = { role: 'assistant', content: [{ type: 'text', text: 'hello' }] };
  return conformanceCases([
    {
      name: 'starts empty and keeps messages in order, unchanged',
      async run(signal) {
        const store = await create(signal);
        if ((await store.read(signal)).length !== 0) fail('a new store must be empty');
        await store.append(structuredClone(user), signal);
        await store.append(structuredClone(reply), signal);
        if (serialized(await store.read(signal)) !== serialized([user, reply]))
          fail('messages must round-trip in order');
      },
    },
    {
      name: 'is not changed through returned or appended objects',
      async run(signal) {
        const store = await create(signal);
        const message = structuredClone(user) as unknown as { content: { text: string }[] };
        await store.append(message as unknown as Message, signal);
        message.content[0]!.text = 'changed';
        const read = (await store.read(signal)) as unknown as { content: { text: string }[] }[];
        if (read[0]!.content[0]!.text !== 'hi') fail('an appended message must be copied');
        Reflect.set(read[0]!.content[0]!, 'text', 'changed again');
        if (JSON.stringify(await store.read(signal)).includes('changed'))
          fail('read must return a copy');
      },
    },
    {
      name: 'stores and returns the compaction',
      async run(signal) {
        const store = await create(signal);
        if ((await store.readCompaction(signal)) !== undefined)
          fail('a new store has no compaction');
        await store.append(structuredClone(user), signal);
        await store.append(structuredClone(reply), signal);
        const compaction = { summary: 'They said hi.', firstKept: 1, tokensBefore: 10, madeAt: 2 };
        await store.writeCompaction(compaction, signal);
        const saved = await store.readCompaction(signal);
        if (saved === undefined || serialized(saved) !== serialized(compaction))
          return fail('the compaction must round-trip');
        compaction.summary = 'changed';
        Reflect.set(saved, 'summary', 'changed again');
        if ((await store.readCompaction(signal))?.summary !== 'They said hi.')
          fail('a compaction must be isolated from its caller');
      },
    },
    {
      name: 'rejects cancelled operations and preserves the transcript and compaction',
      async run(signal) {
        const store = await create(signal);
        const cancelled = AbortSignal.abort(new Error('stop'));
        const compaction = { summary: 'They said hi.', firstKept: 1, tokensBefore: 10, madeAt: 2 };
        await store.append(structuredClone(user), signal);
        await store.append(structuredClone(reply), signal);
        await store.writeCompaction(compaction, signal);
        const rejected = async (action: () => Promise<unknown>, method: string) => {
          try {
            await action();
          } catch {
            return;
          }
          fail(`${method} must reject when the signal is aborted`);
        };
        await rejected(() => store.read(cancelled), 'read');
        await rejected(() => store.readCompaction(cancelled), 'readCompaction');
        await rejected(() => store.append(structuredClone(user), cancelled), 'append');
        await rejected(
          () => store.writeCompaction({ ...compaction, summary: 'replacement' }, cancelled),
          'writeCompaction',
        );
        if (serialized(await store.read(signal)) !== serialized([user, reply]))
          fail('a cancelled append must preserve the transcript');
        if (serialized(await store.readCompaction(signal)) !== serialized(compaction))
          fail('a cancelled write must preserve the compaction');
      },
    },
  ]);
}

/**
 * Checks every `ToolPolicy` should pass. `create` returns a policy; `calls` are the calls to decide,
 * defaulting to a few ordinary ones. Each decision must be exactly one of allow, deny, ask or
 * rewrite with well-typed fields, must never carry `input` (edits use `rewrite`), and must not
 * change the call it was given. An aborted signal must reject.
 */
export function toolPolicyConformance(
  create: (signal?: AbortSignal) => ToolPolicy | Promise<ToolPolicy>,
  calls: readonly ToolCall[] = [
    { callId: 'c1', name: 'read', input: { path: 'notes.txt' } },
    { callId: 'c2', name: 'write', input: { path: 'notes.txt', text: 'hi' } },
    { callId: 'c3', name: 'delete', input: {} },
  ],
  options: { readonly maxCalls?: number } = {},
): ConformanceCase[] {
  const maxCalls = requireInteger(options.maxCalls ?? 1024, 'maxCalls');
  if (!Array.isArray(calls)) throw new TypeError('calls must be an array.');
  const count = calls.length;
  if (count > maxCalls) throw new RangeError('Too many policy conformance samples.');
  const samples = Array.from(
    { length: count },
    (_, index): ToolCall => structuredClone(calls[index]!),
  );
  const fail = (message: string): never => {
    throw new TokenfoldError('conformance_failed', `ToolPolicy contract: ${message}`);
  };
  return conformanceCases([
    {
      name: 'returns a well-formed decision without input outside rewrite',
      async run(signal) {
        const policy = await create(signal);
        for (const authenticated of [false, true]) {
          for (const call of samples) {
            signal.throwIfAborted();
            const principal = authenticated ? { subject: 'user', tenant: 'tenant' } : undefined;
            checkDecision(await policy.decide(structuredClone(call), principal, signal), fail);
          }
        }
      },
    },
    {
      name: 'does not change the call it decides',
      async run(signal) {
        const policy = await create(signal);
        for (const call of samples) {
          signal.throwIfAborted();
          const given = structuredClone(call);
          await policy.decide(given, undefined, signal);
          if (canonicalJson(given as unknown as Json) !== canonicalJson(call as unknown as Json))
            fail('decide must not change the call');
        }
      },
    },
    {
      name: 'rejects an aborted signal',
      async run(signal) {
        const policy = await create(signal);
        const reason = new Error('cancelled');
        const aborted = AbortSignal.abort(reason);
        for (const call of samples) {
          signal.throwIfAborted();
          let rejected = false;
          try {
            await policy.decide(structuredClone(call), undefined, aborted);
          } catch {
            rejected = true;
          }
          if (!rejected) fail('decide must reject when the signal is aborted');
        }
      },
    },
  ]);
}

function checkDecision(value: PolicyDecision, fail: (message: string) => never): void {
  const decision: unknown = value;
  if (!isJsonObject(decision)) fail('a decision must be a plain object');
  if ('input' in decision) fail('a decision must use rewrite, not input, to edit a call');
  const optionalString = (key: string): void => {
    if (decision[key] !== undefined && typeof decision[key] !== 'string')
      fail(`${key} must be a string`);
  };
  const only = (...keys: string[]): void => {
    for (const key of Object.keys(decision))
      if (!keys.includes(key)) fail('unexpected field in a decision');
  };
  if ('ask' in decision) {
    only('ask');
    const ask = decision.ask;
    if (!isJsonObject(ask) || typeof ask.prompt !== 'string') fail('ask needs a prompt');
    if (ask.decisionId !== undefined && typeof ask.decisionId !== 'string')
      fail('ask.decisionId must be a string');
    if (ask.payload !== undefined && !isJsonObject(ask.payload))
      fail('ask.payload must be an object');
    return;
  }
  if ('rewrite' in decision) {
    only('rewrite', 'decisionId');
    if (!isJsonObject(decision.rewrite)) fail('rewrite must be an object');
    optionalString('decisionId');
    return;
  }
  if (decision.allow === true) {
    only('allow', 'decisionId');
    optionalString('decisionId');
    return;
  }
  if (decision.allow === false) {
    only('allow', 'reason', 'reasonCode', 'decisionId', 'stop');
    if (typeof decision.reason !== 'string') fail('a denial needs a reason');
    optionalString('reasonCode');
    optionalString('decisionId');
    if (decision.stop !== undefined && typeof decision.stop !== 'boolean')
      fail('stop must be a boolean');
    return;
  }
  fail('a decision must allow, deny, ask or rewrite');
}

export function toolResultStoreConformance(
  create: () => import('./tool-result-store.ts').ToolResultStore,
): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'isolates saved results across scopes and copies returned content',
      async run(signal) {
        const store = create();
        const key = await store.put('a', { content: [{ type: 'text', text: 'saved' }] }, signal);
        const first = await store.get('a', key, signal);
        if (!first || (await store.get('b', key, signal)))
          throw new TokenfoldError('conformance_failed', 'Result scope failed.');
        Reflect.set(first, 'content', []);
        if ((await store.get('a', key, signal))?.content.length !== 1)
          throw new TokenfoldError('conformance_failed', 'Result isolation failed.');
      },
    },
  ]);
}
