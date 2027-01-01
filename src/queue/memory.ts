import { systemClock, type Clock } from '../util/clock.ts';
import { ForgeError, isForgeError } from '../util/errors.ts';
import type { Logger } from '../util/log.ts';
import { err, ok, type Result } from '../util/result.ts';
import { backoffDelay, retryAfterHint, type BackoffOptions } from '../util/retry.ts';

/** What a handler learns about the job it runs. */
export interface JobInfo {
  /** Assigned by the queue: `job-1`, `job-2`, ... */
  readonly id: string;
  /** The idempotency key the job was enqueued with, if any. */
  readonly key: string | undefined;
  /** This attempt, starting at 1. */
  readonly attempt: number;
  readonly maxAttempts: number;
}

/**
 * Does the work for one job. It fails when it throws, rejects, or returns a
 * failed `Result` (`{ ok: false, error }`); any other return value is success.
 */
export type JobHandler<P> = (payload: P, job: JobInfo) => unknown;

/** Options for one {@link MemoryQueue.enqueue} call. */
export interface EnqueueOptions {
  /**
   * Idempotency key, 1 to 512 characters. A job whose key is queued, running,
   * waiting to retry, or completed within `keyTtlMs` is not added again.
   */
  readonly key?: string;
  /** Overrides the queue's `maxAttempts` for this job. */
  readonly maxAttempts?: number;
}

/** The outcome of an accepted {@link MemoryQueue.enqueue}. */
export interface Enqueued {
  /** The new job's ID, or the existing job's ID for a duplicate key. */
  readonly id: string;
  /** True when the key matched an existing job and nothing was added. */
  readonly duplicate: boolean;
}

/** A job that failed for good. */
export interface DeadLetter<P> {
  readonly id: string;
  readonly key: string | undefined;
  readonly payload: P;
  /** Attempts made, including the last one. */
  readonly attempts: number;
  /** What the last attempt failed with. */
  readonly error: unknown;
  /** Clock time of the last failure, in milliseconds. */
  readonly failedAt: number;
}

/** Counts of jobs by state. */
export interface QueueStats {
  /** Waiting for a free slot. */
  readonly queued: number;
  /** Being handled now. */
  readonly running: number;
  /** Waiting out a backoff before the next attempt. */
  readonly delayed: number;
  /** Entries in the dead-letter list. */
  readonly deadLetters: number;
}

/** Options for {@link createMemoryQueue}. */
export interface MemoryQueueOptions<P> {
  readonly handler: JobHandler<P>;
  /** Jobs running at once. Defaults to 4. */
  readonly concurrency?: number;
  /** Attempts per job, including the first. Defaults to 3. */
  readonly maxAttempts?: number;
  /** Backoff between attempts (full jitter). Defaults to a 1 s base and a 5 min cap. */
  readonly backoff?: BackoffOptions;
  /**
   * Decides whether a failure is worth another attempt. Defaults to retrying
   * everything except a `ForgeError` whose code is not retryable.
   */
  readonly shouldRetry?: (error: unknown, attempt: number) => boolean;
  /**
   * Longest `retryAfterMs` hint that is waited on; a failure asking for longer
   * is dead-lettered. Defaults to 1 hour.
   */
  readonly maxRetryAfterMs?: number;
  /**
   * Most jobs queued or waiting to retry; `enqueue` beyond it fails with
   * `RATE_LIMITED`. Retries of accepted jobs are never refused. Defaults to 10 000.
   */
  readonly maxPending?: number;
  /** Dead-letter entries kept, oldest dropped first. Defaults to 1 000. */
  readonly maxDeadLetters?: number;
  /** How long a completed job's key still marks duplicates, in ms. Defaults to 24 hours. */
  readonly keyTtlMs?: number;
  /** Completed keys remembered, oldest forgotten first. Defaults to 10 000. */
  readonly maxKeys?: number;
  /** Called with each new dead-letter entry, for alerting. A throw is logged and ignored. */
  readonly onDeadLetter?: (entry: DeadLetter<P>) => void;
  /** Time source for backoff waits and key expiry. Defaults to the system clock. */
  readonly clock?: Clock;
  /** Receives failures and dead letters. Payloads are never logged. Defaults to no logging. */
  readonly log?: Logger;
}

/** An in-process job queue; see {@link createMemoryQueue}. */
export interface MemoryQueue<P> {
  /**
   * Adds a job. Never runs it before returning. Fails with `INVALID_INPUT` for a
   * bad key, `RATE_LIMITED` when `maxPending` is reached, and `UPSTREAM` after
   * {@link MemoryQueue.close}. Throws for a non-string key or invalid `maxAttempts`.
   */
  enqueue(payload: P, options?: EnqueueOptions): Result<Enqueued, ForgeError>;
  /** Counts the jobs that are queued, running, delayed and dead-lettered right now. */
  stats(): QueueStats;
  /** A copy of the dead-letter list, oldest first. */
  deadLetters(): readonly DeadLetter<P>[];
  /** Empties the dead-letter list and returns what it held. */
  clearDeadLetters(): DeadLetter<P>[];
  /** Resolves when no job is queued, running or waiting to retry. */
  onIdle(): Promise<void>;
  /**
   * Refuses new jobs, then resolves when accepted ones, retries included, are done.
   * That can take up to `maxRetryAfterMs` or the backoff cap for a waiting retry,
   * and forever for a handler that never settles, so a shutdown path should race
   * it against its own deadline.
   */
  close(): Promise<void>;
}

const DEFAULTS = {
  concurrency: 4,
  maxAttempts: 3,
  baseDelayMs: 1000,
  maxDelayMs: 300_000,
  maxRetryAfterMs: 3_600_000,
  maxPending: 10_000,
  maxDeadLetters: 1000,
  keyTtlMs: 86_400_000,
  maxKeys: 10_000,
} as const;

/** Longest idempotency key accepted. */
export const MAX_JOB_KEY_LENGTH = 512;

interface Job<P> {
  readonly id: string;
  readonly key: string | undefined;
  readonly payload: P;
  readonly maxAttempts: number;
  attempt: number;
}

interface Done {
  readonly id: string;
  readonly at: number;
}

/** A first-in, first-out list with O(1) shift. */
class Fifo<T> {
  #items: (T | undefined)[] = [];
  #head = 0;

  get size(): number {
    return this.#items.length - this.#head;
  }

  push(item: T): void {
    this.#items.push(item);
  }

  shift(): T | undefined {
    if (this.#head >= this.#items.length) return undefined;
    const item = this.#items[this.#head];
    this.#items[this.#head] = undefined;
    this.#head += 1;
    if (this.#head >= 1024 && this.#head * 2 >= this.#items.length) {
      this.#items = this.#items.slice(this.#head);
      this.#head = 0;
    }
    return item;
  }
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be an integer of at least 1, got ${value}`);
  }
  return value;
}

function nonNegative(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number, got ${value}`);
  }
  return value;
}

function defaultShouldRetry(error: unknown): boolean {
  return !isForgeError(error) || error.retryable;
}

/** Runs the handler; returns `undefined` on success or `{ error }` on failure. */
async function attempt<P>(handler: JobHandler<P>, payload: P, info: JobInfo): Promise<{ error: unknown } | undefined> {
  try {
    const result: unknown = await handler(payload, info);
    if (typeof result === 'object' && result !== null && (result as { ok?: unknown }).ok === false && 'error' in result) {
      return { error: (result as { error: unknown }).error ?? new Error('job handler returned a failed result') };
    }
    return undefined;
  } catch (error) {
    return { error: error ?? new Error('job handler threw without a value') };
  }
}

/**
 * Creates an in-process job queue. Jobs run first in, first out, at most
 * `concurrency` at a time. A failed job is retried after an exponential backoff
 * with full jitter (at least its `retryAfterMs` hint), without holding a slot
 * while it waits; when attempts run out or `shouldRetry` says no, it goes to
 * the dead-letter list. Optional idempotency keys drop duplicate jobs.
 *
 * Everything lives in memory: jobs are lost if the process exits. Throws a
 * `TypeError` or `RangeError` for invalid options.
 */
export function createMemoryQueue<P>(options: MemoryQueueOptions<P>): MemoryQueue<P> {
  if (typeof options.handler !== 'function') throw new TypeError('handler must be a function');
  const handler = options.handler;
  const concurrency = positiveInteger('concurrency', options.concurrency ?? DEFAULTS.concurrency);
  const maxAttempts = positiveInteger('maxAttempts', options.maxAttempts ?? DEFAULTS.maxAttempts);
  const maxPending = positiveInteger('maxPending', options.maxPending ?? DEFAULTS.maxPending);
  const maxDeadLetters = positiveInteger('maxDeadLetters', options.maxDeadLetters ?? DEFAULTS.maxDeadLetters);
  const maxKeys = positiveInteger('maxKeys', options.maxKeys ?? DEFAULTS.maxKeys);
  const keyTtlMs = nonNegative('keyTtlMs', options.keyTtlMs ?? DEFAULTS.keyTtlMs);
  const maxRetryAfterMs = nonNegative('maxRetryAfterMs', options.maxRetryAfterMs ?? DEFAULTS.maxRetryAfterMs);
  const backoff: BackoffOptions = {
    baseDelayMs: nonNegative('backoff.baseDelayMs', options.backoff?.baseDelayMs ?? DEFAULTS.baseDelayMs),
    maxDelayMs: nonNegative('backoff.maxDelayMs', options.backoff?.maxDelayMs ?? DEFAULTS.maxDelayMs),
    ...(options.backoff?.random === undefined ? {} : { random: options.backoff.random }),
  };
  const shouldRetry = options.shouldRetry ?? defaultShouldRetry;
  const clock = options.clock ?? systemClock;
  const log = options.log;

  /** Logs without letting a failing logger break the queue's bookkeeping. */
  function note(level: 'warn' | 'error', msg: string, fields: Record<string, unknown>): void {
    try {
      log?.[level](msg, fields);
    } catch {
      // A broken logger must not lose the job or leave onIdle() pending.
    }
  }

  const ready = new Fifo<Job<P>>();
  const active = new Map<string, string>();
  const done = new Map<string, Done>();
  let dead: DeadLetter<P>[] = [];
  let running = 0;
  let delayed = 0;
  let nextId = 1;
  let pumpScheduled = false;
  let closed = false;
  let idleWaiters: (() => void)[] = [];

  const idle = (): boolean => ready.size === 0 && running === 0 && delayed === 0 && !pumpScheduled;

  function checkIdle(): void {
    if (!idle() || idleWaiters.length === 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /**
   * Starts jobs on a later turn, so `enqueue` returns before any handler runs and
   * the event loop gets a turn between batches even when handlers never do I/O.
   */
  function schedulePump(): void {
    if (pumpScheduled) return;
    pumpScheduled = true;
    setImmediate(() => {
      pumpScheduled = false;
      pump();
      checkIdle();
    });
  }

  function pump(): void {
    while (running < concurrency) {
      const job = ready.shift();
      if (job === undefined) return;
      running += 1;
      void run(job);
    }
  }

  async function run(job: Job<P>): Promise<void> {
    job.attempt += 1;
    const info: JobInfo = { id: job.id, key: job.key, attempt: job.attempt, maxAttempts: job.maxAttempts };
    const failure = await attempt(handler, job.payload, info);
    running -= 1;
    if (failure === undefined) complete(job);
    else fail(job, failure.error);
    schedulePump();
  }

  /** Drops completed keys that expired or exceed `maxKeys`, oldest first. */
  function pruneDone(): void {
    const now = clock.now();
    for (const [key, entry] of done) {
      if (done.size <= maxKeys && now - entry.at < keyTtlMs) return;
      done.delete(key);
    }
  }

  function complete(job: Job<P>): void {
    if (job.key === undefined) return;
    active.delete(job.key);
    done.delete(job.key);
    done.set(job.key, { id: job.id, at: clock.now() });
    pruneDone();
  }

  function retryDecision(job: Job<P>, error: unknown): boolean {
    if (job.attempt >= job.maxAttempts) return false;
    try {
      return shouldRetry(error, job.attempt);
    } catch (thrown) {
      note('error', 'queue shouldRetry threw', { jobId: job.id, error: thrown });
      return false;
    }
  }

  function fail(job: Job<P>, error: unknown): void {
    const fields = { jobId: job.id, attempt: job.attempt, maxAttempts: job.maxAttempts, error };
    if (!retryDecision(job, error)) {
      return deadLetter(job, error, job.attempt >= job.maxAttempts ? 'attempts exhausted' : 'not retryable');
    }
    const hint = retryAfterHint(error);
    if (hint !== undefined && hint > maxRetryAfterMs) return deadLetter(job, error, 'retry-after too long');
    const backoffMs = backoffDelay(job.attempt, backoff);
    const delayMs = hint === undefined ? backoffMs : Math.max(hint, backoffMs);
    note('warn', 'queue job failed, retrying', { ...fields, delayMs });
    delayed += 1;
    const requeue = (): void => {
      delayed -= 1;
      ready.push(job);
      schedulePump();
    };
    clock.sleep(delayMs).then(requeue, requeue);
  }

  function deadLetter(job: Job<P>, error: unknown, reason: string): void {
    if (job.key !== undefined) active.delete(job.key);
    const entry: DeadLetter<P> = { id: job.id, key: job.key, payload: job.payload, attempts: job.attempt, error, failedAt: clock.now() };
    dead.push(entry);
    if (dead.length > maxDeadLetters) dead = dead.slice(dead.length - maxDeadLetters);
    note('error', 'queue job dead-lettered', { jobId: job.id, attempts: job.attempt, reason, error });
    try {
      options.onDeadLetter?.(entry);
    } catch (thrown) {
      note('warn', 'queue onDeadLetter threw', { jobId: job.id, error: thrown });
    }
  }

  /** The existing job ID for a key that still marks duplicates. */
  function existing(key: string): string | undefined {
    const activeId = active.get(key);
    if (activeId !== undefined) return activeId;
    pruneDone();
    return done.get(key)?.id;
  }

  const queue: MemoryQueue<P> = {
    enqueue(payload, enqueueOptions = {}) {
      const { key } = enqueueOptions;
      const jobMaxAttempts = positiveInteger('maxAttempts', enqueueOptions.maxAttempts ?? maxAttempts);
      if (key !== undefined && typeof key !== 'string') throw new TypeError('key must be a string');
      if (closed) return err(new ForgeError('UPSTREAM', 'queue is closed'));
      if (key !== undefined) {
        if (key.length === 0 || key.length > MAX_JOB_KEY_LENGTH) {
          return err(new ForgeError('INVALID_INPUT', `job key must be 1 to ${MAX_JOB_KEY_LENGTH} characters`, { details: { length: key.length } }));
        }
        const id = existing(key);
        if (id !== undefined) return ok({ id, duplicate: true });
      }
      if (ready.size + delayed >= maxPending) {
        return err(new ForgeError('RATE_LIMITED', 'queue is full', { details: { maxPending } }));
      }
      const id = `job-${nextId}`;
      nextId += 1;
      if (key !== undefined) active.set(key, id);
      ready.push({ id, key, payload, maxAttempts: jobMaxAttempts, attempt: 0 });
      schedulePump();
      return ok({ id, duplicate: false });
    },
    stats() {
      return { queued: ready.size, running, delayed, deadLetters: dead.length };
    },
    deadLetters() {
      return dead.slice();
    },
    clearDeadLetters() {
      const cleared = dead;
      dead = [];
      return cleared;
    },
    onIdle() {
      if (idle()) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
    close() {
      closed = true;
      return queue.onIdle();
    },
  };
  return queue;
}
