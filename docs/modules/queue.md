# forge-core/queue

`createMemoryQueue` is an in-process job queue: a concurrency limit, retries with backoff, a dead-letter list and idempotency keys. It is meant for webhook work that should not hold up the HTTP response, such as the jobs `createApp` in `forge-core/github` schedules.

```ts
import { createMemoryQueue, type MemoryQueue } from 'forge-core/queue';
```

## Main calls

`createMemoryQueue({ handler, ...options })` returns a `MemoryQueue<P>` with:

| Method | What it does |
| --- | --- |
| `enqueue(payload, { key?, maxAttempts? })` | Adds a job and returns `{ id, duplicate }`; it never runs the job before returning |
| `stats()` | `{ queued, running, delayed, deadLetters }` right now |
| `deadLetters()`, `clearDeadLetters()` | A copy of the dead-letter list (oldest first), or empty it and get what it held |
| `onIdle()` | Resolves when nothing is queued, running or waiting to retry |
| `close()` | Refuses new jobs, then resolves when the accepted ones (retries included) are done |

The handler is `(payload, { id, key, attempt, maxAttempts }) => unknown`. A job fails when the handler throws, rejects or returns a failed `Result`; any other return value is success.

| Option | Default | Meaning |
| --- | --- | --- |
| `concurrency` | 4 | Jobs running at once |
| `maxAttempts` | 3 | Attempts per job, including the first; `enqueue` can override it per job |
| `backoff` | 1 s base, 5 min cap | `{ baseDelayMs, maxDelayMs, random }` for the wait between attempts (full jitter) |
| `shouldRetry` | every failure except a `ForgeError` with a non-retryable code | Decides whether a failure gets another attempt |
| `maxRetryAfterMs` | 1 hour | The longest `retryAfterMs` hint that is waited on; a longer one dead-letters the job |
| `maxPending` | 10,000 | Jobs queued or waiting to retry; beyond it `enqueue` fails. Retries of accepted jobs are never refused |
| `maxDeadLetters` | 1,000 | Dead-letter entries kept, oldest dropped first |
| `keyTtlMs`, `maxKeys` | 24 hours, 10,000 | How long, and how many, completed keys still mark duplicates |
| `onDeadLetter` | none | Called with each new dead-letter entry, for alerting; a throw is logged and ignored |
| `clock`, `log` | system clock, no logging | A `Clock` for waits and key expiry, and a `Logger` for failures |

A failed job waits out its backoff (at least its `retryAfterMs`) without holding a concurrency slot. A job whose key is queued, running, waiting to retry or completed within `keyTtlMs` is not added again: `enqueue` returns the existing job's ID with `duplicate: true`.

## Errors

`enqueue` returns a failed `Result` with:

| Code | When |
| --- | --- |
| `INVALID_INPUT` | The key is empty or longer than `MAX_JOB_KEY_LENGTH` (512 characters) |
| `RATE_LIMITED` | `maxPending` is reached (`details.maxPending`) |
| `UPSTREAM` | The queue is closed |

Invalid options, a key that is not a string and an invalid `maxAttempts` throw, since they are programmer errors. A dead-letter entry keeps the last error as it was, along with `attempts`, `payload` and `failedAt`.

## Things to know

- **Everything is in memory.** Jobs are lost when the process exits. Use it where GitHub's redelivery, or a later run, can make up for a lost job.
- **Handlers should be idempotent**, because a retried job runs again from the start.
- **Payloads are never logged**; failures are logged with the job ID, attempt and error, and a `createLogger` logger masks secrets in them.
- **`close()` can take a while**: up to `maxRetryAfterMs` or the backoff cap for a waiting retry, and forever for a handler that never settles. A shutdown path should race it against its own deadline.
- A logger, `shouldRetry` or `onDeadLetter` that throws cannot lose a job or leave `onIdle()` pending.

## Example

This example puts `createApp`'s webhook work on a queue: two jobs at a time, three attempts, the delivery ID as the idempotency key, and a `503` when the queue is full or closed, so GitHub can redeliver. Its tests post signed deliveries to a real local server:

```ts
// examples/queue.ts
import { err } from 'forge-core';
import { createApp, type AppOptions, type AppRequestHandler, type WebhookJob } from 'forge-core/github';
import { createMemoryQueue, type MemoryQueue } from 'forge-core/queue';

/**
 * A webhook server whose handler work runs on an in-memory queue: two jobs at a
 * time, three attempts with backoff, then the dead-letter list. A full or closed
 * queue answers 503 so GitHub can redeliver; the delivery ID as the job key keeps
 * a redelivery from running alongside a job that is still retrying.
 *
 * `job.run()` wraps any handler failure in a retryable `UPSTREAM` error, so the
 * queue is handed the first handler's own error instead: a permanent failure
 * such as `INVALID_INPUT` is dead-lettered at once and a rate limit's
 * `retryAfterMs` is waited on. A retry reruns every handler for the delivery,
 * so handlers should be idempotent.
 */
export function createQueuedApp(options: Omit<AppOptions, 'schedule'>): { app: AppRequestHandler; queue: MemoryQueue<WebhookJob> } {
  const queue = createMemoryQueue<WebhookJob>({
    handler: async (job) => {
      const result = await job.run();
      return result.ok ? result : err(result.error.cause ?? result.error);
    },
    concurrency: 2,
    maxAttempts: 3,
  });
  const app = createApp({
    ...options,
    schedule: (job) => {
      const queued = queue.enqueue(job, { key: job.deliveryId });
      if (!queued.ok) throw queued.error;
    },
  });
  return { app, queue };
}
```
