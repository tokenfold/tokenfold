/**
 * Root of every error tokenfold throws on purpose. `code` is a stable, machine-readable string such
 * as `queue_full` or `invalid_json`; `message` is for people and may change between versions.
 * Messages never contain secrets, tokens or response bodies.
 */
export class TokenfoldError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}
