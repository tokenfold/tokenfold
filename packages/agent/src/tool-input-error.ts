import { ValidationError, type ValidationIssue } from '@tokenfold/schema';

/** Built-in parse failure. Keep the original model-facing diagnostic separate from mutable Error fields. */
export class ToolInputError extends TypeError {
  readonly #diagnostic: string;

  constructor(tool: string, issues: readonly ValidationIssue[]) {
    const details = issues
      .slice(0, 5)
      .map((issue) => `${issue.path === '' ? 'input' : issue.path}: ${issue.message}`)
      .join('; ');
    const diagnostic = `Invalid input for ${tool}: ${details}.`;
    super(diagnostic, { cause: new ValidationError(issues) });
    this.#diagnostic = diagnostic;
  }

  static diagnostic(error: unknown, fallback: string): string {
    return typeof error === 'object' && error !== null && #diagnostic in error
      ? error.#diagnostic
      : fallback;
  }
}
