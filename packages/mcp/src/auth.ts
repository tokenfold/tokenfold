/** Supplies the bearer token for MCP requests. `OAuthProvider` in `@tokenfold/mcp/oauth` implements it. */
export interface AuthProvider {
  /** The current access token, or `undefined` to send none. */
  token(signal?: AbortSignal): Promise<string | undefined>;
  /**
   * Called when the server answers 401. Return `true` after obtaining a new token (a refresh) to
   * retry the request once; `false` to fail it.
   */
  onUnauthorized?(response: Response, signal?: AbortSignal): Promise<boolean>;
}

/** A fixed bearer token, such as an API key the server issued. */
export class StaticTokenAuth implements AuthProvider {
  readonly #token: string;

  constructor(token: string) {
    if (typeof token !== 'string' || token.trim() === '' || /[\r\n]/.test(token)) {
      throw new TypeError('token must be a non-empty single-line string.');
    }
    this.#token = token;
  }

  async token(): Promise<string> {
    return this.#token;
  }
}
