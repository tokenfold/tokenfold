import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { userMessage } from '@tokenfold/ai';
import { ScriptedModel, textReply } from '@tokenfold/ai/testing';
import { TokenfoldError } from '@tokenfold/util';
import { Agent, MemoryCheckpointer } from '../src/index.ts';
import { type Frame, parseFrame, ReplayBuffer, SseCodec, WireObserver } from '../src/wire/index.ts';

describe('ReplayBuffer', () => {
  it('returns frames after a position and a gap when older ones were dropped', () => {
    const buffer = new ReplayBuffer({ maxEvents: 3, maxBytes: 10_000 });
    for (let i = 1; i <= 5; i++) buffer.push({ type: 'text', turn: 1, text: `t${i}` });
    assert.deepEqual(
      buffer.since('3').map((f) => f.pos),
      ['4', '5'],
    );
    const fromStart = buffer.since();
    assert.deepEqual(fromStart[0], { v: 1, pos: '2', event: { type: 'gap' } });
    assert.deepEqual(
      fromStart.slice(1).map((f) => f.pos),
      ['3', '4', '5'],
    );
    assert.deepEqual(buffer.since('5'), []);
    assert.throws(() => buffer.since('abc'), /position/);
  });

  it('bounds by bytes and refuses pushes after close', () => {
    const buffer = new ReplayBuffer({ maxEvents: 100, maxBytes: 200 });
    for (let i = 0; i < 10; i++) buffer.push({ type: 'text', turn: 1, text: 'x'.repeat(50) });
    assert.ok(buffer.since().filter((f) => f.event.type === 'text').length < 10);
    buffer.close();
    assert.throws(() => buffer.push({ type: 'gap' }), /closed/);
  });

  it('evicts frames by UTF-8 bytes, including a single oversized frame', () => {
    const event = { type: 'text', turn: 1, text: '界'.repeat(30) } as const;
    const buffer = new ReplayBuffer({ maxEvents: 10, maxBytes: 128 });
    buffer.push(event);
    assert.deepEqual(buffer.since(), [{ v: 1, pos: '1', event: { type: 'gap' } }]);
    buffer.push({ type: 'turn_end', turn: 1 });
    assert.deepEqual(
      buffer.since('1').map((frame) => frame.pos),
      ['2'],
    );
  });

  it('isolates retained frames from publishers and readers', () => {
    const buffer = new ReplayBuffer({ maxEvents: 10, maxBytes: 1000 });
    const input = { text: 'original' };
    buffer.push({ type: 'tool_start', callId: 'c', name: 'tool', input });
    input.text = 'publisher edit';
    const frame = buffer.since()[0]!;
    assert.equal(frame.event.type, 'tool_start');
    assert.equal(frame.event.input.text, 'original');
    Object.assign(frame.event.input, { text: 'reader edit' });
    assert.deepEqual(buffer.since()[0]?.event, {
      type: 'tool_start',
      callId: 'c',
      name: 'tool',
      input: { text: 'original' },
    });
  });

  it('drains frames published while a subscriber was reading at close', async () => {
    const buffer = new ReplayBuffer({ maxEvents: 10, maxBytes: 1000 });
    buffer.push({ type: 'turn_start', turn: 1 });
    const stream = buffer.subscribe();
    assert.equal((await stream.next()).value?.pos, '1');
    buffer.push({ type: 'end', reason: 'complete' });
    buffer.close();
    assert.equal((await stream.next()).value?.pos, '2');
    assert.equal((await stream.next()).done, true);
  });

  it('honors abort between frames already in the backlog', async () => {
    const buffer = new ReplayBuffer({ maxEvents: 10, maxBytes: 1000 });
    buffer.push({ type: 'turn_start', turn: 1 });
    buffer.push({ type: 'turn_end', turn: 1 });
    const controller = new AbortController();
    const stream = buffer.subscribe(undefined, controller.signal);
    await stream.next();
    controller.abort(new Error('client left'));
    await assert.rejects(stream.next(), /client left/);
  });

  it('streams backlog then live frames to subscribers until closed', async () => {
    const buffer = new ReplayBuffer({ maxEvents: 10, maxBytes: 10_000 });
    buffer.push({ type: 'turn_start', turn: 1 });
    const seen: string[] = [];
    const reading = (async () => {
      for await (const frame of buffer.subscribe()) seen.push(frame.event.type);
    })();
    await new Promise((r) => setTimeout(r, 1));
    buffer.push({ type: 'text', turn: 1, text: 'hi' });
    buffer.push({ type: 'end', reason: 'complete' });
    buffer.close();
    await reading;
    assert.deepEqual(seen, ['turn_start', 'text', 'end']);
  });

  it('finishes a pending read when an idle subscription is returned', {
    timeout: 1000,
  }, async () => {
    const buffer = new ReplayBuffer({ maxEvents: 10, maxBytes: 1000 });
    const stream = buffer.subscribe();
    const pending = stream.next();
    const closed = stream.return(undefined);
    assert.equal((await pending).done, true);
    assert.equal((await closed).done, true);
    assert.equal(buffer.closed, false);
  });

  it('stops a subscriber when its signal aborts', async () => {
    const buffer = new ReplayBuffer({ maxEvents: 10, maxBytes: 10_000 });
    const controller = new AbortController();
    const reading = (async () => {
      for await (const _ of buffer.subscribe(undefined, controller.signal)) {
        // nothing arrives
      }
    })();
    controller.abort(new Error('client left'));
    await assert.rejects(reading, /client left/);
  });
});

describe('parseFrame', () => {
  const frame = (event: unknown): Frame => parseFrame({ v: 1, pos: '1', event });
  const badFrame = (error: unknown): boolean =>
    error instanceof TokenfoldError && error.code === 'invalid_frame';

  it('requires every field specific to the event and checks its type', () => {
    const events = [
      { type: 'turn_start', turn: 1 },
      { type: 'turn_end', turn: 1 },
      { type: 'text', turn: 1, text: '' },
      { type: 'reasoning', turn: 1, text: '' },
      { type: 'tool_call_delta', turn: 1, index: 0, name: '', text: '' },
      { type: 'usage', turn: 1, usage: { inputTokens: 0, outputTokens: 1 } },
      { type: 'tool_start', callId: 'c', name: 'tool', input: { args: [null, true, { n: 0 }] } },
      { type: 'tool_progress', callId: 'c', name: 'tool', text: '' },
      { type: 'tool_end', callId: 'c', name: 'tool', blocked: false, isError: true },
      { type: 'steer', count: 0 },
      { type: 'context_overflow', turn: 1, recovered: false },
      { type: 'limit', limit: 'deadline' },
      { type: 'end', reason: 'complete' },
      { type: 'approval_required', callId: 'c', name: 'tool', prompt: 'Approve?', input: {} },
      { type: 'error', code: 'error', message: '' },
      { type: 'gap' },
    ] satisfies Frame['event'][];
    for (const event of events) {
      assert.deepEqual(frame(event).event, event);
      for (const field of Object.keys(event).filter((key) => key !== 'type')) {
        const missing = Object.fromEntries(Object.entries(event).filter(([key]) => key !== field));
        assert.throws(() => frame(missing), badFrame, `${event.type} without ${field}`);
        assert.throws(() => frame({ ...event, [field]: null }), badFrame);
      }
    }
  });

  it('validates optional fields when supplied and rejects out-of-domain values', () => {
    const delta = { type: 'tool_call_delta', turn: 1, index: 0, name: '', text: '' };
    const end = { type: 'tool_end', callId: 'c', name: '', blocked: false, isError: false };
    const input = { type: 'tool_start', callId: 'c', name: '' };
    const usage = (counts: unknown): Frame => frame({ type: 'usage', turn: 1, usage: counts });
    const counts = { inputTokens: 0, outputTokens: 0 };
    for (const key of [
      'cachedInputTokens',
      'cacheWriteTokens',
      'cacheWriteLongTokens',
      'reasoningTokens',
    ]) {
      usage({ ...counts, [key]: 0 });
      assert.throws(() => usage({ ...counts, [key]: 'many' }), badFrame);
    }
    for (const invalid of [
      {},
      { inputTokens: 0 },
      { outputTokens: 0 },
      { ...counts, inputTokens: -1 },
    ]) {
      assert.throws(() => usage(invalid), badFrame);
    }
    frame({ ...end, decisionId: 'd', reasonCode: 'ok', durationMs: 0.25 });
    frame({ ...delta, callId: 'c' });
    frame({ type: 'end', reason: 'error', error: 'failed' });
    for (const limit of ['turns', 'toolCalls', 'inputTokens', 'outputTokens', 'deadline']) {
      frame({ type: 'end', reason: 'limit', limit });
      frame({ type: 'limit', limit });
    }
    for (const reason of ['complete', 'limit', 'stopped', 'ended_by_tool', 'error'])
      frame({ type: 'end', reason });
    for (const event of [
      { ...delta, callId: 0 },
      { ...delta, index: 0.5 },
      { ...end, durationMs: Infinity },
      { ...end, durationMs: -1 },
      { ...end, decisionId: false },
      { ...end, reasonCode: {} },
      { type: 'end', reason: 'unknown' },
      { type: 'end', reason: 'error', error: false },
      { type: 'limit', limit: 'unknown' },
      { type: 'end', reason: 'limit', limit: 'unknown' },
      { ...input, input: [] },
      { ...input, input: { deep: [NaN] } },
      { ...input, input: new Date() },
      { type: 'constructor' },
      { type: '__proto__' },
    ])
      assert.throws(() => frame(event), badFrame);
  });

  it('accepts known events and refuses unknown versions, types and shapes', () => {
    assert.deepEqual(
      parseFrame({ v: 1, pos: '1', event: { type: 'text', turn: 1, text: 'a' } }).event,
      {
        type: 'text',
        turn: 1,
        text: 'a',
      },
    );
    assert.throws(() => parseFrame({ v: 2, pos: '1', event: { type: 'gap' } }), /version/);
    assert.throws(
      () => parseFrame({ v: 1, pos: '1', event: { type: 'teleport' } }),
      /unknown event type/,
    );
    assert.throws(
      () => parseFrame({ v: 1, pos: '1', event: { type: 'text', text: 5 } }),
      /text.text must be a string/,
    );
    assert.throws(() => parseFrame({ v: 1, pos: '', event: { type: 'gap' } }), /position/);
  });
});

describe('SseCodec and WireObserver', () => {
  it('serves a run as SSE that a client decodes back into frames', async () => {
    const buffer = new ReplayBuffer({ maxEvents: 100, maxBytes: 100_000 });
    const wire = new WireObserver(buffer);
    const agent = new Agent({
      model: new ScriptedModel([textReply('Hello')]),
      limits: { maxTurns: 2 },
      observers: [wire],
    });
    await agent.run({
      messages: [userMessage('hi')],
      checkpointer: new MemoryCheckpointer(),
      signal: new AbortController().signal,
    });
    assert.equal(buffer.closed, true);
    const codec = new SseCodec();
    const response = codec.response(buffer.subscribe());
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const frames: Frame[] = [];
    for await (const frame of codec.decode(response.body!)) frames.push(frame);
    assert.deepEqual(
      frames.map((f) => f.event.type),
      ['turn_start', 'text', 'turn_end', 'end'],
    );
    assert.ok(
      !frames.some((f) => (f.event.type as string) === 'message'),
      'whole messages stay off the wire',
    );
    assert.match(codec.encode(frames[1]!), /^id: 2\nevent: text\ndata: \{/);
  });

  it('carries approval requests and errors', () => {
    const buffer = new ReplayBuffer({ maxEvents: 10, maxBytes: 10_000 });
    const wire = new WireObserver(buffer);
    wire.approvalRequired('c1', 'delete', { path: '/x' }, 'Delete /x?');
    wire.error('provider_down', 'The model is unavailable.');
    assert.deepEqual(
      buffer.since().map((f) => f.event.type),
      ['approval_required', 'error'],
    );
  });
});
