import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { FakeClock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';
import { createLogger } from '../util/log.ts';
import { err, ok } from '../util/result.ts';
import { createMemoryQueue, type DeadLetter, type JobInfo, type MemoryQueueOptions } from './memory.ts';

/** Lets pending immediates and microtasks run, a few turns deep. */
async function settle(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) await nextTurn();
}

/** A deferred promise for handlers that block until the test lets them finish. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** A queue with a fake clock, no jitter and a captured log. */
function setup<P>(options: Partial<MemoryQueueOptions<P>> & Pick<MemoryQueueOptions<P>, 'handler'>) {
  const clock = new FakeClock({ start: 1_000_000 });
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({ level: 'debug', sink: (line) => lines.push(JSON.parse(line) as Record<string, unknown>) });
  const queue = createMemoryQueue<P>({ clock, log, backoff: { baseDelayMs: 1000, maxDelayMs: 60_000, random: () => 0.5 }, ...options });
  return { clock, lines, queue };
}

describe('createMemoryQueue', () => {
  it('runs a job after enqueue returns, with its id, key and attempt', async () => {
    const seen: [string, JobInfo][] = [];
    const { queue } = setup<string>({ handler: (payload, job) => void seen.push([payload, job]) });
    const queued = queue.enqueue('hello', { key: 'k1' });
    assert.deepEqual(queued, { ok: true, value: { id: 'job-1', duplicate: false } });
    assert.equal(seen.length, 0, 'the handler must not run before enqueue returns');
    await queue.onIdle();
    assert.deepEqual(seen, [['hello', { id: 'job-1', key: 'k1', attempt: 1, maxAttempts: 3 }]]);
    assert.deepEqual(queue.stats(), { queued: 0, running: 0, delayed: 0, deadLetters: 0 });
  });

  it('runs jobs in order and never more than `concurrency` at once', async () => {
    const gates = [gate(), gate(), gate(), gate()];
    const started: number[] = [];
    let running = 0;
    let peak = 0;
    const { queue } = setup<number>({
      concurrency: 2,
      handler: async (n) => {
        started.push(n);
        running += 1;
        peak = Math.max(peak, running);
        await gates[n]?.promise;
        running -= 1;
      },
    });
    for (const n of [0, 1, 2, 3]) queue.enqueue(n);
    await settle();
    assert.deepEqual(started, [0, 1]);
    assert.deepEqual(queue.stats(), { queued: 2, running: 2, delayed: 0, deadLetters: 0 });
    gates[1]?.open();
    await settle();
    assert.deepEqual(started, [0, 1, 2]);
    for (const g of gates) g.open();
    await queue.onIdle();
    assert.deepEqual(started, [0, 1, 2, 3]);
    assert.equal(peak, 2);
  });

  it('gives the event loop a turn between batches when handlers never do I/O', async () => {
    let done = 0;
    const { queue } = setup<number>({ concurrency: 2, handler: () => void (done += 1) });
    for (let n = 0; n < 1000; n++) queue.enqueue(n);
    await nextTurn();
    await nextTurn();
    assert.ok(done > 0 && done < 1000, `expected a partial batch after two turns, got ${done} of 1000`);
    await queue.onIdle();
    assert.equal(done, 1000);
  });

  describe('retries', () => {
    it('retries a thrown error with exponential backoff and frees the slot while waiting', async () => {
      const attempts: number[] = [];
      const { queue, clock, lines } = setup<string>({
        concurrency: 1,
        handler: (payload, job) => {
          if (payload === 'flaky') {
            attempts.push(job.attempt);
            if (job.attempt < 3) throw new Error(`boom ${job.attempt}`);
          }
        },
      });
      queue.enqueue('flaky');
      await settle();
      assert.deepEqual(attempts, [1]);
      assert.deepEqual(clock.sleeps, [500], 'first retry waits base * random = 1000 * 0.5');
      assert.deepEqual(queue.stats(), { queued: 0, running: 0, delayed: 1, deadLetters: 0 });

      queue.enqueue('other');
      await settle();
      assert.deepEqual(queue.stats(), { queued: 0, running: 0, delayed: 1, deadLetters: 0 }, 'other job ran while flaky waited');

      clock.advance(500);
      await settle();
      assert.deepEqual(attempts, [1, 2]);
      assert.deepEqual(clock.sleeps, [500, 1000], 'second retry doubles the cap');
      clock.advance(1000);
      await queue.onIdle();
      assert.deepEqual(attempts, [1, 2, 3]);
      assert.deepEqual(queue.deadLetters(), []);
      const retried = lines.filter((line) => line.msg === 'queue job failed, retrying');
      assert.deepEqual(retried.map((line) => [line.attempt, line.delayMs]), [[1, 500], [2, 1000]]);
    });

    it('treats a failed Result as a failure and a successful one as success', async () => {
      let calls = 0;
      const { queue, clock } = setup<null>({
        handler: () => {
          calls += 1;
          return calls === 1 ? err(new ForgeError('UPSTREAM', 'bad gateway')) : ok('fine');
        },
      });
      queue.enqueue(null);
      await settle();
      clock.advance(500);
      await queue.onIdle();
      assert.equal(calls, 2);
      assert.equal(queue.stats().deadLetters, 0);
    });

    it('waits at least a retryAfterMs hint', async () => {
      let calls = 0;
      const { queue, clock } = setup<null>({
        handler: () => {
          calls += 1;
          if (calls === 1) return err(new ForgeError('RATE_LIMITED', 'slow down', { retryAfterMs: 30_000 }));
          return undefined;
        },
      });
      queue.enqueue(null);
      await settle();
      assert.deepEqual(clock.sleeps, [30_000]);
      clock.advance(29_999);
      await settle();
      assert.equal(calls, 1);
      clock.advance(1);
      await queue.onIdle();
      assert.equal(calls, 2);
    });

    it('keeps retrying and settles when the logger throws', async () => {
      let calls = 0;
      const clock = new FakeClock({ autoAdvance: true });
      const log = createLogger({
        sink: () => {
          throw new Error('log sink down');
        },
      });
      const queue = createMemoryQueue<string>({
        clock,
        log,
        handler: (payload) => {
          calls += 1;
          if (payload === 'dead' || calls === 1) throw new Error('boom');
        },
      });
      queue.enqueue('retry');
      await queue.onIdle();
      assert.equal(calls, 2, 'the failed attempt was retried although logging it threw');
      queue.enqueue('dead', { maxAttempts: 1 });
      await queue.onIdle();
      assert.equal(queue.deadLetters()[0]?.payload, 'dead', 'dead-lettered although logging it threw');
      assert.deepEqual(queue.stats(), { queued: 0, running: 0, delayed: 0, deadLetters: 1 });
    });

    it('honours a per-job maxAttempts', async () => {
      let calls = 0;
      const { queue } = setup<null>({
        handler: () => {
          calls += 1;
          throw new Error('always');
        },
      });
      queue.enqueue(null, { maxAttempts: 1 });
      await queue.onIdle();
      assert.equal(calls, 1);
      assert.equal(queue.deadLetters()[0]?.attempts, 1);
    });
  });

  describe('dead-letter list', () => {
    it('dead-letters a job once attempts run out, with the last error', async () => {
      const dead: DeadLetter<{ pr: number }>[] = [];
      const { queue, clock, lines } = setup<{ pr: number }>({
        maxAttempts: 2,
        onDeadLetter: (entry) => dead.push(entry),
        handler: (_payload, job) => {
          throw new Error(`fail ${job.attempt}`);
        },
      });
      queue.enqueue({ pr: 7 }, { key: 'pr-7' });
      await settle();
      clock.advance(500);
      await queue.onIdle();
      const entries = queue.deadLetters();
      assert.equal(entries.length, 1);
      const entry = entries[0];
      assert.ok(entry);
      assert.deepEqual(
        { id: entry.id, key: entry.key, payload: entry.payload, attempts: entry.attempts, failedAt: entry.failedAt },
        { id: 'job-1', key: 'pr-7', payload: { pr: 7 }, attempts: 2, failedAt: 1_000_500 },
      );
      assert.equal((entry.error as Error).message, 'fail 2');
      assert.deepEqual(dead, entries);
      assert.equal(queue.stats().deadLetters, 1);
      const logged = lines.find((line) => line.msg === 'queue job dead-lettered');
      assert.equal(logged?.reason, 'attempts exhausted');
      assert.equal(JSON.stringify(logged).includes('"pr":7'), false, 'payloads are never logged');
    });

    it('does not retry a ForgeError whose code is not retryable', async () => {
      let calls = 0;
      const { queue } = setup<null>({
        handler: () => {
          calls += 1;
          return err(new ForgeError('INVALID_INPUT', 'bad payload'));
        },
      });
      queue.enqueue(null);
      await queue.onIdle();
      assert.equal(calls, 1);
      assert.equal(queue.deadLetters().length, 1);
    });

    it('uses a custom shouldRetry', async () => {
      let calls = 0;
      const { queue, clock } = setup<null>({
        shouldRetry: (error) => error instanceof Error && error.message === 'again',
        handler: () => {
          calls += 1;
          throw new Error(calls === 1 ? 'again' : 'stop');
        },
      });
      queue.enqueue(null);
      await settle();
      clock.advance(500);
      await queue.onIdle();
      assert.equal(calls, 2);
      assert.equal((queue.deadLetters()[0]?.error as Error).message, 'stop');
    });

    it('dead-letters instead of waiting when a retryAfterMs hint is too long', async () => {
      const { queue, clock, lines } = setup<null>({
        maxRetryAfterMs: 60_000,
        handler: () => err(new ForgeError('RATE_LIMITED', 'come back tomorrow', { retryAfterMs: 86_400_000 })),
      });
      queue.enqueue(null);
      await queue.onIdle();
      assert.deepEqual(clock.sleeps, []);
      assert.equal(queue.deadLetters()[0]?.attempts, 1);
      assert.equal(lines.find((line) => line.msg === 'queue job dead-lettered')?.reason, 'retry-after too long');
    });

    it('dead-letters when shouldRetry throws, and logs it', async () => {
      const { queue, lines } = setup<null>({
        shouldRetry: () => {
          throw new Error('bug in shouldRetry');
        },
        handler: () => {
          throw new Error('fail');
        },
      });
      queue.enqueue(null);
      await queue.onIdle();
      assert.equal(queue.deadLetters().length, 1);
      assert.ok(lines.some((line) => line.msg === 'queue shouldRetry threw'));
    });

    it('records a handler that throws undefined with a placeholder error', async () => {
      const { queue } = setup<null>({
        maxAttempts: 1,
        handler: () => {
          throw undefined;
        },
      });
      queue.enqueue(null);
      await queue.onIdle();
      assert.equal((queue.deadLetters()[0]?.error as Error).message, 'job handler threw without a value');
    });

    it('keeps only the newest maxDeadLetters entries', async () => {
      const { queue } = setup<number>({ maxAttempts: 1, maxDeadLetters: 2, handler: () => err(new Error('x')) });
      for (const n of [1, 2, 3]) queue.enqueue(n);
      await queue.onIdle();
      assert.deepEqual(queue.deadLetters().map((entry) => entry.payload), [2, 3]);
      assert.equal(queue.stats().deadLetters, 2);
    });

    it('returns a copy, and clearDeadLetters empties the list', async () => {
      const { queue } = setup<number>({ maxAttempts: 1, handler: () => err(new Error('x')) });
      queue.enqueue(1);
      await queue.onIdle();
      const copy = queue.deadLetters() as DeadLetter<number>[];
      copy.length = 0;
      assert.equal(queue.deadLetters().length, 1);
      assert.equal(queue.clearDeadLetters().length, 1);
      assert.deepEqual(queue.deadLetters(), []);
    });

    it('keeps going when onDeadLetter throws', async () => {
      const { queue, lines } = setup<number>({
        maxAttempts: 1,
        onDeadLetter: () => {
          throw new Error('alert hook down');
        },
        handler: (n) => (n === 1 ? err(new Error('x')) : undefined),
      });
      queue.enqueue(1);
      queue.enqueue(2);
      await queue.onIdle();
      assert.equal(queue.deadLetters().length, 1);
      assert.ok(lines.some((line) => line.msg === 'queue onDeadLetter threw'));
    });
  });

  describe('idempotency keys', () => {
    it('drops a duplicate key while the job is queued, running or waiting to retry', async () => {
      const g = gate();
      let calls = 0;
      const { queue, clock } = setup<string>({
        concurrency: 1,
        handler: async (payload) => {
          calls += 1;
          if (payload === 'block') await g.promise;
          if (payload === 'retry' && calls === 2) throw new Error('once');
        },
      });
      queue.enqueue('block', { key: 'a' });
      queue.enqueue('retry', { key: 'b' });
      assert.deepEqual(queue.enqueue('again', { key: 'b' }), { ok: true, value: { id: 'job-2', duplicate: true } }, 'queued');
      await settle();
      assert.deepEqual(queue.enqueue('again', { key: 'a' }), { ok: true, value: { id: 'job-1', duplicate: true } }, 'running');
      g.open();
      await settle();
      assert.equal(queue.stats().delayed, 1);
      assert.deepEqual(queue.enqueue('again', { key: 'b' }), { ok: true, value: { id: 'job-2', duplicate: true } }, 'retrying');
      clock.advance(500);
      await queue.onIdle();
      assert.equal(calls, 3);
    });

    it('drops a duplicate of a completed key until keyTtlMs passes', async () => {
      let calls = 0;
      const { queue, clock } = setup<null>({ keyTtlMs: 60_000, handler: () => void (calls += 1) });
      queue.enqueue(null, { key: 'delivery-1' });
      await queue.onIdle();
      clock.advance(59_999);
      assert.deepEqual(queue.enqueue(null, { key: 'delivery-1' }), { ok: true, value: { id: 'job-1', duplicate: true } });
      clock.advance(1);
      assert.deepEqual(queue.enqueue(null, { key: 'delivery-1' }), { ok: true, value: { id: 'job-2', duplicate: false } });
      await queue.onIdle();
      assert.equal(calls, 2);
    });

    it('forgets the oldest completed keys beyond maxKeys', async () => {
      const { queue } = setup<null>({ maxKeys: 2, handler: () => undefined });
      for (const key of ['a', 'b', 'c']) queue.enqueue(null, { key });
      await queue.onIdle();
      const results = ['a', 'b', 'c'].map((key) => {
        const queued = queue.enqueue(null, { key });
        return queued.ok && queued.value.duplicate;
      });
      assert.deepEqual(results, [false, true, true]);
    });

    it('lets a dead-lettered key be enqueued again', async () => {
      let calls = 0;
      const { queue } = setup<null>({
        maxAttempts: 1,
        handler: () => {
          calls += 1;
          if (calls === 1) throw new Error('first time fails');
        },
      });
      queue.enqueue(null, { key: 'k' });
      await queue.onIdle();
      assert.deepEqual(queue.enqueue(null, { key: 'k' }), { ok: true, value: { id: 'job-2', duplicate: false } });
      await queue.onIdle();
      assert.equal(calls, 2);
    });

    it('never dedups jobs without a key', async () => {
      let calls = 0;
      const { queue } = setup<null>({ handler: () => void (calls += 1) });
      queue.enqueue(null);
      queue.enqueue(null);
      await queue.onIdle();
      assert.equal(calls, 2);
    });

    it('rejects an empty or over-long key without echoing it', () => {
      const { queue } = setup<null>({ handler: () => undefined });
      for (const key of ['', 'x'.repeat(513)]) {
        const queued = queue.enqueue(null, { key });
        assert.equal(queued.ok, false);
        assert.equal(!queued.ok && queued.error.code, 'INVALID_INPUT');
        assert.equal(!queued.ok && queued.error.message.includes('xxxx'), false);
      }
      assert.equal(queue.enqueue(null, { key: 'x'.repeat(512) }).ok, true);
      assert.equal(queue.stats().queued, 1);
    });
  });

  describe('capacity and shutdown', () => {
    it('refuses new jobs beyond maxPending with RATE_LIMITED, but keeps accepted retries', async () => {
      const g = gate();
      let calls = 0;
      const { queue, clock } = setup<string>({
        concurrency: 1,
        maxPending: 2,
        handler: async (payload) => {
          calls += 1;
          if (payload === 'block') await g.promise;
          if (payload === 'retry' && calls === 2) throw new Error('once');
        },
      });
      queue.enqueue('block');
      await settle();
      assert.equal(queue.enqueue('retry').ok, true);
      assert.equal(queue.enqueue('c').ok, true);
      const full = queue.enqueue('d');
      assert.equal(full.ok, false);
      assert.equal(!full.ok && full.error.code, 'RATE_LIMITED');
      assert.deepEqual(!full.ok && full.error.details, { maxPending: 2 });
      g.open();
      await settle();
      assert.deepEqual(queue.stats(), { queued: 0, running: 0, delayed: 1, deadLetters: 0 });
      assert.equal(queue.enqueue('e').ok, true);
      assert.equal(queue.enqueue('f').ok, false, 'the waiting retry counts as pending');
      clock.advance(500);
      await queue.onIdle();
      assert.equal(calls, 5);
    });

    it('close stops new jobs and resolves once accepted work, retries included, is done', async () => {
      let calls = 0;
      const { queue, clock } = setup<null>({
        handler: () => {
          calls += 1;
          if (calls === 1) throw new Error('retry me');
        },
      });
      queue.enqueue(null);
      await settle();
      let closed = false;
      const closing = queue.close().then(() => {
        closed = true;
      });
      const refused = queue.enqueue(null);
      assert.equal(!refused.ok && refused.error.code, 'UPSTREAM');
      await settle();
      assert.equal(closed, false);
      clock.advance(500);
      await closing;
      assert.equal(calls, 2);
    });

    it('onIdle resolves at once when there is nothing to do', async () => {
      const { queue } = setup<null>({ handler: () => undefined });
      await queue.onIdle();
      await queue.close();
    });
  });

  it('throws for invalid options', () => {
    const handler = (): void => undefined;
    assert.throws(() => createMemoryQueue({ handler: 'nope' as unknown as typeof handler }), TypeError);
    for (const [name, value] of [
      ['concurrency', 0],
      ['concurrency', 1.5],
      ['maxAttempts', 0],
      ['maxPending', -1],
      ['maxDeadLetters', Number.NaN],
      ['maxKeys', Infinity],
      ['keyTtlMs', -5],
      ['maxRetryAfterMs', Number.NaN],
    ] as const) {
      assert.throws(() => createMemoryQueue({ handler, [name]: value }), RangeError, `${name}=${value}`);
    }
    assert.throws(() => createMemoryQueue({ handler, backoff: { baseDelayMs: -1 } }), RangeError);
    const queue = createMemoryQueue({ handler });
    assert.throws(() => queue.enqueue(null, { maxAttempts: 0 }), RangeError);
    assert.throws(() => queue.enqueue(null, { key: 5 as unknown as string }), TypeError);
  });
});
