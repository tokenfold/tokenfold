import type { ApprovalOutcome, ApprovalRequest, PolicyApprover } from './types.ts';

/** Declines every request. The safe default where no person is available to approve. */
export class DenyAllApprover implements PolicyApprover {
  async approve(_request?: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome> {
    signal?.throwIfAborted();
    return {
      approved: false,
      approver: 'deny-all',
      reason: 'No approver is available.',
      at: Date.now(),
    };
  }
}
