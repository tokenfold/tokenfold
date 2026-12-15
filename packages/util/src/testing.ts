import type { Clock } from './clock.ts';
import { TokenfoldError } from './error.ts';

import { requireInteger } from './options.ts';
import { raceAbort } from './race-abort.ts';

export interface ConformanceCase {
  readonly name: string;
  run(): Promise<void>;
  run(signal?: AbortSignal, timeoutMs?: number): Promise<void>;
}

/** Binds a per-case deadline and caller cancellation to portable adapter probes. */
export function conformanceCases(
  probes: readonly { readonly name: string; run(signal: AbortSignal): Promise<void> }[],
  options: { readonly timeoutMs?: number; readonly maxCases?: number } = {},
): ConformanceCase[] {
  const timeoutMs = requireInteger(options.timeoutMs ?? 5000, 'timeoutMs', {
    min: 1,
    max: 2_147_483_647,
  });
  const maxCases = requireInteger(options.maxCases ?? 10_000, 'maxCases');
  if (!Array.isArray(probes)) throw new TypeError('probes must be an array.');
  const length = probes.length;
  if (length > maxCases) throw new RangeError('Too many conformance cases.');
  return Array.from({ length }, (_, index): ConformanceCase => {
    const probe: { readonly name: string; run(signal: AbortSignal): Promise<void> } =
      probes[index]!;
    if (typeof probe?.run !== 'function')
      throw new TypeError('A conformance case needs a run method.');
    return {
      name: probe.name,
      async run(caller: AbortSignal | undefined = undefined, overrideMs?: number): Promise<void> {
        const ms = requireInteger(overrideMs ?? timeoutMs, 'timeoutMs', {
          min: 1,
          max: 2_147_483_647,
        });
        // Test runners may pass their own context to a zero-argument callback.
        const lifetime = new AbortController();
        const signal =
          caller instanceof AbortSignal
            ? AbortSignal.any([caller, lifetime.signal])
            : lifetime.signal;
        signal.throwIfAborted();
        const timer = setTimeout(
          () =>
            lifetime.abort(
              new TokenfoldError('conformance_failed', 'The conformance check timed out.'),
            ),
          ms,
        );
        try {
          await raceAbort(probe.run(signal), signal);
          signal.throwIfAborted();
        } finally {
          clearTimeout(timer);
          lifetime.abort();
        }
      },
    };
  });
}

/** A clock under test. `close`, when present, must reject every pending and later sleep. */
export type ClosableClock = Clock & { close?(): void };

const LONG_MS = 60_000;

/**
 * Cases every `Clock` must pass. The factory returns a fresh clock; each case closes it when it has
 * a `close` method. Sleeps used here are long and always cancelled, so real clocks finish quickly.
 */
export function clockConformance(
  create: (signal?: AbortSignal) => ClosableClock | Promise<ClosableClock>,
  options: { timeoutMs?: number } = {},
): ConformanceCase[] {
  const using =
    (body: (clock: ClosableClock, signal: AbortSignal) => Promise<void>) =>
    async (signal: AbortSignal): Promise<void> => {
      const clock = await create(signal);
      try {
        signal.throwIfAborted();
        await body(clock, signal);
      } finally {
        clock.close?.();
      }
    };
  return conformanceCases(
    [
      {
        name: 'reports finite time that does not go backwards',
        run: using(async (clock) => {
          const first = clock.now();
          const second = clock.now();
          if (!Number.isFinite(first) || !Number.isFinite(second))
            throw new TokenfoldError('conformance_failed', 'now() returned a non-finite time.');
          if (second < first)
            throw new TokenfoldError('conformance_failed', 'now() went backwards.');
        }),
      },
      {
        name: 'resolves a zero-length sleep',
        run: using(async (clock, signal) => {
          await clock.sleep(0, signal);
        }),
      },
      {
        name: 'rejects negative and non-finite delays with RangeError instead of throwing',
        run: using(async (clock, signal) => {
          for (const ms of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
            let pending: Promise<void>;
            try {
              pending = clock.sleep(ms, signal);
            } catch (cause) {
              throw new TokenfoldError(
                'conformance_failed',
                `sleep(${ms}) threw instead of rejecting.`,
                { cause },
              );
            }
            const outcome = await pending.then(
              () => undefined,
              (error: unknown) => error,
            );
            if (!(outcome instanceof RangeError))
              throw new TokenfoldError(
                'conformance_failed',
                `sleep(${ms}) did not reject with RangeError.`,
              );
          }
        }),
      },
      {
        name: 'rejects with the reason of an already aborted signal',
        run: using(async (clock) => {
          const reason = new Error('cancelled');
          const outcome = await clock.sleep(LONG_MS, AbortSignal.abort(reason)).then(
            () => undefined,
            (error: unknown) => error,
          );
          if (outcome !== reason)
            throw new TokenfoldError(
              'conformance_failed',
              'An aborted sleep did not reject with the reason.',
            );
        }),
      },
      {
        name: 'rejects a pending sleep with the abort reason',
        run: using(async (clock, signal) => {
          const controller = new AbortController();
          const reason = new Error('cancelled');
          const pending = clock.sleep(LONG_MS, AbortSignal.any([signal, controller.signal])).then(
            () => 'resolved',
            (error: unknown) => error,
          );
          controller.abort(reason);
          if ((await pending) !== reason)
            throw new TokenfoldError(
              'conformance_failed',
              'A cancelled sleep did not reject with the reason.',
            );
        }),
      },
      {
        name: 'rejects pending and later sleeps once closed',
        run: using(async (clock, signal) => {
          if (clock.close === undefined) return;
          const pending = clock.sleep(LONG_MS, signal).then(
            () => 'resolved',
            (error: unknown) => error,
          );
          clock.close();
          if (!((await pending) instanceof Error))
            throw new TokenfoldError(
              'conformance_failed',
              'Closing the clock did not reject a pending sleep.',
            );
          const later = await clock.sleep(1, signal).then(
            () => 'resolved',
            (error: unknown) => error,
          );
          if (!(later instanceof Error))
            throw new TokenfoldError('conformance_failed', 'A closed clock accepted a sleep.');
        }),
      },
    ],
    options,
  );
}
