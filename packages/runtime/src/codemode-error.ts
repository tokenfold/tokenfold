import { TokenfoldError } from '@tokenfold/util';

/**
 * A code-mode run or one of its tool calls failed. `code` says why: `script_timeout`,
 * `too_many_calls`, `run_stopping`, `unknown_tool`, `invalid_input`, `approval_failed` or
 * `tool_failed`. Engines show a script only `ScriptToolDenialError` messages; other host errors
 * reach it as a generic failure.
 */
export class CodemodeError extends TokenfoldError {}
