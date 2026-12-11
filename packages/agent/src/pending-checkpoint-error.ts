import { TokenfoldError } from '@tokenfold/util';

/** The caller stopped waiting for a write. After it settles, reload the transcript before retrying. */
export class PendingCheckpointError extends TokenfoldError {
  readonly settled: Promise<void>;

  constructor(write: Promise<void>, cause: unknown) {
    super('checkpoint_pending', 'A checkpoint write is still pending.', { cause });
    this.settled = write;
  }
}
