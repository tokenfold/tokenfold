export {
  type AuthorizationInfo,
  type AuthorizationServerMetadata,
  discoverAuthorization,
  OAuthError,
  type ProtectedResourceMetadata,
  parseChallenge,
} from './oauth/discovery.ts';
export {
  MemoryTokenStore,
  OAuthProvider,
  type OAuthProviderOptions,
  type TokenStore,
} from './oauth/provider.ts';
