import { Buffer } from 'node:buffer';
import { systemClock, type Clock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';
import { err, type Result } from '../util/result.ts';
import { DEFAULT_TIMEOUT_MS } from './local.ts';
import type { RunOptions, RunOutput, Runner } from './types.ts';

/**
 * Caps for one job, such as one fix attempt or one repro. Each is a non-negative
 * integer; a cap that is left out is unlimited, and 0 refuses every run.
 */
export interface RunLimits {
  /** Most runs the job may start. Runs that returned an error result count too. */
  readonly maxRuns?: number;
  /**
   * Most milliseconds the job's runs may take, summed over runs (see {@link RunUsage.wallMs}).
   * Each run's `timeoutMs` is cut to the time left, so the cap holds for concurrent runs.
   */
  readonly maxTotalMs?: number;
  /**
   * Most bytes the job's runs may write to stdout and stderr together, counting bytes
   * past each run's own `maxOutputBytes` cap. A running command cannot be stopped for
   * writing too much, so this cap only refuses runs that start once it is used up:
   * the run that crosses it, and runs in flight at the same time, can pass it.
   */
  readonly maxOutputBytes?: number;
  /** Time source for measuring runs. Defaults to the system clock. */
  readonly clock?: Clock;
}

/** The ledger of one job. */
export interface RunUsage {
  /** Runs started so far, including runs in flight and runs that returned an error result. */
  readonly runs: number;
  /** Runs in flight now. */
  readonly running: number;
  /** Runs refused with `BUDGET_EXCEEDED`. */
  readonly refused: number;
  /**
   * Milliseconds taken by finished runs, summed: each run is timed on the clock from
   * the call until its result. Time between runs (model calls, the product's own work)
   * is not counted, and concurrent runs each count in full.
   */
  readonly wallMs: number;
  /** Milliseconds held for runs in flight: each holds its cut `timeoutMs`. Always 0 without `maxTotalMs`. */
  readonly reservedMs: number;
  /** `stdoutBytes + stderrBytes` of finished runs, truncated output included. */
  readonly outputBytes: number;
}

/** A {@link Runner} that enforces {@link RunLimits} for one job. */
export interface LimitedRunner extends Runner {
  /** The job's ledger so far. */
  usage(): RunUsage;
}

type LimitName = 'maxRuns' | 'maxTotalMs' | 'maxOutputBytes';

/**
 * Wraps `runner` with caps for one job and keeps its ledger. Create one per job.
 *
 * A run is refused with `BUDGET_EXCEEDED` before the command starts when the job has
 * already started `maxRuns` runs, has no time of `maxTotalMs` left that is neither
 * spent nor held by runs in flight, or has written
 * `maxOutputBytes`; `details.limit` names the cap (checked in that order) and the
 * details hold the ledger and the caps. Otherwise the run counts as started at once,
 * so concurrent calls cannot pass `maxRuns` together.
 *
 * Time is the sum of run durations, not time since the job began, so it measures
 * what the sandbox was used for and does not charge model calls between runs. With
 * `maxTotalMs`, each run holds the time it may use while in flight: its `timeoutMs`
 * (60 000, the `Runner` default, when left out) cut to `maxTotalMs` minus the time
 * spent and held by other runs. When it ends, the hold is replaced by the time it
 * really took. A run can end a little after its timeout (a runner may drain output
 * or stop a container), so the total can end slightly past the cap; later runs are
 * then refused.
 *
 * A run that returns an error result (for example a missing command) still counts,
 * with its time. When the wrapped runner throws (a programmer error such as invalid
 * options), the run is not counted, its time is charged and the error is rethrown.
 * A `timeoutMs` that is not a positive finite number throws a `RangeError`, as the
 * `Runner` contract says; invalid limits throw a `RangeError` naming the value.
 */
export function withRunLimits(runner: Runner, limits: RunLimits = {}): LimitedRunner {
  if (typeof runner?.run !== 'function') throw new TypeError('withRunLimits: runner must have a run method');
  const maxRuns = checkLimit('maxRuns', limits.maxRuns);
  const maxTotalMs = checkLimit('maxTotalMs', limits.maxTotalMs);
  const maxOutputBytes = checkLimit('maxOutputBytes', limits.maxOutputBytes);
  const clock = limits.clock ?? systemClock;
  if (typeof clock.now !== 'function') throw new TypeError('withRunLimits: clock must have a now method');

  let runs = 0;
  let running = 0;
  let refused = 0;
  let wallMs = 0;
  let reservedMs = 0;
  let outputBytes = 0;

  const usage = (): RunUsage => ({ runs, running, refused, wallMs, reservedMs, outputBytes });

  const refuse = (limit: LimitName): Result<RunOutput, ForgeError> => {
    refused += 1;
    return err(
      new ForgeError('BUDGET_EXCEEDED', `sandbox run refused: no ${limit} budget left for this job`, {
        details: { limit, ...usage(), maxRuns, maxTotalMs, maxOutputBytes },
      }),
    );
  };

  /** The limit a new run would pass, if any. */
  const exceeded = (): LimitName | undefined => {
    if (maxRuns !== undefined && runs >= maxRuns) return 'maxRuns';
    if (maxTotalMs !== undefined && maxTotalMs - wallMs - reservedMs <= 0) return 'maxTotalMs';
    if (maxOutputBytes !== undefined && outputBytes >= maxOutputBytes) return 'maxOutputBytes';
    return undefined;
  };

  return {
    usage,
    async run(command, args, options) {
      const requested = checkTimeout(options?.timeoutMs);
      const limit = exceeded();
      if (limit !== undefined) return refuse(limit);

      // Everything up to the first await runs synchronously, so concurrent calls see each other's holds.
      let held = 0;
      let runOptions: RunOptions = options;
      if (maxTotalMs !== undefined) {
        held = Math.min(requested ?? DEFAULT_TIMEOUT_MS, maxTotalMs - wallMs - reservedMs);
        runOptions = { ...options, timeoutMs: held };
      }
      runs += 1;
      running += 1;
      reservedMs += held;
      const startedAt = clock.now();
      let counted = false;
      try {
        const result = await runner.run(command, args, runOptions);
        counted = true;
        if (result.ok) outputBytes += producedBytes(result.value);
        return result;
      } finally {
        running -= 1;
        reservedMs -= held;
        wallMs += elapsedSince(clock, startedAt);
        if (!counted) runs -= 1;
      }
    },
  };
}

function checkLimit(name: LimitName, value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`withRunLimits: ${name} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

function checkTimeout(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`timeoutMs must be a positive finite number, got ${String(value)}`);
  }
  return value;
}

/** Milliseconds since `startedAt`; 0 when the clock went back or returned something that is not a number. */
function elapsedSince(clock: Clock, startedAt: number): number {
  const elapsed = clock.now() - startedAt;
  return Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0;
}

/**
 * Bytes the run wrote to stdout and stderr. A count that is not a non-negative
 * integer is not trusted: the UTF-8 size of the captured text is used instead, a
 * lower bound, so a broken runner cannot reset the ledger with `NaN`.
 */
function producedBytes(output: RunOutput): number {
  return streamBytes(output.stdoutBytes, output.stdout) + streamBytes(output.stderrBytes, output.stderr);
}

function streamBytes(count: number, text: string): number {
  if (Number.isSafeInteger(count) && count >= 0) return count;
  return typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : 0;
}
