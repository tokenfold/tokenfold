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
