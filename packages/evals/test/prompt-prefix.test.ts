import assert from 'node:assert/strict';
import { it } from 'node:test';
import { preservesPromptPrefix } from '../src/index.ts';

it('detects changes to history, tool order, system text and cache routing', () => {
  const first = {
    messages: [{ text: 'start' }],
    tools: [{ name: 'a' }, { name: 'b' }],
    system: 'stable',
  };
  const next = { ...first, messages: [...first.messages, { text: 'more' }] };
  assert.ok(preservesPromptPrefix(first, next));
  for (const change of [
    { tools: [...first.tools].reverse() },
    { system: 'changed' },
    { messages: [] },
    { messages: [{ text: 'edited' }] },
    { cacheKey: 'other' },
    { cache: false as const },
  ])
    assert.ok(!preservesPromptPrefix(first, { ...next, ...change }));
});
