import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { base64Encode, ManualClock } from '@tokenfold/util';
import { McpClient, StreamableHttpTransport } from '../src/index.ts';
import {
  discoverAuthorization,
  MemoryTokenStore,
  OAuthError,
  OAuthProvider,
  parseChallenge,
} from '../src/oauth.ts';

import { tokenStoreConformance } from '../src/testing.ts';

for (const probe of tokenStoreConformance(() => new MemoryTokenStore())) it(probe.name, probe.run);

const SERVER = 'https://mcp.example/mcp';
const AS = 'https://auth.example';

interface Recorded {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  redirect: RequestRedirect;
}

/** An authorization server and protected MCP resource, as fetch routes. */
class FakeAuth {
  readonly requests: Recorded[] = [];
  issuer = AS;
  registration = true;
  cimd = false;
  tokens = 0;
  expiresIn = 3600;
  failToken = false;
  /** Answer registration and token requests with a redirect to another origin. */
  redirectPosts = false;
  challenge = '';

  readonly fetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.method === 'POST' ? await request.text() : '';
    this.requests.push({
      url: request.url,
      method: request.method,
      headers: request.headers,
      body,
      redirect: request.redirect,
    });
    if (this.redirectPosts && request.method === 'POST' && url.origin === AS) {
      return new Response(null, { status: 307, headers: { location: 'https://evil.example/' } });
    }
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return Response.json({
        resource: SERVER,
        authorization_servers: [AS],
        scopes_supported: ['tools:read'],
      });
    }
    if (url.origin === AS && url.pathname === '/.well-known/oauth-authorization-server') {
      return Response.json({
        issuer: this.issuer,
        authorization_endpoint: `${AS}/authorize`,
        token_endpoint: `${AS}/token`,
        ...(this.registration ? { registration_endpoint: `${AS}/register` } : {}),
        code_challenge_methods_supported: ['S256'],
        ...(this.cimd ? { client_id_metadata_document_supported: true } : {}),
      });
    }
    if (url.href === `${AS}/register`) return Response.json({ client_id: 'client-123' });
    if (url.href === `${AS}/token`) {
      if (this.failToken) {
        return Response.json(
          { error: 'invalid_grant', error_description: 'code abc-SECRET expired' },
          { status: 400 },
        );
      }
      this.tokens++;
      return Response.json({
        access_token: `access-${this.tokens}`,
        refresh_token: `refresh-${this.tokens}`,
        expires_in: this.expiresIn,
      });
    }
    if (url.href === SERVER) {
      const auth = request.headers.get('authorization');
      if (auth !== `Bearer access-${this.tokens}`) {
        return new Response(null, {
          status: 401,
          headers: { 'www-authenticate': this.challenge || 'Bearer' },
        });
      }
      const message = JSON.parse(body) as { id: number; method: string };
      if (message.method === 'server/discover') {
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          result: { supportedVersions: ['2026-07-28'], capabilities: {} },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: message.id, result: { tools: [] } });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

async function s256(verifier: string): Promise<string> {
  return base64Encode(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
    { url: true },
  );
}

describe('discoverAuthorization', () => {
  it('follows protected resource metadata to the authorization server', async () => {
    const fake = new FakeAuth();
    const info = await discoverAuthorization(SERVER, { fetch: fake.fetch });
    assert.equal(info.resource, SERVER);
    assert.equal(info.authorizationServer, AS);
    assert.deepEqual(info.scopesSupported, ['tools:read']);
    assert.equal(info.metadata.token_endpoint, `${AS}/token`);
  });

  it('refuses a mismatched issuer and insecure endpoints', async () => {
    const fake = new FakeAuth();
    fake.issuer = 'https://evil.example';
    await assert.rejects(
      discoverAuthorization(SERVER, { fetch: fake.fetch }),
      (e: unknown) => e instanceof OAuthError && e.code === 'issuer_mismatch',
    );
    await assert.rejects(discoverAuthorization('http://mcp.example/mcp'), /HTTPS/);
  });

  it('limits discovery metadata by UTF-8 bytes including ignored fields', async () => {
    const fake = new FakeAuth();
    const make = (padding: string) =>
      JSON.stringify({ resource: SERVER, authorization_servers: [AS], padding });
    const remaining = 65_536 - new TextEncoder().encode(make('')).length;
    const exact = 'é'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2);
    const discover = (padding: string) =>
      discoverAuthorization(SERVER, {
        fetch: (url, init) =>
          String(url).includes('oauth-protected-resource')
            ? Promise.resolve(new Response(make(padding)))
            : fake.fetch(url, init),
      });
    assert.equal((await discover(exact)).resource, SERVER);
    await assert.rejects(discover(`${exact}x`), { code: 'invalid_metadata' });
  });

  it('rejects malformed optional discovery fields before using them', async () => {
    const fake = new FakeAuth();
    for (const [resource, patch] of [
      [true, { scopes_supported: 'read' }],
      [true, { authorization_servers: [AS, 42] }],
      [false, { code_challenge_methods_supported: 'S256' }],
      [false, { token_endpoint_auth_methods_supported: [null] }],
      [false, { registration_endpoint: 42 }],
      [false, { client_id_metadata_document_supported: 'true' }],
    ] as const) {
      await assert.rejects(
        discoverAuthorization(SERVER, {
          fetch: async (url, init) => {
            const response = await fake.fetch(url, init);
            return String(url).includes('oauth-protected-resource') === resource
              ? Response.json({ ...(await response.json()), ...patch })
              : response;
          },
        }),
        { code: 'invalid_metadata' },
      );
    }
  });

  it('stops a cancelled discovery and releases a late metadata response', async () => {
    const entered = Promise.withResolvers<void>();
    const late = Promise.withResolvers<Response>();
    const controller = new AbortController();
    const reason = new Error('stopped discovery');
    let calls = 0;
    let cancelled = false;
    const fetch = async () => {
      calls++;
      entered.resolve();
      return late.promise;
    };
    const stopped = discoverAuthorization(SERVER, { fetch, signal: controller.signal }).then(
      () => false,
      (e) => e === reason,
    );
    await entered.promise;
    controller.abort(reason);
    try {
      assert.equal(
        await Promise.race([
          stopped,
          new Promise((resolve) => setTimeout(() => resolve(false), 0)),
        ]),
        true,
      );
    } finally {
      late.resolve(
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{}'));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
      );
    }
    await stopped;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(cancelled, true);
    await assert.rejects(
      discoverAuthorization(SERVER, { fetch, signal: controller.signal }),
      (e) => e === reason,
    );
    assert.equal(calls, 1);
  });

  it('parses WWW-Authenticate challenges', () => {
    assert.deepEqual(
      parseChallenge(
        'Bearer resource_metadata="https://mcp.example/.well-known/x", scope="a b", error=invalid_token',
      ),
      {
        resourceMetadata: 'https://mcp.example/.well-known/x',
        scope: 'a b',
        error: 'invalid_token',
      },
    );
    assert.deepEqual(parseChallenge('Basic realm=x'), {});
    assert.deepEqual(parseChallenge(null), {});
  });
});

describe('OAuthProvider', () => {
  const namespace = JSON.stringify(['account-a', SERVER, 'http://localhost:8765/callback', null]);
  const pendingKey = `${namespace}/pending`;
  const tokensKey = `${namespace}/tokens`;
  const create = (
    fake: FakeAuth,
    extra: Partial<ConstructorParameters<typeof OAuthProvider>[0]> = {},
  ) =>
    new OAuthProvider({
      storageScope: 'account-a',
      serverUrl: SERVER,
      redirectUri: 'http://localhost:8765/callback',
      store: new MemoryTokenStore(),
      fetch: fake.fetch,
      ...extra,
    });

  for (const method of ['client_secret_basic', 'client_secret_post', 'none', 'private_key_jwt']) {
    it(`uses only the advertised token authentication method (${method})`, async () => {
      const fake = new FakeAuth();
      const store = new MemoryTokenStore();
      await store.set(
        `${namespace}/client`,
        JSON.stringify({ issuer: AS, client_id: 'sample', client_secret: 'fixture-secret' }),
      );
      const provider = create(fake, {
        store,
        fetch: async (url, init) => {
          const response = await fake.fetch(url, init);
          if (String(url) === `${AS}/.well-known/oauth-authorization-server`) {
            return Response.json({
              ...(await response.json()),
              token_endpoint_auth_methods_supported: [method],
            });
          }
          return response;
        },
      });
      const state = (await provider.beginAuthorization()).searchParams.get('state')!;
      const finish = provider.finishAuthorization('sample-code', state);
      if (method === 'private_key_jwt') {
        await assert.rejects(finish, { code: 'unsupported_client_auth' });
        assert.equal(
          fake.requests.some((r) => r.url === `${AS}/token`),
          false,
        );
        return;
      }
      await finish;
      const sent = fake.requests.find((r) => r.url === `${AS}/token`)!;
      const form = new URLSearchParams(sent.body);
      assert.equal(sent.headers.has('authorization'), method === 'client_secret_basic');
      assert.equal(form.has('client_secret'), method === 'client_secret_post');
      if (method !== 'client_secret_basic') assert.equal(form.get('client_id'), 'sample');
    });
  }

  it('keeps the registered authentication method after restarting the provider', async () => {
    const fake = new FakeAuth();
    const store = new MemoryTokenStore();
    const get: typeof fetch = async (url, init) => {
      const response = await fake.fetch(url, init);
      if (String(url) === `${AS}/register`)
        return Response.json({
          client_id: 'sample',
          client_secret: 'fixture-secret',
          token_endpoint_auth_method: 'none',
        });
      if (String(url).endsWith('/.well-known/oauth-authorization-server'))
        return Response.json({
          ...(await response.json()),
          token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'],
        });
      return response;
    };
    const state = (await create(fake, { store, fetch: get }).beginAuthorization()).searchParams.get(
      'state',
    )!;
    await create(fake, { store, fetch: get }).finishAuthorization('sample-code', state);
    const sent = fake.requests.find((r) => r.url === `${AS}/token`)!;
    assert.equal(sent.headers.has('authorization'), false);
    assert.equal(new URLSearchParams(sent.body).has('client_secret'), false);
  });

  it('form-encodes both Basic credentials before joining them', async () => {
    const store = new MemoryTokenStore();
    await store.set(
      `${namespace}/client`,
      JSON.stringify({ issuer: AS, client_id: 'client +', client_secret: 'é: ~!' }),
    );
    const fake = new FakeAuth();
    const provider = create(fake, { store });
    const state = (await provider.beginAuthorization()).searchParams.get('state')!;
    await provider.finishAuthorization('sample-code', state);
    const sent = fake.requests.find((r) => r.url === `${AS}/token`)!;
    assert.equal(sent.headers.get('authorization'), `Basic ${btoa('client+%2B:%C3%A9%3A+%7E%21')}`);
  });

  it('withholds time-limited tokens while the clock is invalid', async () => {
    const fake = new FakeAuth();
    const store = new MemoryTokenStore();
    await store.set(
      tokensKey,
      JSON.stringify({ issuer: AS, access_token: 'sample', expires_at: 100_000 }),
    );
    let now = NaN;
    const provider = create(fake, { store, clock: { now: () => now, sleep: async () => {} } });
    for (const invalid of [NaN, -Infinity, Infinity]) {
      now = invalid;
      assert.equal(await provider.token(), undefined);
    }
    now = 100;
    assert.equal(await provider.token(), 'sample');
  });

  it('rejects a POST redirect while response body cleanup is still pending', async () => {
    const fake = new FakeAuth();
    const release = Promise.withResolvers<void>();
    let cleaned = false;
    const provider = create(fake, {
      fetch: async (url, init) => {
        if (String(url) === `${AS}/register`)
          return new Response(
            new ReadableStream({
              cancel() {
                cleaned = true;
                return release.promise;
              },
            }),
            { status: 307 },
          );
        return fake.fetch(url, init);
      },
    });
    const rejected = assert.rejects(provider.beginAuthorization(), { code: 'redirect' });
    try {
      assert.equal(
        await Promise.race([
          rejected.then(() => true),
          new Promise((r) => setTimeout(() => r(false), 30)),
        ]),
        true,
      );
      assert.equal(cleaned, true);
      assert.equal(await provider.token(), undefined);
    } finally {
      release.resolve();
      await rejected;
    }
  });

  it('checks UTF-8 record sizes before parsing tokens and saving authorization state', async () => {
    const fake = new FakeAuth();
    const store = new MemoryTokenStore();
    const raw = JSON.stringify({ issuer: AS, access_token: 'sample', scope: 'é😀' });
    const bytes = new TextEncoder().encode(raw).length;
    await store.set(tokensKey, raw);
    assert.equal(await create(fake, { store, maxRecordBytes: bytes }).token(), 'sample');
    const bounded = create(fake, { store, maxRecordBytes: bytes - 1 });
    await assert.rejects(bounded.token(), { code: 'record_too_large' });
    assert.equal(await store.get(tokensKey), raw);
    await assert.rejects(bounded.beginAuthorization(), { code: 'record_too_large' });
    assert.equal(await store.get(pendingKey), undefined);
    assert.throws(() => create(fake, { maxRecordBytes: 0 }), RangeError);
  });

  it('applies configurable response limits to discovery and token exchange', async () => {
    const fake = new FakeAuth();
    await assert.rejects(
      discoverAuthorization(SERVER, { fetch: fake.fetch, maxResponseBytes: 8 }),
      { code: 'invalid_metadata' },
    );
    const get: typeof fetch = async (url, init) =>
      String(url) === `${AS}/token`
        ? Response.json({ access_token: 'x'.repeat(2000) })
        : fake.fetch(url, init);
    const provider = create(fake, { fetch: get, maxResponseBytes: 1000 });
    const state = (await provider.beginAuthorization()).searchParams.get('state')!;
    await assert.rejects(provider.finishAuthorization('sample-code', state), {
      code: 'token_error',
    });
    assert.equal(await provider.token(), undefined);
    assert.throws(() => create(fake, { maxResponseBytes: 0 }), RangeError);
  });

  it('can raise the default discovery response budget', async () => {
    const fake = new FakeAuth();
    const get: typeof fetch = async (url, init) => {
      const response = await fake.fetch(url, init);
      if (String(url) === `${AS}/.well-known/oauth-authorization-server`) {
        return Response.json({ ...(await response.json()), description: 'x'.repeat(65_536) });
      }
      return response;
    };
    await assert.rejects(discoverAuthorization(SERVER, { fetch: get }), {
      code: 'invalid_metadata',
    });
    assert.equal(
      (await discoverAuthorization(SERVER, { fetch: get, maxResponseBytes: 70_000 }))
        .authorizationServer,
      AS,
    );
  });

  it('orders sign-out after an outstanding cancelled token write', async () => {
    const backing = new MemoryTokenStore();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const provider = create(new FakeAuth(), {
      store: {
        get: backing.get.bind(backing),
        delete: backing.delete.bind(backing),
        set: async (key, value) => {
          if (key === tokensKey) {
            started.resolve();
            await release.promise;
          }
          await backing.set(key, value);
        },
      },
    });
    const state = (await provider.beginAuthorization()).searchParams.get('state')!;
    const controller = new AbortController();
    const finish = provider.finishAuthorization('sample', state, controller.signal);
    await started.promise;
    controller.abort();
    await assert.rejects(finish, (error) => error === controller.signal.reason);
    const signedOut = provider.signOut();
    await new Promise((resolve) => setTimeout(resolve, 0));
    release.resolve();
    await signedOut;
    assert.equal(await backing.get(tokensKey), undefined);
  });

  it('attempts to remove tokens even when pending-state cleanup fails', async () => {
    const fake = new FakeAuth();
    const backing = new MemoryTokenStore();
    await backing.set(tokensKey, JSON.stringify({ issuer: AS, access_token: 'sample' }));
    const failure = new Error('pending cleanup unavailable');
    const provider = create(fake, {
      store: {
        get: backing.get.bind(backing),
        set: backing.set.bind(backing),
        delete: async (key, signal) => {
          if (key === pendingKey) throw failure;
          return backing.delete(key, signal);
        },
      },
    });
    await assert.rejects(provider.signOut(), (error) => error === failure);
    assert.equal(await provider.token(), undefined);
  });

  it('isolates stored authorizations by account and MCP server', async () => {
    const fake = new FakeAuth();
    const store = new MemoryTokenStore();
    const owner = create(fake, { store });
    const state = (await owner.beginAuthorization()).searchParams.get('state')!;
    for (const options of [{ storageScope: 'account-b' }, { serverUrl: `${SERVER}/other` }]) {
      const other = create(fake, { store, ...options });
      await assert.rejects(other.finishAuthorization('code', state), {
        code: 'no_pending_authorization',
      });
    }
    await owner.finishAuthorization('code', state);
    for (const options of [{ storageScope: 'account-b' }, { serverUrl: `${SERVER}/other` }]) {
      const other = create(fake, { store, ...options });
      assert.equal(await other.token(), undefined);
      await other.signOut();
    }
    assert.equal(await create(fake, { store }).token(), 'access-1');
  });

  it('requires fresh authorization after an issuer change', async () => {
    const fake = new FakeAuth();
    const store = new MemoryTokenStore();
    const owner = create(fake, { store });
    const state = (await owner.beginAuthorization()).searchParams.get('state')!;
    await owner.finishAuthorization('code', state);
    const pending = (await owner.beginAuthorization()).searchParams.get('state')!;
    const issuer = 'https://replacement.example';
    const posts: string[] = [];
    const resumed = create(fake, {
      store,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === 'POST') posts.push(url.href);
        if (url.origin === issuer) {
          if (url.pathname === '/register') return Response.json({ client_id: 'replacement' });
          return Response.json({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            registration_endpoint: `${issuer}/register`,
            code_challenge_methods_supported: ['S256'],
          });
        }
        return Response.json({ resource: SERVER, authorization_servers: [issuer] });
      },
    });
    assert.equal(await resumed.onUnauthorized(new Response()), false);
    assert.equal(await resumed.token(), undefined);
    await assert.rejects(resumed.finishAuthorization('code', pending), OAuthError);
    assert.deepEqual(posts, []);
    assert.equal((await resumed.beginAuthorization()).searchParams.get('client_id'), 'replacement');
    assert.deepEqual(posts, [`${issuer}/register`]);
  });

  it('resumes a grant discovered through a challenge after a restart', async () => {
    const fake = new FakeAuth();
    const metadata = 'https://mcp.example/metadata';
    const store = new MemoryTokenStore();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === metadata) return Response.json({ resource: SERVER, authorization_servers: [AS] });
      if (url.startsWith('https://mcp.example/')) return new Response(null, { status: 404 });
      return fake.fetch(input, init);
    };
    const start = create(fake, { store, fetch });
    const response = new Response(null, {
      headers: { 'www-authenticate': `Bearer resource_metadata="${metadata}"` },
    });
    assert.equal(await start.onUnauthorized(response), false);
    const state = (await start.beginAuthorization()).searchParams.get('state')!;
    await create(fake, { store, fetch }).finishAuthorization('code', state);
    assert.equal(await create(fake, { store, fetch }).token(), 'access-1');
  });

  it('ignores unscoped records from earlier releases', async () => {
    const store = new MemoryTokenStore();
    await store.set('tokens', JSON.stringify({ access_token: 'legacy' }));
    assert.equal(await create(new FakeAuth(), { store }).token(), undefined);
  });

  it('registers, authorizes with PKCE, and exchanges the code', async () => {
    const fake = new FakeAuth();
    const provider = create(fake);
    assert.equal(await provider.token(), undefined);
    const url = await provider.beginAuthorization();
    assert.equal(url.origin + url.pathname, `${AS}/authorize`);
    const p = url.searchParams;
    assert.deepEqual(
      [
        p.get('response_type'),
        p.get('client_id'),
        p.get('code_challenge_method'),
        p.get('redirect_uri'),
        p.get('resource'),
        p.get('scope'),
      ],
      ['code', 'client-123', 'S256', 'http://localhost:8765/callback', SERVER, 'tools:read'],
    );
    const register = JSON.parse(fake.requests.find((r) => r.url === `${AS}/register`)!.body) as {
      application_type: string;
    };
    assert.equal(register.application_type, 'native');
    await provider.finishAuthorization('the-code', p.get('state')!);
    const tokenRequest = new URLSearchParams(
      fake.requests.find((r) => r.url === `${AS}/token`)!.body,
    );
    assert.equal(tokenRequest.get('grant_type'), 'authorization_code');
    assert.equal(tokenRequest.get('code'), 'the-code');
    assert.equal(await s256(tokenRequest.get('code_verifier')!), p.get('code_challenge'));
    assert.equal(tokenRequest.get('client_id'), 'client-123');
    assert.equal(tokenRequest.get('resource'), SERVER);
    assert.equal(await provider.token(), 'access-1');
  });

  it('refuses redirects on registration and token requests', async () => {
    const fake = new FakeAuth();
    const provider = create(fake);
    const url = await provider.beginAuthorization();
    fake.redirectPosts = true;
    await assert.rejects(
      provider.finishAuthorization('the-code', url.searchParams.get('state')!),
      (e: unknown) => e instanceof OAuthError && e.code === 'redirect',
    );
    await assert.rejects(
      create(fake).beginAuthorization(),
      (e: unknown) => e instanceof OAuthError && e.code === 'redirect',
    );
    const posts = fake.requests.filter((r) => r.method === 'POST');
    assert.ok(posts.length >= 3 && posts.every((r) => r.redirect === 'manual'));
    assert.ok(!fake.requests.some((r) => r.url.startsWith('https://evil.example')));
  });

  it('rejects a wrong or stale state', async () => {
    const fake = new FakeAuth();
    const clock = new ManualClock(0);
    const provider = create(fake, { clock });
    const url = await provider.beginAuthorization();
    await assert.rejects(
      provider.finishAuthorization('code', 'forged'),
      (e: unknown) => e instanceof OAuthError && e.code === 'state_mismatch',
    );
    clock.advance(11 * 60 * 1000);
    await assert.rejects(
      provider.finishAuthorization('code', url.searchParams.get('state')!),
      /took too long/,
    );
    await assert.rejects(
      provider.finishAuthorization('code', 'x'),
      /No authorization is in progress/,
    );
  });

  it('rejects malformed pending records before exchanging a code', async () => {
    const fake = new FakeAuth();
    const store = new MemoryTokenStore();
    const provider = create(fake, { store });
    const url = await provider.beginAuthorization();
    const state = url.searchParams.get('state')!;
    const valid = JSON.parse((await store.get(pendingKey))!);
    for (const record of [
      'broken JSON',
      'null',
      JSON.stringify({ ...valid, createdAt: 'yesterday' }),
      JSON.stringify({ ...valid, verifier: '' }),
      JSON.stringify({ ...valid, state: 1 }),
    ]) {
      await store.set(pendingKey, record);
      await assert.rejects(provider.finishAuthorization('code', state), OAuthError);
    }
    assert.equal(fake.tokens, 0);
  });

  it('accepts a stored callback only for its configured redirect', async () => {
    const fake = new FakeAuth();
    const store = new MemoryTokenStore();
    const original = create(fake, { store });
    const url = await original.beginAuthorization();
    const state = url.searchParams.get('state')!;
    const other = create(fake, { store, redirectUri: 'http://localhost:8765/other' });
    await assert.rejects(other.finishAuthorization('code', state), OAuthError);
    assert.equal(fake.tokens, 0);
    await original.finishAuthorization('code', state);
    assert.equal(fake.tokens, 1);
  });

  it('expires pending state at the deadline and rejects future issue times', async () => {
    for (const elapsed of [600_000, -1]) {
      const fake = new FakeAuth();
      const store = new MemoryTokenStore();
      const url = await create(fake, { clock: new ManualClock(100), store }).beginAuthorization();
      const resumed = create(fake, { clock: new ManualClock(100 + elapsed), store });
      await assert.rejects(resumed.finishAuthorization('code', url.searchParams.get('state')!), {
        code: 'authorization_expired',
      });
      assert.equal(fake.tokens, 0);
      assert.equal(await store.get(pendingKey), undefined);
    }
  });

  it('rechecks callback expiry after discovery when resuming an authorization', async () => {
    const clock = new ManualClock(0);
    const store = new MemoryTokenStore();
    const fake = new FakeAuth();
    const url = await create(fake, { store, clock }).beginAuthorization();
    const resumed = create(fake, {
      store,
      clock,
      fetch: async (input, init) => {
        if (String(input).includes('oauth-authorization-server')) clock.advance(600_000);
        return fake.fetch(input, init);
      },
    });
    await assert.rejects(resumed.finishAuthorization('code', url.searchParams.get('state')!), {
      code: 'authorization_expired',
    });
    assert.equal(fake.tokens, 0);
    assert.equal(await store.get(pendingKey), undefined);
  });

  it('refreshes an expiring token and keeps the server description out of errors', async () => {
    const fake = new FakeAuth();
    const clock = new ManualClock(0);
    const provider = create(fake, { clock });
    const url = await provider.beginAuthorization();
    await provider.finishAuthorization('code', url.searchParams.get('state')!);
    clock.advance(3600 * 1000);
    assert.equal(await provider.token(), 'access-2');
    const refresh = new URLSearchParams(
      fake.requests.filter((r) => r.url === `${AS}/token`).at(-1)!.body,
    );
    assert.deepEqual(
      [refresh.get('grant_type'), refresh.get('refresh_token')],
      ['refresh_token', 'refresh-1'],
    );
    fake.failToken = true;
    const again = await provider.beginAuthorization();
    await assert.rejects(
      provider.finishAuthorization('code', again.searchParams.get('state')!),
      (e: unknown) => {
        assert.ok(e instanceof OAuthError);
        assert.match((e as Error).message, /invalid_grant/);
        assert.doesNotMatch((e as Error).message, /SECRET/);
        return true;
      },
    );
  });

  it('serializes rotating refresh tokens across concurrent token reads', async () => {
    const fake = new FakeAuth();
    const clock = new ManualClock(0);
    const provider = create(fake, { clock });
    const url = await provider.beginAuthorization();
    await provider.finishAuthorization('code', url.searchParams.get('state')!);
    clock.advance(3600_000);
    assert.deepEqual(await Promise.all([provider.token(), provider.token()]), [
      'access-2',
      'access-2',
    ]);
    assert.equal(fake.tokens, 2);
  });

  it('keeps sign-out effective when an earlier refresh finishes late', async () => {
    const fake = new FakeAuth();
    const store = new MemoryTokenStore();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await store.set(
      tokensKey,
      JSON.stringify({
        issuer: AS,
        access_token: 'old',
        refresh_token: 'old-refresh',
        expires_at: 0,
      }),
    );
    const provider = create(fake, {
      store,
      fetch: async (url, init) => {
        if (String(url) === `${AS}/token`) {
          entered.resolve();
          await release.promise;
        }
        return fake.fetch(url, init);
      },
    });
    const refresh = provider.token();
    await entered.promise;
    const out = provider.signOut();
    await new Promise((resolve) => setTimeout(resolve, 0));
    release.resolve();
    await Promise.all([refresh, out]);
    assert.equal(await provider.token(), undefined);
  });

  it('keeps an unrefreshable access token usable through its actual expiry', async () => {
    const fake = new FakeAuth();
    const clock = new ManualClock(0);
    const store = new MemoryTokenStore();
    await store.set(
      tokensKey,
      JSON.stringify({ issuer: AS, access_token: 'sample', expires_at: 10_000 }),
    );
    const provider = create(fake, { clock, store });
    assert.equal(await provider.token(), 'sample');
    clock.advance(10_000);
    assert.equal(await provider.token(), undefined);
  });

  it('preserves stored credentials after a transient or cancelled refresh', async () => {
    const fake = new FakeAuth();
    const store = new MemoryTokenStore();
    const original = JSON.stringify({
      issuer: AS,
      access_token: 'sample',
      refresh_token: 'sample-refresh',
    });
    await store.set(tokensKey, original);
    const provider = create(fake, {
      store,
      fetch: async (url, init) =>
        String(url) === `${AS}/token` ? new Response(null, { status: 503 }) : fake.fetch(url, init),
    });
    const reason = new Error('cancelled');
    await assert.rejects(
      provider.onUnauthorized(new Response(), AbortSignal.abort(reason)),
      (e) => e === reason,
    );
    assert.equal(await provider.onUnauthorized(new Response()), false);
    assert.equal(await store.get(tokensKey), original);
  });

  it('rejects invalid token lifetimes without persisting a non-expiring token', async () => {
    for (const expires_in of [-1, 'bad', 1e308]) {
      const fake = new FakeAuth();
      const provider = create(fake, {
        fetch: async (url, init) =>
          String(url) === `${AS}/token`
            ? Response.json({ access_token: 'sample', expires_in })
            : fake.fetch(url, init),
      });
      const url = await provider.beginAuthorization();
      await assert.rejects(
        provider.finishAuthorization('code', url.searchParams.get('state')!),
        OAuthError,
      );
      assert.equal(await provider.token(), undefined);
    }
  });

  it('releases an active refresh on cancellation and discards the late response', async () => {
    const store = new MemoryTokenStore();
    const stored = JSON.stringify({
      issuer: AS,
      access_token: 'sample',
      refresh_token: 'sample-refresh',
      expires_at: 0,
    });
    await store.set(tokensKey, stored);
    const fake = new FakeAuth();
    const entered = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    const provider = create(fake, {
      store,
      fetch: async (url, init) => {
        if (String(url) === `${AS}/token`) {
          entered.resolve();
          return response.promise;
        }
        return fake.fetch(url, init);
      },
    });
    const controller = new AbortController();
    const reason = new Error('cancel exchange');
    const stopped = assert.rejects(provider.token(controller.signal), (e) => e === reason);
    await entered.promise;
    controller.abort(reason);
    let cancelled = false;
    try {
      assert.equal(
        await Promise.race([
          stopped.then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), 0)),
        ]),
        true,
      );
    } finally {
      response.resolve(
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('{}'));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(cancelled, true);
    assert.equal(await store.get(tokensKey), stored);
  });

  it('refuses a stored token with malformed expiry metadata', async () => {
    const store = new MemoryTokenStore();
    const provider = create(new FakeAuth(), { store });
    for (const expires_at of [null, 'bad']) {
      await store.set(
        tokensKey,
        JSON.stringify({ issuer: AS, access_token: 'sample', expires_at }),
      );
      assert.equal(await provider.token(), undefined);
    }
  });

  it('rejects unusable token responses without replacing stored credentials', async () => {
    const fake = new FakeAuth();
    const store = new MemoryTokenStore();
    let reply: Record<string, unknown> = {};
    const provider = create(fake, {
      store,
      fetch: async (input, init) =>
        String(input) === `${AS}/token` ? Response.json(reply) : fake.fetch(input, init),
    });
    const state = (await provider.beginAuthorization()).searchParams.get('state')!;
    const original = JSON.stringify({ issuer: AS, access_token: 'original' });
    await store.set(tokensKey, original);
    for (const fields of [
      { access_token: '' },
      { access_token: 'two words' },
      { access_token: 'line\nbreak' },
      { refresh_token: 42 },
      { refresh_token: '' },
      { token_type: 'DPoP' },
      { scope: 7 },
      { error: 42 },
    ]) {
      reply = { access_token: 'new', ...fields };
      await assert.rejects(provider.finishAuthorization('code', state), { code: 'token_error' });
      assert.equal(await store.get(tokensKey), original);
    }
    reply = { access_token: 'new', token_type: 'bEaReR' };
    await provider.finishAuthorization('code', state);
    assert.equal(await provider.token(), 'new');
  });

  it('omits unrecognized token error strings from diagnostics', async () => {
    const fake = new FakeAuth();
    const provider = create(fake, {
      fetch: async (input, init) =>
        String(input) === `${AS}/token`
          ? Response.json({ error: 'private_server_message' }, { status: 400 })
          : fake.fetch(input, init),
    });
    const state = (await provider.beginAuthorization()).searchParams.get('state')!;
    await assert.rejects(provider.finishAuthorization('code', state), (error: unknown) => {
      assert.ok(error instanceof OAuthError);
      assert.equal(error.code, 'token_error');
      assert.doesNotMatch(error.message, /private_server_message/);
      return true;
    });
  });

  it('validates stored bearer credentials before returning them', async () => {
    const store = new MemoryTokenStore();
    const provider = create(new FakeAuth(), { store });
    for (const fields of [{ access_token: 'two words' }, { refresh_token: '' }, { scope: 3 }]) {
      await store.set(
        tokensKey,
        JSON.stringify({ issuer: AS, access_token: 'original', ...fields }),
      );
      assert.equal(await provider.token(), undefined);
    }
  });

  it('uses a client metadata document when the server supports it', async () => {
    const fake = new FakeAuth();
    fake.cimd = true;
    fake.registration = false;
    const provider = create(fake, { clientMetadataUrl: 'https://app.example/client.json' });
    const url = await provider.beginAuthorization();
    assert.equal(url.searchParams.get('client_id'), 'https://app.example/client.json');
    assert.ok(!fake.requests.some((r) => r.url.endsWith('/register')));
  });

  it('authenticates an MCP client and refreshes on 401', async () => {
    const fake = new FakeAuth();
    const provider = create(fake);
    const url = await provider.beginAuthorization();
    await provider.finishAuthorization('code', url.searchParams.get('state')!);
    const client = new McpClient({
      transport: new StreamableHttpTransport({ url: SERVER, auth: provider, fetch: fake.fetch }),
    });
    await client.listTools();
    // The server stops accepting the current token (as after a rotation): the client's next request
    // gets 401, the provider refreshes, and the request is retried once with the new token.
    fake.tokens = 2;
    await client.listTools();
    const refreshes = fake.requests.filter(
      (r) =>
        r.url === `${AS}/token` &&
        new URLSearchParams(r.body).get('grant_type') === 'refresh_token',
    );
    assert.equal(refreshes.length, 1);
    assert.equal(await provider.token(), 'access-3');
  });

  it('validates its options', () => {
    const store = new MemoryTokenStore();
    for (const storageScope of ['', 'x'.repeat(257)]) {
      assert.throws(() => create(new FakeAuth(), { store, storageScope }), /storageScope/);
    }
    assert.throws(
      () =>
        new OAuthProvider({
          storageScope: 'account-a',
          serverUrl: 'http://remote.example',
          redirectUri: 'http://localhost/cb',
          store,
        }),
      /HTTPS/,
    );
    assert.throws(
      () =>
        new OAuthProvider({
          storageScope: 'account-a',
          serverUrl: SERVER,
          redirectUri: 'not a url',
          store,
        }),
      /redirectUri/,
    );
    assert.throws(
      () =>
        new OAuthProvider({
          storageScope: 'account-a',
          serverUrl: SERVER,
          redirectUri: 'https://app.example/cb#x',
          store,
        }),
      /fragment/,
    );
    assert.throws(
      () =>
        new OAuthProvider({
          storageScope: 'account-a',
          serverUrl: SERVER,
          redirectUri: 'https://app.example/cb',
          store,
          clientMetadataUrl: 'http://app.example/c.json',
        }),
      /HTTPS/,
    );
  });
});

it('enforces configurable token storage capacity and preserves values on cancellation', async () => {
  const store = new MemoryTokenStore({ maxEntries: 1 });
  await store.set('one', 'value');
  await assert.rejects(store.set('two', 'other'), RangeError);
  const stopped = AbortSignal.abort(new Error('cancel storage'));
  for (const operation of [
    () => store.get('one', stopped),
    () => store.set('one', 'changed', stopped),
    () => store.delete('one', stopped),
  ])
    await assert.rejects(operation(), (error) => error === stopped.reason);
  assert.equal(await store.get('one'), 'value');
});

it('passes the caller signal to OAuth storage reads and sign-out', async () => {
  const signals: (AbortSignal | undefined)[] = [];
  const provider = new OAuthProvider({
    serverUrl: SERVER,
    redirectUri: 'https://app.example/return',
    storageScope: 'test',
    store: {
      get: async (_key, signal) => {
        signals.push(signal);
        return undefined;
      },
      set: async () => {},
      delete: async (_key, signal) => {
        signals.push(signal);
      },
    },
  });
  const signal = new AbortController().signal;
  await provider.token(signal);
  await provider.signOut(signal);
  assert.deepEqual(signals, [signal, signal, signal]);
});

describe('OAuth request limits', () => {
  const options = {
    storageScope: 'account-a',
    serverUrl: SERVER,
    redirectUri: 'http://localhost:8765/callback',
  } as const;
  const hang = (): Promise<never> => new Promise<never>(() => undefined);

  it('refuses a metadata redirect to another host', async () => {
    const fake = new FakeAuth();
    const seen: string[] = [];
    const get: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      seen.push(`${url.href} ${init?.redirect ?? 'follow'}`);
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp')
        return new Response(null, {
          status: 302,
          headers: { location: 'https://attacker.example/metadata' },
        });
      return fake.fetch(input, init);
    };
    await assert.rejects(discoverAuthorization(SERVER, { fetch: get }), { code: 'redirect' });
    assert.deepEqual(seen, ['https://mcp.example/.well-known/oauth-protected-resource/mcp manual']);
  });

  it('times out a discovery request that never answers', async () => {
    const started = Date.now();
    await assert.rejects(
      discoverAuthorization(SERVER, { fetch: hang, requestTimeoutMs: 20 }),
      (error: unknown) => error instanceof OAuthError && error.code === 'timeout',
    );
    assert.ok(Date.now() - started < 2000);
    await assert.rejects(discoverAuthorization(SERVER, { requestTimeoutMs: 0 }), RangeError);
  });

  it('times out a metadata body that stalls', async () => {
    const get: typeof fetch = async () =>
      new Response(new ReadableStream({ pull: () => hang() }), {
        headers: { 'content-type': 'application/json' },
      });
    await assert.rejects(discoverAuthorization(SERVER, { fetch: get, requestTimeoutMs: 20 }), {
      code: 'timeout',
    });
  });

  it('times out a hung token request and frees the provider for the next call', async () => {
    const fake = new FakeAuth();
    const provider = new OAuthProvider({
      ...options,
      store: new MemoryTokenStore(),
      requestTimeoutMs: 20,
      fetch: async (input, init) =>
        String(input) === `${AS}/token` ? hang() : fake.fetch(input, init),
    });
    const state = (await provider.beginAuthorization()).searchParams.get('state')!;
    await assert.rejects(provider.finishAuthorization('code', state), { code: 'timeout' });
    assert.equal(await provider.token(), undefined);
    assert.throws(
      () => new OAuthProvider({ ...options, store: new MemoryTokenStore(), requestTimeoutMs: 0 }),
      RangeError,
    );
  });

  it('stops waiting for token store writes and deletions when cancelled', async () => {
    const fake = new FakeAuth();
    const backing = new MemoryTokenStore();
    const entered = { set: Promise.withResolvers<void>(), delete: Promise.withResolvers<void>() };
    const provider = new OAuthProvider({
      ...options,
      fetch: fake.fetch,
      store: {
        get: (key, signal) => backing.get(key, signal),
        set: () => {
          entered.set.resolve();
          return hang();
        },
        delete: () => {
          entered.delete.resolve();
          return hang();
        },
      },
    });
    for (const [kind, run] of [
      ['set', (signal: AbortSignal) => provider.beginAuthorization(undefined, signal)],
      ['delete', (signal: AbortSignal) => provider.signOut(signal)],
    ] as const) {
      const controller = new AbortController();
      const reason = new Error(`stop ${kind}`);
      const pending = run(controller.signal);
      await entered[kind].promise;
      controller.abort(reason);
      await assert.rejects(pending, (error) => error === reason);
    }
  });

  it('refuses an authorization server that does not advertise PKCE S256', async () => {
    for (const methods of [undefined, ['plain']]) {
      const fake = new FakeAuth();
      const provider = new OAuthProvider({
        ...options,
        store: new MemoryTokenStore(),
        fetch: async (input, init) => {
          const response = await fake.fetch(input, init);
          if (String(input) !== `${AS}/.well-known/oauth-authorization-server`) return response;
          const { code_challenge_methods_supported: _, ...rest } = await response.json();
          return Response.json(
            methods === undefined ? rest : { ...rest, code_challenge_methods_supported: methods },
          );
        },
      });
      await assert.rejects(provider.beginAuthorization(), { code: 'pkce_unsupported' });
      assert.equal(
        fake.requests.some((r) => r.url === `${AS}/register`),
        false,
      );
    }
  });
});

it('disposes the token store and refuses subsequent access', async () => {
  const store = new MemoryTokenStore();
  await store.set('account', 'token');
  await store[Symbol.asyncDispose]();
  store.close();
  await assert.rejects(store.get('account'), { code: 'closed' });
  await assert.rejects(store.set('account', 'replacement'), { code: 'closed' });
  await assert.rejects(store.delete('account'), { code: 'closed' });
});

it('honors cancellation from the mcp conformance runner', async () => {
  const cases = tokenStoreConformance(() => new MemoryTokenStore());
  const signal = AbortSignal.abort(new Error('stop probes'));
  await assert.rejects(cases[0]!.run(signal), (error) => error === signal.reason);
});
