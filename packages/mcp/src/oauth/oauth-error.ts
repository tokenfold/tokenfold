import { TokenfoldError } from '@tokenfold/util';

/** An OAuth failure. The message never carries a token, a secret or a response body. */
export class OAuthError extends TokenfoldError {}
