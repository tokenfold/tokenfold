import type { ToolCall } from '@tokenfold/agent';
import type { JsonObject } from '@tokenfold/util';

/** Who a run acts for. Set by the application's authentication, never by the model. */
export interface Principal {
  readonly subject?: string;
  readonly onBehalfOf?: string;
  readonly tenant?: string;
}

/** What to ask a person before a call runs. */
export interface ApprovalPrompt {
  readonly prompt: string;
  readonly payload?: JsonObject;
  readonly decisionId?: string;
}

/** A policy's answer for one call. */
export type PolicyDecision =
  | { readonly allow: true; readonly decisionId?: string }
  | {
      readonly allow: false;
      readonly reason: string;
      readonly reasonCode?: string;
      readonly decisionId?: string;
      readonly stop?: boolean;
    }
  | { readonly ask: ApprovalPrompt }
  | { readonly rewrite: JsonObject; readonly decisionId?: string };

/** Decides what happens to a call. `@tokenfold/policy` provides a rules engine that satisfies this. */
export interface ToolPolicy {
  decide(
    call: ToolCall,
    principal: Principal | undefined,
    signal: AbortSignal,
  ): Promise<PolicyDecision>;
}

/** A person's answer to an approval prompt. */
export type ApprovalAnswer =
  | {
      readonly approved: true;
      /** Edited input to run instead. */
      readonly input?: JsonObject;
      /** `once` (default) approves this call; `{ ttlMs }` approves the same tool for this principal for a while. */
      readonly grant?: 'once' | { readonly ttlMs: number };
    }
  | { readonly approved: false; readonly reason?: string; readonly stop?: boolean };

/** Asks a person to approve a call. */
export interface Approver {
  approve(call: ToolCall, prompt: ApprovalPrompt, signal: AbortSignal): Promise<ApprovalAnswer>;
}
