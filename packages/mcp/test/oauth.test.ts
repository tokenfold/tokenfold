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
  const create = (
    fake: FakeAuth,
    extra: Partial<ConstructorParameters<typeof OAuthProvider>[0]> = {},
  ) =>
    new OAuthProvider({
      serverUrl: SERVER,
      redirectUri: 'http://localhost:8765/callback',
      store: new MemoryTokenStore(),
      fetch: fake.fetch,
      ...extra,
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
    assert.throws(
      () =>
        new OAuthProvider({
          serverUrl: 'http://remote.example',
          redirectUri: 'http://localhost/cb',
          store,
        }),
      /HTTPS/,
    );
    assert.throws(
      () => new OAuthProvider({ serverUrl: SERVER, redirectUri: 'not a url', store }),
      /redirectUri/,
    );
    assert.throws(
      () =>
        new OAuthProvider({ serverUrl: SERVER, redirectUri: 'https://app.example/cb#x', store }),
      /fragment/,
    );
    assert.throws(
      () =>
        new OAuthProvider({
          serverUrl: SERVER,
          redirectUri: 'https://app.example/cb',
          store,
          clientMetadataUrl: 'http://app.example/c.json',
        }),
      /HTTPS/,
    );
  });
});
