import { PendingCheckpointError } from './pending-checkpoint-error.ts';
import type { LimitKind } from './types.ts';

/** Waits for an in-flight write. On cancellation, a still-pending write raises PendingCheckpointError. */
export function awaitCheckpoint(write: Promise<void>, signal: AbortSignal): Promise<void> {
  return settleAfterStop(write, signal, 0, () => new PendingCheckpointError(write, signal.reason));
}

const LIMIT_TEXT: Readonly<Record<LimitKind, string>> = {
  task: 'task budget',
  turns: 'turn limit',
  toolCalls: 'tool-call budget',
  inputTokens: 'input-token budget',
  outputTokens: 'output-token budget',
  deadline: 'time budget',
};

export function limitText(limit: LimitKind): string {
  return `Not run: the run's ${LIMIT_TEXT[limit]} is spent. Answer with what you have.`;
}

/** Resolves with `work`, or rejects with the signal's reason if it aborts first. */
export function raceSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return settleAfterStop(work, signal, 0);
}

/**
 * `work`, unless `signal` aborts and it still has not settled `graceMs` later: then the abort's
 * reason. Whatever `work` does after that is ignored.
 */
export function settleAfterStop<T>(
  work: Promise<T>,
  signal: AbortSignal,
  graceMs: number,
  stopReason: () => unknown = () => signal.reason,
): Promise<T> {
  const stopped = Promise.withResolvers<never>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onStop = (): void => {
    timer = setTimeout(() => stopped.reject(stopReason()), graceMs);
  };
  if (signal.aborted) onStop();
  else signal.addEventListener('abort', onStop, { once: true });
  return Promise.race([work, stopped.promise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener('abort', onStop);
  });
}
