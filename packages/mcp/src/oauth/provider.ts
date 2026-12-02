import { base64Encode, type Clock, isJsonObject, SystemClock } from '@tokenfold/util';
import type { AuthProvider } from '../auth.ts';
import { checkEndpoint, isRedirect } from '../transport.ts';
import {
  type AuthorizationInfo,
  discoverAuthorization,
  OAuthError,
  parseChallenge,
} from './discovery.ts';

/** Where an OAuth client keeps its tokens, client registration and pending authorization. */
export interface TokenStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** A `TokenStore` in memory. Tokens are lost when the process ends. */
export class MemoryTokenStore implements TokenStore {
  readonly #values = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.#values.get(key);
  }

  async set(key: string, value: string): Promise<void> {
    if (this.#values.size >= 1000 && !this.#values.has(key))
      throw new RangeError('The token store is full.');
    this.#values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.#values.delete(key);
  }
}

export interface OAuthProviderOptions {
  /** The MCP server the tokens are for. */
  readonly serverUrl: string | URL;
  /** Where the authorization server sends the person back with a code. */
  readonly redirectUri: string;
  /**
   * An HTTPS URL of a client ID metadata document, used as the client id when the authorization
   * server supports it. Otherwise the client registers dynamically (RFC 7591).
   */
  readonly clientMetadataUrl?: string;
  /** The name shown to the person when registering dynamically. Defaults to `tokenfold`. */
  readonly clientName?: string;
  /** Scopes to ask for. Defaults to what the server advertises. */
  readonly scope?: string;
  readonly store: TokenStore;
  readonly fetch?: typeof fetch;
  readonly clock?: Clock;
}

interface Tokens {
  readonly access_token: string;
  readonly refresh_token?: string;
  readonly expires_at?: number;
  readonly scope?: string;
}

interface Client {
  readonly client_id: string;
  readonly client_secret?: string;
}

interface Pending {
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly createdAt: number;
}

const KEYS = { tokens: 'tokens', client: 'client', pending: 'pending' } as const;
const PENDING_TTL_MS = 10 * 60 * 1000;
const EXPIRY_MARGIN_MS = 60 * 1000;
const MAX_TOKEN_RESPONSE = 64 * 1024;

/**
 * OAuth 2.1 for an MCP server: discovery, dynamic client registration or a client metadata
 * document, authorization code with PKCE (S256), and refresh. `beginAuthorization` returns the URL
 * to send the person to; `finishAuthorization` takes the code and state the redirect brings back.
 * The host owns the redirect (a browser route, a deep link), so this works on every runtime.
 */
export class OAuthProvider implements AuthProvider {
  readonly serverUrl: URL;
  readonly redirectUri: string;
  readonly #o: OAuthProviderOptions;
  readonly #fetch: typeof fetch;
  readonly #clock: Clock;
  #info: AuthorizationInfo | undefined;
  #resourceMetadata: string | undefined;

  constructor(options: OAuthProviderOptions) {
    this.serverUrl = checkEndpoint(options.serverUrl, 'serverUrl');
    let redirect: URL;
    try {
      redirect = new URL(options.redirectUri);
    } catch {
      throw new TypeError('redirectUri is not a URL.');
    }
    if (redirect.hash !== '') throw new TypeError('redirectUri may not have a fragment.');
    this.redirectUri = redirect.href;
    if (options.clientMetadataUrl !== undefined)
      checkEndpoint(options.clientMetadataUrl, 'clientMetadataUrl');
    if (typeof options.store?.get !== 'function')
      throw new TypeError('store must be a TokenStore.');
    this.#o = options;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#clock = options.clock ?? new SystemClock();
  }

  /** The access token, refreshed first when it is about to expire. `undefined` before authorization. */
  async token(signal?: AbortSignal): Promise<string | undefined> {
    const tokens = await this.#tokens();
    if (tokens === undefined) return undefined;
    if (
      tokens.expires_at !== undefined &&
      tokens.expires_at - EXPIRY_MARGIN_MS <= this.#clock.now()
    ) {
      if (tokens.refresh_token === undefined) return undefined;
      const refreshed = await this.#refresh(tokens, signal).catch(() => undefined);
      return refreshed?.access_token;
    }
    return tokens.access_token;
  }

  /** On 401: refresh once if possible; otherwise the person must authorize again. */
  async onUnauthorized(response: Response, signal?: AbortSignal): Promise<boolean> {
    const challenge = parseChallenge(response.headers.get('www-authenticate'));
    if (
      challenge.resourceMetadata !== undefined &&
      challenge.resourceMetadata !== this.#resourceMetadata
    ) {
      this.#resourceMetadata = challenge.resourceMetadata;
      this.#info = undefined;
    }
    const tokens = await this.#tokens();
    if (tokens?.refresh_token === undefined) {
      await this.#o.store.delete(KEYS.tokens);
      return false;
    }
    try {
      await this.#refresh(tokens, signal);
      return true;
    } catch {
      await this.#o.store.delete(KEYS.tokens);
      return false;
    }
  }

  /** Starts an authorization: returns the URL to send the person to. */
  async beginAuthorization(scope?: string, signal?: AbortSignal): Promise<URL> {
    const info = await this.#discover(signal);
    const methods = info.metadata.code_challenge_methods_supported;
    if (methods !== undefined && !methods.includes('S256')) {
      throw new OAuthError(
        'pkce_unsupported',
        'The authorization server does not support PKCE S256.',
      );
    }
    const client = await this.#client(info, signal);
    const verifier = base64Encode(crypto.getRandomValues(new Uint8Array(32)), { url: true });
    const challenge = base64Encode(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
      {
        url: true,
      },
    );
    const state = base64Encode(crypto.getRandomValues(new Uint8Array(24)), { url: true });
    const pending: Pending = {
      state,
      verifier,
      redirectUri: this.redirectUri,
      createdAt: this.#clock.now(),
    };
    await this.#o.store.set(KEYS.pending, JSON.stringify(pending));
    const url = new URL(info.metadata.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', client.client_id);
    url.searchParams.set('redirect_uri', this.redirectUri);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', state);
    const scopes =
      scope ??
      this.#o.scope ??
      (info.scopesSupported.length > 0 ? info.scopesSupported.join(' ') : undefined);
    if (scopes !== undefined && scopes !== '') url.searchParams.set('scope', scopes);
    if (info.resource !== undefined) url.searchParams.set('resource', info.resource);
    return url;
  }

  /** Completes an authorization with the code and state the redirect brought back. */
  async finishAuthorization(code: string, state: string, signal?: AbortSignal): Promise<void> {
    const raw = await this.#o.store.get(KEYS.pending);
    const pending = raw === undefined ? undefined : (JSON.parse(raw) as Pending);
    if (pending === undefined)
      throw new OAuthError('no_pending_authorization', 'No authorization is in progress.');
    if (!sameText(pending.state, state))
      throw new OAuthError('state_mismatch', 'The authorization state does not match.');
    if (this.#clock.now() - pending.createdAt > PENDING_TTL_MS) {
      await this.#o.store.delete(KEYS.pending);
      throw new OAuthError(
        'authorization_expired',
        'The authorization took too long; start again.',
      );
    }
    if (typeof code !== 'string' || code === '' || code.length > 4096)
      throw new OAuthError('invalid_code', 'The authorization code is invalid.');
    const info = await this.#discover(signal);
    const client = await this.#client(info, signal);
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: pending.verifier,
      redirect_uri: pending.redirectUri,
    });
    await this.#tokenRequest(info, client, params, undefined, signal);
    await this.#o.store.delete(KEYS.pending);
  }

  /** Forgets the tokens (sign out). The client registration is kept. */
  async signOut(): Promise<void> {
    await this.#o.store.delete(KEYS.tokens);
    await this.#o.store.delete(KEYS.pending);
  }

  async #discover(signal?: AbortSignal): Promise<AuthorizationInfo> {
    this.#info ??= await discoverAuthorization(this.serverUrl, {
      fetch: this.#fetch,
      ...(signal === undefined ? {} : { signal }),
      ...(this.#resourceMetadata === undefined
        ? {}
        : { resourceMetadataUrl: this.#resourceMetadata }),
    });
    return this.#info;
  }

  async #tokens(): Promise<Tokens | undefined> {
    const raw = await this.#o.store.get(KEYS.tokens);
    if (raw === undefined) return undefined;
    try {
      const value: unknown = JSON.parse(raw);
      return isJsonObject(value) && typeof value.access_token === 'string'
        ? (value as unknown as Tokens)
        : undefined;
    } catch {
      return undefined;
    }
  }

  async #client(info: AuthorizationInfo, signal?: AbortSignal): Promise<Client> {
    const metadataUrl = this.#o.clientMetadataUrl;
    if (metadataUrl !== undefined && info.metadata.client_id_metadata_document_supported === true) {
      return { client_id: metadataUrl };
    }
    const stored = await this.#o.store.get(KEYS.client);
    if (stored !== undefined) {
      const value: unknown = JSON.parse(stored);
      if (isJsonObject(value) && typeof value.client_id === 'string')
        return value as unknown as Client;
    }
    const endpoint = info.metadata.registration_endpoint;
    if (endpoint === undefined) {
      throw new OAuthError(
        'registration_unsupported',
        'The authorization server supports neither registration nor client metadata documents.',
      );
    }
    const redirect = new URL(this.redirectUri);
    const native =
      (redirect.protocol !== 'https:' && redirect.protocol !== 'http:') ||
      ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname);
    const response = await this.#send(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_name: this.#o.clientName ?? 'tokenfold',
        redirect_uris: [this.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        application_type: native ? 'native' : 'web',
      }),
      ...(signal === undefined ? {} : { signal }),
    });
    const value = await readJson(response);
    if (!response.ok || !isJsonObject(value) || typeof value.client_id !== 'string') {
      throw new OAuthError(
        'registration_failed',
        `Client registration failed (HTTP ${response.status}).`,
      );
    }
    const client: Client = {
      client_id: value.client_id,
      ...(typeof value.client_secret === 'string' ? { client_secret: value.client_secret } : {}),
    };
    await this.#o.store.set(KEYS.client, JSON.stringify(client));
    return client;
  }

  async #refresh(tokens: Tokens, signal?: AbortSignal): Promise<Tokens> {
    const info = await this.#discover(signal);
    const client = await this.#client(info, signal);
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token ?? '',
    });
    return this.#tokenRequest(info, client, params, tokens.refresh_token, signal);
  }

  async #tokenRequest(
    info: AuthorizationInfo,
    client: Client,
    params: URLSearchParams,
    previousRefresh: string | undefined,
    signal?: AbortSignal,
  ): Promise<Tokens> {
    if (info.resource !== undefined) params.set('resource', info.resource);
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    const methods = info.metadata.token_endpoint_auth_methods_supported ?? [];
    if (
      client.client_secret !== undefined &&
      (methods.length === 0 || methods.includes('client_secret_basic'))
    ) {
      const pair = `${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`;
      headers.authorization = `Basic ${base64Encode(new TextEncoder().encode(pair))}`;
    } else {
      params.set('client_id', client.client_id);
      if (client.client_secret !== undefined) params.set('client_secret', client.client_secret);
    }
    const response = await this.#send(info.metadata.token_endpoint, {
      method: 'POST',
      headers,
      body: params.toString(),
      ...(signal === undefined ? {} : { signal }),
    });
    const value = await readJson(response);
    if (isJsonObject(value) && typeof value.error === 'string') {
      // The error code is the server's standard vocabulary; its description could echo input, so it is left out.
      throw new OAuthError(
        'token_error',
        `The token request failed: ${value.error.replace(/[^a-z_]/g, '').slice(0, 64)}.`,
      );
    }
    if (!response.ok || !isJsonObject(value) || typeof value.access_token !== 'string') {
      throw new OAuthError('token_error', `The token request failed (HTTP ${response.status}).`);
    }
    const expiresIn =
      typeof value.expires_in === 'number' && value.expires_in > 0 ? value.expires_in : undefined;
    const refresh = typeof value.refresh_token === 'string' ? value.refresh_token : previousRefresh;
    const tokens: Tokens = {
      access_token: value.access_token,
      ...(refresh === undefined ? {} : { refresh_token: refresh }),
      ...(expiresIn === undefined ? {} : { expires_at: this.#clock.now() + expiresIn * 1000 }),
      ...(typeof value.scope === 'string' ? { scope: value.scope } : {}),
    };
    await this.#o.store.set(KEYS.tokens, JSON.stringify(tokens));
    return tokens;
  }

  async #send(url: string, init: RequestInit): Promise<Response> {
    checkEndpoint(url, 'OAuth endpoint');
    let response: Response;
    try {
      // Registration and token requests carry the client secret, codes and refresh tokens, so a
      // redirect is refused rather than followed to wherever it points. `manual` rather than
      // `error`, which Cloudflare Workers does not accept.
      response = await this.#fetch(url, { ...init, redirect: 'manual' });
    } catch (cause) {
      init.signal?.throwIfAborted();
      throw new OAuthError('network', 'The authorization server could not be reached.', { cause });
    }
    if (isRedirect(response)) {
      await response.body?.cancel().catch(() => undefined);
      throw new OAuthError('redirect', 'The authorization server answered with a redirect.');
    }
    return response;
  }
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length > MAX_TOKEN_RESPONSE) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Compares two strings in time that does not depend on where they differ. */
function sameText(a: string, b: string): boolean {
  if (typeof b !== 'string' || a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
