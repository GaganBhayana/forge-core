import { createLogger, retry, type Clock, type ForgeError, type LogSink, type Result } from 'forge-core';

/** Where retry warnings go and, in tests, the clock that waits between attempts. */
export interface RetryStepOptions {
  readonly sink?: LogSink;
  readonly clock?: Clock;
}

/**
 * Runs one remote step with up to 4 attempts. Only retryable failures (`RATE_LIMITED`,
 * `TIMEOUT`, `UPSTREAM`) are tried again, after a backoff with full jitter that is at
 * least the error's `retryAfterMs`. Each retry is logged as a JSON line with secrets
 * masked, so a token in the error's details never reaches the log.
 */
export async function retryStep<T>(
  step: (attempt: number) => Promise<Result<T, ForgeError>>,
  options: RetryStepOptions = {},
): Promise<Result<T, ForgeError>> {
  const log = createLogger({ fields: { component: 'sync' }, ...(options.sink === undefined ? {} : { sink: options.sink }) });
  return retry(step, {
    maxAttempts: 4,
    baseDelayMs: 200,
    maxDelayMs: 5_000,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    onRetry: ({ attempt, delayMs, error }) => log.warn('step failed, retrying', { attempt, delayMs, error }),
  });
}
