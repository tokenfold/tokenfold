import {
  base64Encode,
  type Clock,
  isJsonObject,
  type JsonObject,
  raceAbort,
  requireInteger,
  requireString,
  Semaphore,
} from '@tokenfold/util';
import type { AuthProvider } from '../auth.ts';
import { checkEndpoint } from '../transport.ts';
import { type AuthorizationInfo, discoverAuthorization, parseChallenge } from './discovery.ts';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RESPONSE_BYTES,
  type OAuthReply,
  parseJson,
  requestOAuth,
} from './http.ts';
import { OAuthError } from './oauth-error.ts';

import type { TokenStore } from './token-store.ts';

type RecordKind = 'tokens' | 'client' | 'pending';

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
  /** Stable account identifier within the store, supplied by the application. */
  readonly storageScope: string;
  readonly store: TokenStore;
  readonly fetch?: typeof fetch;
  readonly clock?: Clock;
  /** Maximum bytes per discovery, registration or token response. Defaults to 64 KiB. */
  readonly maxResponseBytes?: number;
  /** Maximum UTF-8 bytes per JSON record read from or written to the store. Defaults to 256 KiB. */
  readonly maxRecordBytes?: number;
  /**
   * Longest wait for each discovery, registration or token request, including reading its body.
   * Defaults to 30 seconds.
   */
  readonly requestTimeoutMs?: number;
}

interface Tokens {
  readonly access_token: string;
  readonly refresh_token?: string | undefined;
  readonly expires_at?: number | undefined;
  readonly scope?: string | undefined;
}

function hasTokens(value: unknown): value is Omit<Tokens, 'expires_at'> & JsonObject {
  return (
    isJsonObject(value) &&
    !('error' in value) &&
    typeof value.access_token === 'string' &&
    /^[A-Za-z0-9._~+/-]+=*$/.test(value.access_token) &&
    (value.token_type === undefined ||
      (typeof value.token_type === 'string' && value.token_type.toLowerCase() === 'bearer')) &&
    (value.refresh_token === undefined ||
      (typeof value.refresh_token === 'string' && value.refresh_token.length > 0)) &&
    (value.scope === undefined || typeof value.scope === 'string')
  );
}

interface Client {
  readonly client_id: string;
  readonly client_secret?: string;
  readonly token_endpoint_auth_method?: string;
}

interface Pending {
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly createdAt: number;
}

const PENDING_TTL_MS = 10 * 60 * 1000;
const EXPIRY_MARGIN_MS = 60 * 1000;

/**
 * OAuth 2.1 for an MCP server: discovery, dynamic client registration or a client metadata
 * document, authorization code with PKCE (S256), and refresh. `beginAuthorization` returns the URL
 * to send the person to; `finishAuthorization` takes the code and state the redirect brings back.
 * The host owns the redirect (a browser route, a deep link), so this works on every runtime.
 */
export class OAuthProvider implements AuthProvider {
  readonly #server: string;
  readonly #maxResponseBytes: number;
  readonly #maxRecordBytes: number;
  readonly #namespace: string;
  /** Longest wait for each request to the authorization server. */
  readonly requestTimeoutMs: number;

  get serverUrl(): URL {
    return new URL(this.#server);
  }
  readonly redirectUri: string;
  readonly #o: OAuthProviderOptions;
  readonly #fetch: typeof fetch;
  readonly #clock: Pick<Clock, 'now'>;
  readonly #operations = new Semaphore({ limit: 1 });
  // A cancelled caller may leave an adapter write in progress on one of these three records.
  readonly #records = {
    tokens: new Semaphore({ limit: 1 }),
    client: new Semaphore({ limit: 1 }),
    pending: new Semaphore({ limit: 1 }),
  };
  #info: AuthorizationInfo | undefined;
  #resourceMetadata: string | undefined;

  constructor(options: OAuthProviderOptions) {
    options = { ...options };
    this.#maxResponseBytes = requireInteger(
      options.maxResponseBytes ?? DEFAULT_RESPONSE_BYTES,
      'maxResponseBytes',
      { min: 1 },
    );
    this.requestTimeoutMs = requireInteger(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      'requestTimeoutMs',
      { min: 1 },
    );
    this.#maxRecordBytes = requireInteger(options.maxRecordBytes ?? 256 * 1024, 'maxRecordBytes', {
      min: 1,
    });
    this.#server = checkEndpoint(options.serverUrl, 'serverUrl').href;
    const redirect = URL.parse(options.redirectUri);
    if (!redirect) throw new TypeError('redirectUri is not a URL.');
    if (redirect.hash !== '') throw new TypeError('redirectUri may not have a fragment.');
    this.redirectUri = redirect.href;
    if (options.clientMetadataUrl !== undefined)
      checkEndpoint(options.clientMetadataUrl, 'clientMetadataUrl');
    if (
      typeof options.store?.get !== 'function' ||
      typeof options.store.set !== 'function' ||
      typeof options.store.delete !== 'function'
    )
      throw new TypeError('store must be a TokenStore.');
    this.#namespace = JSON.stringify([
      requireString(options.storageScope, 'storageScope', { maxLength: 256 }),
      this.#server,
      this.redirectUri,
      options.clientMetadataUrl ?? null,
    ]);
    this.#o = options;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#clock = options.clock ?? Date;
  }

  /** The access token, refreshed first when it is about to expire. `undefined` before authorization. */
  async token(signal?: AbortSignal): Promise<string | undefined> {
    return this.#operations.run(async () => {
      const tokens = await this.#tokens(signal);
      signal?.throwIfAborted();
      if (tokens === undefined) return undefined;
      if (tokens.expires_at !== undefined) {
        const now = this.#clock.now();
        if (!Number.isFinite(now)) return undefined;
        if (tokens.expires_at - EXPIRY_MARGIN_MS > now) return tokens.access_token;
        if (tokens.refresh_token === undefined)
          return tokens.expires_at > now ? tokens.access_token : undefined;
        const refreshed = await this.#refresh(tokens, signal).catch(() => {
          signal?.throwIfAborted();
          return undefined;
        });
        return refreshed?.access_token;
      }
      return tokens.access_token;
    }, signal);
  }

  /** On 401: refresh once if possible; otherwise the person must authorize again. */
  async onUnauthorized(response: Response, signal?: AbortSignal): Promise<boolean> {
    return this.#operations.run(async () => {
      const challenge = parseChallenge(response.headers.get('www-authenticate'));
      this.#resourceMetadata = challenge.resourceMetadata ?? this.#resourceMetadata;
      this.#info = undefined;
      try {
        const tokens = await this.#tokens(signal);
        signal?.throwIfAborted();
        if (tokens === undefined) return false;
        if (tokens.refresh_token === undefined) {
          await this.#forget('tokens', signal);
          return false;
        }
        await this.#refresh(tokens, signal);
        return true;
      } catch {
        signal?.throwIfAborted();
        return false;
      }
    }, signal);
  }

  /** Starts an authorization: returns the URL to send the person to. */
  async beginAuthorization(scope?: string, signal?: AbortSignal): Promise<URL> {
    return this.#operations.run(async () => {
      const info = await this.#discover(signal);
      // RFC 8414: a server that omits code_challenge_methods_supported may not support PKCE at all.
      const methods = info.metadata.code_challenge_methods_supported;
      if (methods === undefined || !methods.includes('S256')) {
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
      signal?.throwIfAborted();
      await this.#save('pending', pending, info, signal);
      const url = new URL(info.metadata.authorization_endpoint);
      const params = url.searchParams;
      params.set('response_type', 'code');
      params.set('client_id', client.client_id);
      params.set('redirect_uri', this.redirectUri);
      params.set('code_challenge', challenge);
      params.set('code_challenge_method', 'S256');
      params.set('state', state);
      const scopes = scope ?? this.#o.scope ?? info.scopesSupported.join(' ');
      if (scopes !== '') params.set('scope', scopes);
      if (info.resource !== undefined) params.set('resource', info.resource);
      return url;
    }, signal);
  }

  /** Completes an authorization with the code and state the redirect brought back. */
  async finishAuthorization(code: string, state: string, signal?: AbortSignal): Promise<void> {
    return this.#operations.run(async () => {
      const pending = await this.#stored('pending', signal);
      signal?.throwIfAborted();
      if (pending === undefined)
        throw new OAuthError('no_pending_authorization', 'No authorization is in progress.');
      if (
        typeof pending.state !== 'string' ||
        !/^[A-Za-z0-9_-]{32}$/.test(pending.state) ||
        typeof pending.verifier !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(pending.verifier) ||
        pending.redirectUri !== this.redirectUri ||
        typeof pending.createdAt !== 'number' ||
        !Number.isFinite(pending.createdAt)
      )
        throw new OAuthError('invalid_pending_authorization', 'Invalid pending authorization.');
      if (!sameText(pending.state, state))
        throw new OAuthError('state_mismatch', 'The authorization state does not match.');
      await this.#checkAge(pending.createdAt, signal);
      if (typeof code !== 'string' || code === '' || code.length > 4096)
        throw new OAuthError('invalid_code', 'The authorization code is invalid.');
      const info = await this.#discover(signal, pending);
      if (pending.issuer !== info.authorizationServer)
        throw new OAuthError(
          'issuer_changed',
          'The authorization server changed. Start authorization again.',
        );
      const client = await this.#client(info, signal);
      signal?.throwIfAborted();
      await this.#checkAge(pending.createdAt, signal);
      const params = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: pending.verifier,
        redirect_uri: pending.redirectUri,
      });
      await this.#tokenRequest(info, client, params, undefined, signal);
      await this.#forget('pending', signal);
    }, signal);
  }

  /** Forgets the tokens (sign out). The client registration is kept. */
  async signOut(signal?: AbortSignal): Promise<void> {
    return this.#operations.run(async () => {
      try {
        await this.#forget('tokens', signal);
      } finally {
        await this.#forget('pending', signal);
      }
    }, signal);
  }

  async #discover(signal?: AbortSignal, stored?: JsonObject): Promise<AuthorizationInfo> {
    if (!this.#info && typeof stored?.resourceMetadata === 'string')
      this.#resourceMetadata ??= stored.resourceMetadata;
    this.#info ??= await discoverAuthorization(this.#server, {
      fetch: this.#fetch,
      signal,
      resourceMetadataUrl: this.#resourceMetadata,
      maxResponseBytes: this.#maxResponseBytes,
      requestTimeoutMs: this.requestTimeoutMs,
    });
    return this.#info;
  }

  async #tokens(signal?: AbortSignal): Promise<Tokens | undefined> {
    const value = await this.#stored('tokens', signal);
    if (!hasTokens(value) || (value.expires_at !== undefined && !Number.isFinite(value.expires_at)))
      return undefined;
    const info = await this.#discover(signal, value);
    signal?.throwIfAborted();
    if (value.issuer === info.authorizationServer) return value;
    await this.#forget('tokens', signal);
    return undefined;
  }

  async #checkAge(createdAt: number, signal?: AbortSignal): Promise<void> {
    const age = this.#clock.now() - createdAt;
    if (!(age >= 0 && age < PENDING_TTL_MS)) {
      await this.#forget('pending', signal);
      throw new OAuthError(
        'authorization_expired',
        'The authorization took too long; start again.',
      );
    }
  }

  #key(record: string): string {
    return `${this.#namespace}/${record}`;
  }

  #save(
    key: RecordKind,
    value: Client | Tokens | Pending,
    info: AuthorizationInfo,
    signal?: AbortSignal,
  ): Promise<void> {
    const raw = JSON.stringify({
      ...value,
      issuer: info.authorizationServer,
      resourceMetadata: this.#resourceMetadata,
    });
    this.#checkRecord(raw);
    return this.#store(key, true, (store) => store.set(this.#key(key), raw, signal), signal);
  }

  #forget(key: RecordKind, signal?: AbortSignal): Promise<void> {
    return this.#store(key, true, (store) => store.delete(this.#key(key), signal), signal);
  }

  async #store<T>(
    key: RecordKind,
    mutates: boolean,
    operation: (store: TokenStore) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const lock = this.#records[key];
    const timeout = lock.running ? AbortSignal.timeout(this.requestTimeoutMs) : undefined;
    const waiting = timeout && signal ? AbortSignal.any([signal, timeout]) : (timeout ?? signal);
    const pending = lock.run(() => {
      const work = operation(this.#o.store);
      // A late read cannot change storage. Writes retain the slot until the adapter settles.
      return !mutates && signal ? raceAbort(work, signal) : work;
    }, waiting);
    try {
      const result = await (signal ? raceAbort(pending, signal) : pending);
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (timeout?.aborted && error === timeout.reason)
        throw new OAuthError('timeout', 'An earlier OAuth store operation has not settled.', {
          cause: error,
        });
      throw error;
    }
  }

  #checkRecord(raw: string): void {
    const max = this.#maxRecordBytes;
    if (raw.length > max || (raw.length * 3 > max && new TextEncoder().encode(raw).length > max))
      throw new OAuthError('record_too_large', 'The stored OAuth record exceeds maxRecordBytes.');
  }

  async #stored(key: RecordKind, signal?: AbortSignal): Promise<JsonObject | undefined> {
    const raw = await this.#store(key, false, (store) => store.get(this.#key(key), signal), signal);
    if (typeof raw !== 'string') return undefined;
    this.#checkRecord(raw);
    const value = parseJson(raw);
    return isJsonObject(value) ? value : undefined;
  }

  async #client(info: AuthorizationInfo, signal?: AbortSignal): Promise<Client> {
    const metadataUrl = this.#o.clientMetadataUrl;
    if (metadataUrl !== undefined && info.metadata.client_id_metadata_document_supported === true) {
      return { client_id: metadataUrl };
    }
    const stored = await this.#stored('client', signal);
    if (
      stored?.issuer === info.authorizationServer &&
      typeof stored.client_id === 'string' &&
      (stored.client_secret === undefined || typeof stored.client_secret === 'string') &&
      (stored.token_endpoint_auth_method === undefined ||
        typeof stored.token_endpoint_auth_method === 'string')
    )
      return stored as unknown as Client;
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
    const reply = await this.#post(
      endpoint,
      'application/json',
      JSON.stringify({
        client_name: this.#o.clientName ?? 'tokenfold',
        redirect_uris: [this.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        application_type: native ? 'native' : 'web',
      }),
      signal,
    );
    const { value } = reply;
    if (
      !reply.ok ||
      !isJsonObject(value) ||
      typeof value.client_id !== 'string' ||
      (value.token_endpoint_auth_method !== undefined &&
        typeof value.token_endpoint_auth_method !== 'string')
    ) {
      throw new OAuthError(
        'registration_failed',
        `Client registration failed (HTTP ${reply.status}).`,
      );
    }
    const client: Client = {
      client_id: value.client_id,
      ...(typeof value.token_endpoint_auth_method === 'string'
        ? { token_endpoint_auth_method: value.token_endpoint_auth_method }
        : {}),
      ...(typeof value.client_secret === 'string' ? { client_secret: value.client_secret } : {}),
    };
    signal?.throwIfAborted();
    await this.#save('client', client, info, signal);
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
    let authorization: string | undefined;
    const supported = info.metadata.token_endpoint_auth_methods_supported;
    const registered = client.token_endpoint_auth_method;
    const allows = (method: string): boolean =>
      (registered === undefined || registered === method) &&
      (supported === undefined || supported.includes(method));
    if (client.client_secret !== undefined && allows('client_secret_basic')) {
      const pair = `${formComponent(client.client_id)}:${formComponent(client.client_secret)}`;
      authorization = `Basic ${btoa(pair)}`;
    } else if (client.client_secret !== undefined && allows('client_secret_post')) {
      params.set('client_id', client.client_id);
      params.set('client_secret', client.client_secret);
    } else if (allows('none')) {
      params.set('client_id', client.client_id);
    } else {
      throw new OAuthError(
        'unsupported_client_auth',
        'No compatible token endpoint authentication method.',
      );
    }
    const reply = await this.#post(
      info.metadata.token_endpoint,
      'application/x-www-form-urlencoded',
      params.toString(),
      signal,
      authorization,
    );
    const { value } = reply;
    if (
      isJsonObject(value) &&
      typeof value.error === 'string' &&
      [
        'invalid_request',
        'invalid_client',
        'invalid_grant',
        'unauthorized_client',
        'unsupported_grant_type',
        'invalid_scope',
        'invalid_target',
      ].includes(value.error)
    ) {
      if (previousRefresh !== undefined && reply.status === 400 && value.error === 'invalid_grant')
        await this.#forget('tokens', signal);
      // The error code is the server's standard vocabulary; its description could echo input, so it is left out.
      throw new OAuthError('token_error', `The token request failed: ${value.error}.`);
    }
    if (!reply.ok || !hasTokens(value)) {
      throw new OAuthError('token_error', `The token request failed (HTTP ${reply.status}).`);
    }
    let expiresAt: number | undefined;
    if (value.expires_in !== undefined) {
      expiresAt =
        typeof value.expires_in === 'number' && value.expires_in > 0
          ? this.#clock.now() + value.expires_in * 1000
          : NaN;
      if (!Number.isFinite(expiresAt))
        throw new OAuthError('token_error', 'The token response has an invalid lifetime.');
    }
    const tokens: Tokens = {
      access_token: value.access_token,
      refresh_token: value.refresh_token ?? previousRefresh,
      expires_at: expiresAt,
      scope: value.scope,
    };
    await this.#save('tokens', tokens, info, signal);
    return tokens;
  }

  #post(
    url: string,
    contentType: string,
    body: string,
    signal?: AbortSignal,
    authorization?: string,
  ): Promise<OAuthReply> {
    const headers: Record<string, string> = {
      'content-type': contentType,
      accept: 'application/json',
    };
    if (authorization !== undefined) headers.authorization = authorization;
    return requestOAuth(
      this.#fetch,
      url,
      { method: 'POST', headers, body },
      {
        signal,
        timeoutMs: this.requestTimeoutMs,
        maxBytes: this.#maxResponseBytes,
        readFailures: true,
      },
    );
  }
}

/** Encode one form value. The empty field name contributes just the leading equals sign. */
function formComponent(value: string): string {
  return new URLSearchParams({ '': value }).toString().slice(1);
}

/** Compares two strings in time that does not depend on where they differ. */
function sameText(a: string, b: string): boolean {
  if (typeof b !== 'string' || a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
