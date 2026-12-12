import type { ToolCall } from '@tokenfold/agent';
import type { PolicyDecision, Principal, ToolPolicy } from './policy.ts';

/** Allows every call. */
export class AllowAllPolicy implements ToolPolicy {
  async decide(
    _call?: ToolCall,
    _principal?: Principal,
    signal?: AbortSignal,
  ): Promise<PolicyDecision> {
    signal?.throwIfAborted();
    return { allow: true };
  }
}
