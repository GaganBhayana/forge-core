# forge-core/util

Shared building blocks every other module uses: the `Result` type, `ForgeError` with its error codes, secret redaction, a JSON-lines logger, a swappable clock and `retry` with backoff. The same names are exported from the root `forge-core` entry point, so `import { ok, err } from 'forge-core'` and `from 'forge-core/util'` are the same functions.

```ts
import { ForgeError, createLogger, err, ok, retry, type Result } from 'forge-core';
```

## Main calls

| Call | What it does |
| --- | --- |
| `ok(value)`, `err(error)` | Build the two branches of a `Result<T, E>`: `{ ok: true, value }` or `{ ok: false, error }` |
| `isOk`, `isErr`, `map`, `mapErr`, `andThen`, `unwrapOr` | Narrow, transform or chain results; a failure passes through untouched |
| `all(results)` | All values, or the first failure in input order |
| `fromPromise(run)` | Runs an async function and turns a thrown value into a failure, for third-party code at a boundary |
| `new ForgeError(code, message, { cause?, retryAfterMs?, details? })` | The error for expected failures, carried inside a `Result` |
| `isForgeError(value, code?)` | Type guard, optionally checking the code |
| `redact(value)`, `redactString(text)`, `isSensitiveKey(key)` | Mask secrets in a value or a string (see [Secrets](#secrets)) |
| `createLogger({ level?, sink?, fields?, now? })` | A logger that writes one JSON line per call, redacted; `child(fields)` adds fields to every line |
| `parseLogLevel(name)` | `debug`, `info`, `warn` or `error` from a string such as an environment variable, or `undefined` |
| `systemClock`, `new FakeClock({ start?, autoAdvance? })` | The real clock and a test clock; code that waits or reads the time takes a `Clock` |
| `retry(fn, options)` | Runs a `Result`-returning function until it succeeds, a failure is not retryable or attempts run out |
| `backoffDelay(retry, options)`, `retryAfterHint(error)` | The backoff curve and the `retryAfterMs` reader `retry` uses, for code with its own loop |

## Errors

forge-core functions return a `Result` for expected failures (bad input, a 404, a timeout) and throw only for programmer errors, such as an option outside its range. Check `result.ok` before reading `value` or `error`.

Every `ForgeError` has one of these codes (`ERROR_CODES`):

| Code | Meaning | `retryable` |
| --- | --- | --- |
| `INVALID_INPUT` | The input was refused before or by the remote side | no |
| `NOT_FOUND` | The thing asked for does not exist (or is not visible to these credentials) | no |
| `UNAUTHORIZED` | Missing, wrong or expired credentials, a missing permission, or a bad signature | no |
| `RATE_LIMITED` | Too many requests; `retryAfterMs` says how long to wait when the server said so | yes |
| `TIMEOUT` | No answer in time | yes |
| `UPSTREAM` | The remote side failed or answered with something unexpected | yes |
| `BUDGET_EXCEEDED` | A spending, time or run cap would be passed | no |
| `CONFLICT` | A write was refused because the state it was based on changed or already exists | no |

`details` holds structured context for logs (never secrets). `toJSON()` leaves out `cause`, because a cause can hold a request object with its auth headers.

## Secrets

`redact(value)` returns a JSON-safe deep copy with two kinds of masking, both writing `[REDACTED]`:

- the value of any key that looks sensitive: keys ending in `token`, `secret(s)`, `password(s)`, `credentials`, `apiKey` or `privateKey` (case, `-` and `_` ignored), and the keys `authorization`, `proxy-authorization`, `cookie`, `set-cookie` and `tokens`. Counters such as `maxTokens` stay visible;
- token-shaped text anywhere: GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), `sk-` API keys and PEM private key blocks.

It handles arrays, errors (name and message, not the stack), `toJSON`, `bigint` and cycles, and stops at a depth of 32. The logger passes every line through `redact`, and a line whose fields cannot be serialised becomes a short line with a `logError` field, so logging never throws because of its fields.

Redaction is a safety net, not a licence: it only knows these shapes, so a secret in another format is written as it is. Keep secrets out of messages and `details`.

## Retry

`retry(fn, { maxAttempts = 3, baseDelayMs = 100, maxDelayMs = 10_000, shouldRetry?, maxRetryAfterMs = 60_000, clock?, onRetry? })` waits `backoffDelay` between attempts: exponential backoff with full jitter, so each wait is a random whole number of milliseconds up to `min(maxDelayMs, baseDelayMs * 2^(retry-1))`. When the failure carries a `retryAfterMs` hint, the wait is at least that long, and a hint longer than `maxRetryAfterMs` ends the loop with that failure. By default only a `ForgeError` with a retryable code is retried. A thrown error is a programmer error and is not retried.

Pass a `FakeClock` in tests: with `autoAdvance: true` each `sleep` moves time forward and resolves at once, and `clock.sleeps` records every wait.

## Example

This example runs one remote step with up to four attempts and logs each retry with secrets masked. Its test in [`examples/examples.test.ts`](../../examples/examples.test.ts) checks that a token in an error's details comes out as `[REDACTED]`:

```ts
// examples/util.ts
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
```
