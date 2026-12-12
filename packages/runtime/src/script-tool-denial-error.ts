import { TokenfoldError } from '@tokenfold/util';

/** A policy denial whose message the host explicitly intends the script to see. */
export class ScriptToolDenialError extends TokenfoldError {
  constructor(reason: string, options?: ErrorOptions) {
    super('tool_denied', reason, options);
  }
}
