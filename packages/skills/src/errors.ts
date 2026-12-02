import { TokenfoldError } from '@tokenfold/util';

/**
 * A skill could not be used: unknown, tampered with, or refused. `code` says which, such as
 * `unknown_skill`, `digest_mismatch`, `untrusted_bundle` or `invalid_manifest`.
 */
export class SkillError extends TokenfoldError {}
