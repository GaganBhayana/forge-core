import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { requestCacheKey, withCache } from './cache.ts';
import { BudgetLedger, withBudget } from './budget.ts';
import { FakeLlmProvider } from './fake.ts';
import { ForgeError } from '../util/errors.ts';
import { FakeClock } from '../util/clock.ts';
import type { CompletionRequest, LlmProvider } from './types.ts';

const ask = (content: string, extra: Partial<CompletionRequest> = {}): CompletionRequest => ({
  messages: [{ role: 'user', content }],
  maxTokens: 100,
  ...extra,
});

/** A fake that answers `answer <n>` for the n-th call it receives. */
const counting = (): FakeLlmProvider => new FakeLlmProvider((_request, index) => `answer ${index}`);

describe('requestCacheKey', () => {
  it('is a hex SHA-256 that ignores key order and unknown fields', () => {
    const a = requestCacheKey('fake', { system: 's', messages: [{ role: 'user', content: 'hi' }], maxTokens: 10, json: true });
    const b = requestCacheKey('fake', {
      json: true,
      maxTokens: 10,
      messages: [{ content: 'hi', role: 'user' }],
      system: 's',
      ...{ note: 'not part of the key' },
    } as CompletionRequest);
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(a, b);
  });

  it('changes with the provider, system, messages, roles, maxTokens and json', () => {
    const base: CompletionRequest = { system: 's', messages: [{ role: 'user', content: 'hi' }], maxTokens: 10 };
    const key = requestCacheKey('fake', base);
    const variants = [
      requestCacheKey('other', base),
      requestCacheKey('fake', { ...base, system: 't' }),
      requestCacheKey('fake', { messages: base.messages, maxTokens: base.maxTokens }),
      requestCacheKey('fake', { ...base, messages: [{ role: 'user', content: 'hi!' }] }),
      requestCacheKey('fake', { ...base, messages: [{ role: 'assistant', content: 'hi' }] }),
      requestCacheKey('fake', { ...base, messages: [...base.messages, { role: 'assistant', content: '' }] }),
      requestCacheKey('fake', { ...base, maxTokens: 11 }),
      requestCacheKey('fake', { ...base, json: true }),
    ];
    assert.equal(new Set([key, ...variants]).size, variants.length + 1);
  });

  it('treats a missing json like false, and cannot be fooled by text that looks like a boundary', () => {
    const base: CompletionRequest = { messages: [{ role: 'user', content: 'a' }], maxTokens: 1 };
    assert.equal(requestCacheKey('fake', base), requestCacheKey('fake', { ...base, json: false }));
    const split = requestCacheKey('fake', { messages: [{ role: 'user', content: 'a"],["user","b' }], maxTokens: 1 });
    const two = requestCacheKey('fake', { messages: [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }], maxTokens: 1 });
    assert.notEqual(split, two);
  });

  it('gives lone surrogates and U+FFFD different keys', () => {
    const key = (content: string): string => requestCacheKey('fake', { messages: [{ role: 'user', content }], maxTokens: 1 });
    const keys = new Set([key('a\uD800'), key('a\uDC00'), key('a\uFFFD')]);
    assert.equal(keys.size, 3);
  });
});

describe('withCache', () => {
  it('rejects invalid options as programmer errors', () => {
    const provider = counting();
    for (const maxEntries of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => withCache(provider, { maxEntries, ttlMs: 1000 }), { name: 'RangeError', message: `withCache: maxEntries must be a positive integer, got ${maxEntries}` });
    }
    for (const ttlMs of [0, -1, Number.NaN]) {
      assert.throws(() => withCache(provider, { maxEntries: 1, ttlMs }), { name: 'RangeError', message: `withCache: ttlMs must be a positive number, got ${ttlMs}` });
    }
    assert.doesNotThrow(() => withCache(provider, { maxEntries: 1, ttlMs: Infinity }));
  });

  it('answers a repeated request from the cache with zero usage and cost', async () => {
    const provider = counting();
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() });
    assert.equal(cached.name, 'fake');

    const first = await cached.complete(ask('hello'));
    assert.ok(first.ok);
    assert.equal(first.value.text, 'answer 0');
    assert.ok(first.value.costUsd > 0);
    assert.equal(first.value.cached, undefined);

    const second = await cached.complete(ask('hello'));
    assert.ok(second.ok);
    assert.equal(second.value.text, 'answer 0');
    assert.equal(second.value.model, 'fake-model');
    assert.equal(second.value.cached, true);
    assert.equal(second.value.costUsd, 0);
    assert.deepEqual(second.value.usage, { inputTokens: 0, outputTokens: 0 });

    assert.equal(provider.requests.length, 1);
    assert.deepEqual(cached.stats(), { hits: 1, misses: 1, entries: 1 });
  });

  it('passes a different request through as a miss', async () => {
    const provider = counting();
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() });
    await cached.complete(ask('one'));
    const other = await cached.complete(ask('one', { json: true }));
    assert.ok(other.ok);
    assert.equal(other.value.text, 'answer 1');
    assert.equal(provider.requests.length, 2);
    assert.deepEqual(cached.stats(), { hits: 0, misses: 2, entries: 2 });
  });

  it('hits for the same request written with its keys in another order', async () => {
    const provider = counting();
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() });
    await cached.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], maxTokens: 5 });
    const reordered = await cached.complete({ maxTokens: 5, messages: [{ content: 'x', role: 'user' }], system: 's' });
    assert.ok(reordered.ok);
    assert.equal(reordered.value.cached, true);
    assert.equal(provider.requests.length, 1);
  });

  it('expires answers after ttlMs on the given clock', async () => {
    const clock = new FakeClock({ start: 1_000 });
    const provider = counting();
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 5_000, clock });
    await cached.complete(ask('q'));

    clock.advance(4_999);
    const fresh = await cached.complete(ask('q'));
    assert.ok(fresh.ok);
    assert.equal(fresh.value.text, 'answer 0');

    clock.advance(1); // exactly ttlMs old: expired
    const expired = await cached.complete(ask('q'));
    assert.ok(expired.ok);
    assert.equal(expired.value.text, 'answer 1');
    assert.equal(expired.value.cached, undefined);

    // the new answer gets a fresh lifetime
    clock.advance(4_999);
    const again = await cached.complete(ask('q'));
    assert.ok(again.ok);
    assert.equal(again.value.text, 'answer 1');
    assert.equal(provider.requests.length, 2);
  });

  it('does not trust an answer stored in the future when the clock moves back', async () => {
    const clock = { now: () => time, sleep: async () => {} };
    let time = 10_000;
    const provider = counting();
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock });
    await cached.complete(ask('q'));
    time = 9_000;
    const result = await cached.complete(ask('q'));
    assert.ok(result.ok);
    assert.equal(result.value.text, 'answer 1');
  });

  it('evicts the least recently used answer when full', async () => {
    const provider = new FakeLlmProvider((request, index) => `${request.messages[0]?.content} ${index}`);
    const cached = withCache(provider, { maxEntries: 2, ttlMs: 60_000, clock: new FakeClock() });
    await cached.complete(ask('a')); // a 0
    await cached.complete(ask('b')); // b 1
    await cached.complete(ask('a')); // hit: a is now the most recent
    await cached.complete(ask('c')); // c 2 evicts b
    assert.equal(cached.stats().entries, 2);

    const a = await cached.complete(ask('a'));
    assert.ok(a.ok);
    assert.equal(a.value.text, 'a 0');
    const b = await cached.complete(ask('b'));
    assert.ok(b.ok);
    assert.equal(b.value.text, 'b 3');
    assert.equal(provider.requests.length, 4);
  });

  it('never caches errors', async () => {
    const provider = new FakeLlmProvider([new ForgeError('RATE_LIMITED', 'slow down', { retryAfterMs: 500 }), 'recovered']);
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() });

    const failed = await cached.complete(ask('q'));
    assert.ok(!failed.ok);
    assert.equal(failed.error.code, 'RATE_LIMITED');
    assert.equal(failed.error.retryAfterMs, 500);
    assert.equal(cached.stats().entries, 0);

    const retried = await cached.complete(ask('q'));
    assert.ok(retried.ok);
    assert.equal(retried.value.text, 'recovered');
    assert.equal(provider.requests.length, 2);
  });

  it('does not cache a throw, even one thrown before complete returns a promise', async () => {
    let calls = 0;
    const provider: LlmProvider = {
      name: 'sync-throw',
      complete(request) {
        calls += 1;
        if (calls === 1) throw new Error('bug');
        return new FakeLlmProvider(['fine']).complete(request);
      },
    };
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() });
    await assert.rejects(cached.complete(ask('q')), /bug/);
    const next = await cached.complete(ask('q'));
    assert.ok(next.ok);
    assert.equal(next.value.text, 'fine');
    assert.equal(calls, 2);
  });

  it('shares one provider call between identical requests in flight', async () => {
    let release: (value: string) => void = () => {};
    const provider = new FakeLlmProvider(() => new Promise<string>((resolve) => { release = resolve; }));
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() });

    const first = cached.complete(ask('q'));
    const second = cached.complete(ask('q'));
    await new Promise((resolve) => setImmediate(resolve));
    release('shared');
    const [a, b] = await Promise.all([first, second]);
    assert.ok(a.ok && b.ok);
    assert.equal(a.value.text, 'shared');
    assert.equal(a.value.cached, undefined);
    assert.ok(a.value.costUsd > 0);
    assert.equal(b.value.text, 'shared');
    assert.equal(b.value.cached, true);
    assert.equal(b.value.costUsd, 0);
    assert.equal(provider.requests.length, 1);
    assert.deepEqual(cached.stats(), { hits: 1, misses: 1, entries: 1 });
  });

  it('gives callers that joined a failing call the same error, and stores nothing', async () => {
    let fail: (value: ForgeError) => void = () => {};
    const provider = new FakeLlmProvider((_request, index) =>
      index === 0 ? new Promise<ForgeError>((resolve) => { fail = resolve; }) : 'later');
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() });

    const first = cached.complete(ask('q'));
    const second = cached.complete(ask('q'));
    await new Promise((resolve) => setImmediate(resolve));
    fail(new ForgeError('UPSTREAM', 'down'));
    const [a, b] = await Promise.all([first, second]);
    assert.ok(!a.ok && !b.ok);
    assert.equal(b.error.code, 'UPSTREAM');
    assert.deepEqual(cached.stats(), { hits: 0, misses: 1, entries: 0 });

    const third = await cached.complete(ask('q'));
    assert.ok(third.ok);
    assert.equal(third.value.text, 'later');
  });

  it('rejects every caller that joined a call which throws, and counts no hit', async () => {
    let boom: (value: string) => void = () => {};
    let calls = 0;
    const provider: LlmProvider = {
      name: 'async-throw',
      async complete() {
        calls += 1;
        await new Promise<string>((resolve) => { boom = resolve; });
        throw new Error('bug');
      },
    };
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() });
    const first = cached.complete(ask('q'));
    const second = cached.complete(ask('q'));
    await new Promise((resolve) => setImmediate(resolve));
    boom('go');
    await assert.rejects(first, /bug/);
    await assert.rejects(second, /bug/);
    assert.equal(calls, 1);
    assert.deepEqual(cached.stats(), { hits: 0, misses: 1, entries: 0 });
  });

  it('does not store a refusal or an empty answer', async () => {
    const provider = new FakeLlmProvider([
      { text: '', stopReason: 'refusal' },
      { text: 'partial', stopReason: 'refusal' },
      { text: '', stopReason: 'end_turn' },
      'real answer',
    ]);
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() });
    for (const expected of ['', 'partial', '']) {
      const result = await cached.complete(ask('q'));
      assert.ok(result.ok);
      assert.equal(result.value.text, expected);
      assert.ok(result.value.costUsd >= 0);
      assert.equal(result.value.cached, undefined);
      assert.equal(cached.stats().entries, 0);
    }
    const real = await cached.complete(ask('q'));
    assert.ok(real.ok);
    assert.equal(real.value.text, 'real answer');
    assert.equal(cached.stats().entries, 1);
    assert.equal(provider.requests.length, 4);
  });

  it('clear() forgets calls in flight: their answers are not stored and new calls do not join them', async () => {
    const releases: Array<(value: string) => void> = [];
    const provider = new FakeLlmProvider(() => new Promise<string>((resolve) => { releases.push(resolve); }));
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() });

    const before = cached.complete(ask('q'));
    await new Promise((resolve) => setImmediate(resolve));
    cached.clear();
    const after = cached.complete(ask('q'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(provider.requests.length, 2);

    releases[0]?.('stale');
    const old = await before;
    assert.ok(old.ok);
    assert.equal(old.value.text, 'stale');
    assert.equal(cached.stats().entries, 0);

    releases[1]?.('fresh');
    const fresh = await after;
    assert.ok(fresh.ok);
    assert.equal(fresh.value.text, 'fresh');
    assert.equal(fresh.value.cached, undefined);

    const hit = await cached.complete(ask('q'));
    assert.ok(hit.ok);
    assert.equal(hit.value.text, 'fresh');
    assert.equal(hit.value.cached, true);
    assert.deepEqual(cached.stats(), { hits: 1, misses: 2, entries: 1 });
  });

  it('clear() drops stored answers', async () => {
    const provider = counting();
    const cached = withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() });
    await cached.complete(ask('q'));
    cached.clear();
    assert.equal(cached.stats().entries, 0);
    const result = await cached.complete(ask('q'));
    assert.ok(result.ok);
    assert.equal(result.value.text, 'answer 1');
  });

  it('inside withBudget, hits charge neither dollars nor tokens', async () => {
    const provider = counting();
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 10_000 });
    const model = withBudget(withCache(provider, { maxEntries: 10, ttlMs: 60_000, clock: new FakeClock() }), ledger);

    const first = await model.complete(ask('hello'));
    assert.ok(first.ok);
    const afterMiss = ledger.snapshot();
    assert.ok(afterMiss.spentUsd > 0);
    assert.ok(afterMiss.usedTokens > 0);

    const second = await model.complete(ask('hello'));
    assert.ok(second.ok);
    assert.equal(second.value.cached, true);
    const afterHit = ledger.snapshot();
    assert.equal(afterHit.spentUsd, afterMiss.spentUsd);
    assert.equal(afterHit.usedTokens, afterMiss.usedTokens);
    assert.equal(afterHit.calls, 2);
    assert.equal(provider.requests.length, 1);
  });
});
