import { TokenfoldError } from '@tokenfold/util';

/**
 * A workspace operation failed. `code` says why: `invalid_path`, `not_found`, `not_a_file`,
 * `conflict` (the expected version did not match), `too_large`, `full` or `exists`.
 */
export class WorkspaceError extends TokenfoldError {
  readonly path: string;

  constructor(code: string, path: string, message: string, options?: ErrorOptions) {
    super(code, message, options);
    this.path = path;
  }
}
