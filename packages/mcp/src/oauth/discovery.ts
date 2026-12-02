import { isJsonObject, TokenfoldError } from '@tokenfold/util';
import { checkEndpoint } from '../transport.ts';

/** An OAuth failure. The message never carries a token, a secret or a response body. */
export class OAuthError extends TokenfoldError {}

/** RFC 9728 protected resource metadata. */
export interface ProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers?: readonly string[];
  readonly scopes_supported?: readonly string[];
}

/** RFC 8414 authorization server metadata, the fields this client uses. */
export interface AuthorizationServerMetadata {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly registration_endpoint?: string;
  readonly scopes_supported?: readonly string[];
  readonly response_types_supported?: readonly string[];
  readonly code_challenge_methods_supported?: readonly string[];
  readonly token_endpoint_auth_methods_supported?: readonly string[];
  readonly client_id_metadata_document_supported?: boolean;
}

/** Where to authorize for an MCP server. */
export interface AuthorizationInfo {
  /** The protected resource the token is for (sent as `resource`, RFC 8707), when the server names one. */
  readonly resource: string | undefined;
  readonly scopesSupported: readonly string[];
  readonly authorizationServer: string;
  readonly metadata: AuthorizationServerMetadata;
}

const MAX_METADATA_BYTES = 64 * 1024;

/**
 * Finds the authorization server for an MCP server: its protected resource metadata (RFC 9728) at
 * `/.well-known/oauth-protected-resource`, then that server's metadata (RFC 8414, or OpenID
 * discovery). The issuer must match the server it was fetched for, and every endpoint must be HTTPS.
 */
export async function discoverAuthorization(
  serverUrl: string | URL,
  options: { fetch?: typeof fetch; signal?: AbortSignal; resourceMetadataUrl?: string | URL } = {},
): Promise<AuthorizationInfo> {
  const server = checkEndpoint(serverUrl, 'serverUrl');
  const get = options.fetch ?? ((input, init) => fetch(input, init));
  const path = server.pathname === '/' ? '' : server.pathname.replace(/\/$/, '');
  const resourceCandidates =
    options.resourceMetadataUrl !== undefined
      ? [checkEndpoint(options.resourceMetadataUrl, 'resourceMetadataUrl')]
      : [
          new URL(`/.well-known/oauth-protected-resource${path}`, server.origin),
          ...(path === '' ? [] : [new URL('/.well-known/oauth-protected-resource', server.origin)]),
        ];
  let resource: ProtectedResourceMetadata | undefined;
  for (const url of resourceCandidates) {
    const value = await fetchJson(get, url, options.signal);
    if (value === undefined) continue;
    if (!isJsonObject(value) || typeof value.resource !== 'string') {
      throw new OAuthError('invalid_metadata', 'The protected resource metadata is malformed.');
    }
    resource = value as unknown as ProtectedResourceMetadata;
    break;
  }
  if (resource !== undefined) checkResource(server, resource.resource);
  const issuer = resource?.authorization_servers?.[0] ?? server.origin;
  const metadata = await discoverServerMetadata(issuer, get, options.signal);
  return {
    resource: resource?.resource,
    scopesSupported: [...(resource?.scopes_supported ?? metadata.scopes_supported ?? [])],
    authorizationServer: issuer,
    metadata,
  };
}

async function discoverServerMetadata(
  issuer: string,
  get: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<AuthorizationServerMetadata> {
  const base = checkEndpoint(issuer, 'authorization server');
  const path = base.pathname === '/' ? '' : base.pathname.replace(/\/$/, '');
  const candidates = [
    new URL(`/.well-known/oauth-authorization-server${path}`, base.origin),
    new URL(`/.well-known/openid-configuration${path}`, base.origin),
    ...(path === '' ? [] : [new URL(`${path}/.well-known/openid-configuration`, base.origin)]),
  ];
  for (const url of candidates) {
    const value = await fetchJson(get, url, signal);
    if (value === undefined) continue;
    if (
      !isJsonObject(value) ||
      typeof value.issuer !== 'string' ||
      typeof value.authorization_endpoint !== 'string' ||
      typeof value.token_endpoint !== 'string'
    ) {
      throw new OAuthError('invalid_metadata', 'The authorization server metadata is malformed.');
    }
    const trim = (s: string): string => s.replace(/\/$/, '');
    if (trim(value.issuer) !== trim(issuer)) {
      throw new OAuthError(
        'issuer_mismatch',
        'The authorization server metadata names a different issuer.',
      );
    }
    checkEndpoint(value.authorization_endpoint, 'authorization_endpoint');
    checkEndpoint(value.token_endpoint, 'token_endpoint');
    if (typeof value.registration_endpoint === 'string')
      checkEndpoint(value.registration_endpoint, 'registration_endpoint');
    return value as unknown as AuthorizationServerMetadata;
  }
  throw new OAuthError('no_metadata', 'The authorization server publishes no metadata.');
}

/** The protected resource must be the MCP server or a path above it on the same origin. */
function checkResource(server: URL, resource: string): void {
  let configured: URL;
  try {
    configured = new URL(resource);
  } catch {
    throw new OAuthError('resource_mismatch', 'The protected resource is not a URL.');
  }
  const withSlash = (p: string): string => (p.endsWith('/') ? p : `${p}/`);
  if (
    configured.origin !== server.origin ||
    !withSlash(server.pathname).startsWith(withSlash(configured.pathname))
  ) {
    throw new OAuthError(
      'resource_mismatch',
      'The protected resource metadata names a different server.',
    );
  }
}

/** JSON from a metadata URL; `undefined` when it is not there (4xx, 502). */
async function fetchJson(
  get: typeof fetch,
  url: URL,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  let response: Response;
  try {
    response = await get(url, {
      headers: { accept: 'application/json' },
      ...(signal ? { signal } : {}),
    });
  } catch (cause) {
    signal?.throwIfAborted();
    throw new OAuthError('network', 'The authorization metadata could not be fetched.', { cause });
  }
  if ((response.status >= 400 && response.status < 500) || response.status === 502) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new OAuthError(
      'metadata_unavailable',
      `Authorization metadata answered HTTP ${response.status}.`,
    );
  }
  const text = await response.text();
  if (text.length > MAX_METADATA_BYTES)
    throw new OAuthError('invalid_metadata', 'The metadata document is too large.');
  try {
    return JSON.parse(text);
  } catch {
    throw new OAuthError('invalid_metadata', 'The metadata document is not JSON.');
  }
}

/** The parameters of a `WWW-Authenticate: Bearer` challenge. */
export function parseChallenge(header: string | null): {
  resourceMetadata?: string;
  scope?: string;
  error?: string;
} {
  if (header === null || !/^\s*bearer\b/i.test(header)) return {};
  const field = (name: string): string | undefined => {
    const match = new RegExp(`(?:^|[,\\s])${name}=(?:"([^"]*)"|([^\\s,]+))`, 'i').exec(header);
    return match?.[1] || match?.[2] || undefined;
  };
  const resourceMetadata = field('resource_metadata');
  const scope = field('scope');
  const error = field('error');
  return {
    ...(resourceMetadata === undefined ? {} : { resourceMetadata }),
    ...(scope === undefined ? {} : { scope }),
    ...(error === undefined ? {} : { error }),
  };
}
