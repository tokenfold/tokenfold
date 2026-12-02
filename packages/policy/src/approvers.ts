import type { ApprovalOutcome, PolicyApprover } from './types.ts';

/** Declines every request. The safe default where no person is available to approve. */
export class DenyAllApprover implements PolicyApprover {
  async approve(): Promise<ApprovalOutcome> {
    return {
      approved: false,
      approver: 'deny-all',
      reason: 'No approver is available.',
      at: Date.now(),
    };
  }
}
