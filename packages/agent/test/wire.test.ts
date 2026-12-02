import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { userMessage } from '@tokenfold/ai';
import { ScriptedModel, textReply } from '@tokenfold/ai/testing';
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
