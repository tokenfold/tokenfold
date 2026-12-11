import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ToolContext } from '@tokenfold/agent';
import { ManualClock } from '@tokenfold/util';
import { MemoryWebSearchProvider } from '../src/memory-web-search-provider.ts';
import { webSearchProviderConformance } from '../src/testing.ts';
import { WebSearchTool } from '../src/web-search-tool.ts';

const fixtures = ['Alpha', 'Beta'].map((title) => ({
  title,
  url: `https://example.org/${title}`,
  snippet: 'Shared keyword',
}));
const context = (signal = new AbortController().signal): ToolContext => ({
  signal,
  callId: '1',
  operationId: '1',
  progress() {},
  endRun() {},
  stopRun() {},
});
for (const check of webSearchProviderConformance(
  () => new MemoryWebSearchProvider(fixtures),
  'shared',
))
  it(check.name, check.run);

it('copies fixtures, bounds the corpus, and returns independent matches', async () => {
  const rows = fixtures.map((row) => ({ ...row }));
  const provider = new MemoryWebSearchProvider(rows);
  rows[0]!.title = 'changed';
  const options = { limit: 1, signal: context().signal };
  const results = await provider.search('ALPHA', options);
  assert.deepEqual(results, [fixtures[0]]);
  Object.assign(results[0]!, { title: 'changed again' });
  assert.deepEqual(await provider.search('alpha', options), [fixtures[0]]);
  assert.deepEqual(await provider.search('unknown', options), []);
  assert.throws(() => new MemoryWebSearchProvider(rows, { maxEntries: 1 }), RangeError);
  await assert.rejects(provider.search(' ', options));
  await assert.rejects(provider.search('a', { ...options, limit: 0 }));
});

it('bounds provider data on return, even if the provider ignores the requested limit', async () => {
  const tool = new WebSearchTool(
    {
      async search(query, { limit }) {
        assert.equal(query, 'keyword');
        assert.equal(limit, 1);
        return [{ ...fixtures[0]!, token: 'private' }, ...fixtures];
      },
    },
    { maxResults: 1, maxTitleChars: 3, maxSnippetChars: 4 },
  );
  const result = await tool.execute(tool.parse({ query: ' keyword ' }), context());
  assert.deepEqual(result.structured, {
    results: [{ title: 'Al…', url: fixtures[0]!.url, snippet: 'Sha…' }],
  });
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.throws(() => tool.parse({ query: 'x', limit: 2 }));
});

it('keeps failures and invalid links out of model-visible text', async () => {
  for (const url of [
    'data:text/plain,private',
    'https://user:private@example.org',
    'invalid-private',
  ]) {
    const tool = new WebSearchTool({
      async search() {
        return [{ ...fixtures[0]!, url }];
      },
    });
    const result = await tool.execute({ query: 'x' }, context());
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  const tool = new WebSearchTool({
    async search() {
      throw new Error('private');
    },
  });
  assert.doesNotMatch(JSON.stringify(await tool.execute({ query: 'x' }, context())), /private/);
});

it('aborts pending providers on timeout and propagates caller cancellation', async () => {
  for (const stop of ['timeout', 'caller']) {
    const clock = new ManualClock();
    const controller = new AbortController();
    const entered = Promise.withResolvers<AbortSignal>();
    const tool = new WebSearchTool(
      {
        async search(_, { signal }) {
          entered.resolve(signal);
          return new Promise(() => {});
        },
      },
      { clock, timeoutMs: 5 },
    );
    const work = tool.execute({ query: 'x' }, context(controller.signal));
    const signal = await entered.promise;
    if (stop === 'caller') {
      controller.abort(new Error('caller'));
      await assert.rejects(work, /caller/);
    } else {
      clock.advance(5);
      assert.match(JSON.stringify(await work), /timed out/i);
    }
    assert.equal(signal.aborted, true);
  }
});

it('validates configuration and inputs before invoking the provider', async () => {
  const provider = {
    async search() {
      assert.fail('unexpected search');
    },
  };
  assert.throws(() => new WebSearchTool({} as never), TypeError);
  assert.throws(() => new WebSearchTool(provider, { timeoutMs: 0 }), RangeError);
  assert.throws(() => new MemoryWebSearchProvider([fixtures[0]!], { maxUrlChars: 1 }), TypeError);
  const tool = new WebSearchTool(provider, { maxQueryChars: 2 });
  assert.throws(() => tool.parse({ query: 'abc' }));
  await assert.rejects(tool.execute({ query: ' ' }, context()), /query/);
  await assert.rejects(tool.execute({ query: 'x', limit: 0 }, context()), RangeError);
  await assert.rejects(
    tool.execute({ query: 'x' }, context(AbortSignal.abort(new Error('cancelled')))),
    /cancelled/,
  );
});

it('fails closed on malformed result shapes and on late responses', async () => {
  for (const rows of [{}, [null], [{}], [{ ...fixtures[0]!, snippet: 2 }]]) {
    const tool = new WebSearchTool({
      async search() {
        return rows as never;
      },
    });
    assert.equal((await tool.execute({ query: 'x' }, context())).isError, true);
  }
  const clock = new ManualClock();
  const tool = new WebSearchTool(
    {
      async search() {
        clock.advance(5);
        return fixtures;
      },
    },
    { clock, timeoutMs: 5 },
  );
  assert.match(JSON.stringify(await tool.execute({ query: 'x' }, context())), /timed out/i);
});
