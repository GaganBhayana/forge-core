import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BudgetLedger, estimateInputTokens, withBudget } from './budget.ts';
import { FakeLlmProvider } from './fake.ts';
import { ForgeError } from '../util/errors.ts';
import type { CompletionRequest } from './types.ts';

const ask = (content: string, maxTokens = 100): CompletionRequest => ({ messages: [{ role: 'user', content }], maxTokens });
const pricing = { inputPerMTokUsd: 3, outputPerMTokUsd: 15 };

describe('estimateInputTokens', () => {
  it('counts system and message characters, four per token, rounded up', () => {
    assert.equal(estimateInputTokens({ system: 'abcd', messages: [{ role: 'user', content: 'e' }], maxTokens: 1 }), 2);
    assert.equal(estimateInputTokens({ messages: [], maxTokens: 1 }), 0);
  });

  it('counts each non-ASCII code point as a token so non-Latin text is not under-reserved', () => {
    assert.equal(estimateInputTokens({ messages: [{ role: 'user', content: '漢'.repeat(1000) }], maxTokens: 1 }), 1000);
    // 8 ASCII characters (2 tokens) + 2 Cyrillic letters + 1 emoji (one code point, two UTF-16 units)
    assert.equal(estimateInputTokens({ messages: [{ role: 'user', content: 'fix bug жк🚀' }], maxTokens: 1 }), 5);
  });
});

describe('BudgetLedger', () => {
  it('rejects invalid limits as programmer errors', () => {
    assert.throws(() => new BudgetLedger({ maxUsd: -1, maxTokens: 10 }), TypeError);
    assert.throws(() => new BudgetLedger({ maxUsd: Number.NaN, maxTokens: 10 }), TypeError);
    assert.throws(() => new BudgetLedger({ maxUsd: 1, maxTokens: 1.5 }), TypeError);
    assert.throws(() => new BudgetLedger({ maxUsd: 1, maxTokens: 10, pricing: { inputPerMTokUsd: Infinity, outputPerMTokUsd: 1 } }), TypeError);
  });

  it('refuses a request whose maxTokens is not a positive integer with INVALID_INPUT', () => {
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 1000 });
    for (const maxTokens of [0, -5, 1.5, Number.NaN]) {
      const result = ledger.reserve(ask('hi', maxTokens));
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_INPUT');
    }
  });

  it('reserves input estimate plus maxTokens, and the token cap is inclusive', () => {
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 101 });
    const result = ledger.reserve(ask('abcd', 100)); // 1 + 100 tokens: exactly at the cap
    assert.ok(result.ok);
    assert.deepEqual(result.value, { tokens: 101, usd: 0 });
    assert.equal(ledger.snapshot().reservedTokens, 101);
  });

  it('refuses with BUDGET_EXCEEDED when the token cap would be passed, and counts refusals', () => {
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 100 });
    const result = ledger.reserve(ask('abcd', 100));
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'BUDGET_EXCEEDED');
    assert.equal(result.error.details['requestTokens'], 101);
    assert.equal(ledger.snapshot().refused, 1);
    assert.equal(ledger.snapshot().reservedTokens, 0);
  });

  it('with pricing, refuses a call whose worst-case cost could pass maxUsd', () => {
    // 1 input token + 1000 output tokens = (3 + 15000) / 1e6 = $0.015003
    const tight = new BudgetLedger({ maxUsd: 0.015, maxTokens: 1_000_000, pricing });
    assert.equal(tight.reserve(ask('abcd', 1000)).ok, false);
    const enough = new BudgetLedger({ maxUsd: 0.016, maxTokens: 1_000_000, pricing });
    const reserved = enough.reserve(ask('abcd', 1000));
    assert.ok(reserved.ok);
    assert.ok(Math.abs(reserved.value.usd - 0.015003) < 1e-12);
  });

  it('without pricing, refuses only once recorded spend reaches maxUsd', () => {
    const ledger = new BudgetLedger({ maxUsd: 0.01, maxTokens: 1_000_000 });
    const first = ledger.reserve(ask('hi'));
    assert.ok(first.ok);
    assert.ok(ledger.settle(first.value, { inputTokens: 10, outputTokens: 10 }, 0.01).ok);
    const second = ledger.reserve(ask('hi'));
    assert.ok(!second.ok);
    assert.equal(second.error.code, 'BUDGET_EXCEEDED');
  });

  it('settle records real usage and frees the reservation', () => {
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 10_000 });
    const r = ledger.reserve(ask('abcd', 500));
    assert.ok(r.ok);
    assert.ok(ledger.settle(r.value, { inputTokens: 7, outputTokens: 20 }, 0.002).ok);
    assert.deepEqual(ledger.snapshot(), { spentUsd: 0.002, usedTokens: 27, reservedUsd: 0, reservedTokens: 0, calls: 1, refused: 0 });
  });

  it('does not trust invalid provider usage: charges the reservation and returns UPSTREAM', () => {
    const bad: Array<[number, number, number]> = [[-1, 5, 0.1], [1, Number.NaN, 0.1], [1.5, 1, 0.1], [1, 1, -0.5], [1, 1, Infinity]];
    for (const [inputTokens, outputTokens, cost] of bad) {
      const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 10_000, pricing });
      const r = ledger.reserve(ask('abcd', 100));
      assert.ok(r.ok);
      const settled = ledger.settle(r.value, { inputTokens, outputTokens }, cost);
      assert.ok(!settled.ok);
      assert.equal(settled.error.code, 'UPSTREAM');
      const snap = ledger.snapshot();
      assert.equal(snap.usedTokens, 101);
      assert.equal(snap.spentUsd, r.value.usd);
      assert.ok(Number.isFinite(snap.spentUsd));
    }
  });

  it('release frees a reservation without charging', () => {
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 200 });
    const r = ledger.reserve(ask('abcd', 100));
    assert.ok(r.ok);
    ledger.release(r.value);
    assert.deepEqual(ledger.snapshot(), { spentUsd: 0, usedTokens: 0, reservedUsd: 0, reservedTokens: 0, calls: 0, refused: 0 });
  });
});

describe('withBudget', () => {
  it('accumulates cost and tokens across calls', async () => {
    const fake = new FakeLlmProvider([
      { text: 'one', usage: { inputTokens: 100, outputTokens: 20 }, costUsd: 0.0006 },
      { text: 'two', usage: { inputTokens: 200, outputTokens: 30 }, costUsd: 0.00105 },
    ]);
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 10_000 });
    const llm = withBudget(fake, ledger);
    assert.equal(llm.name, 'fake');
    const a = await llm.complete(ask('first'));
    const b = await llm.complete(ask('second'));
    assert.ok(a.ok && b.ok);
    assert.equal(a.value.text, 'one');
    const snap = ledger.snapshot();
    assert.equal(snap.calls, 2);
    assert.equal(snap.usedTokens, 350);
    assert.ok(Math.abs(snap.spentUsd - 0.00165) < 1e-12);
    assert.equal(snap.reservedTokens, 0);
  });

  it('refuses past the cap without calling the provider', async () => {
    const fake = new FakeLlmProvider([{ text: 'ok', usage: { inputTokens: 900, outputTokens: 50 } }]);
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 1000 });
    const llm = withBudget(fake, ledger);
    assert.ok((await llm.complete(ask('hi', 10))).ok);
    const refused = await llm.complete(ask('hi', 100));
    assert.ok(!refused.ok);
    assert.equal(refused.error.code, 'BUDGET_EXCEEDED');
    assert.equal(fake.requests.length, 1);
  });

  it('holds reservations for in-flight calls so concurrent calls cannot overshoot together', async () => {
    let finish: () => void = () => {};
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const fake = new FakeLlmProvider(async () => { await gate; return 'done'; });
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 240 });
    const llm = withBudget(fake, ledger);
    const first = llm.complete(ask('hi', 120));
    const second = await llm.complete(ask('hi', 120)); // 121 + 121 > 240 while the first is in flight
    assert.ok(!second.ok);
    assert.equal(second.error.code, 'BUDGET_EXCEEDED');
    finish();
    assert.ok((await first).ok);
    assert.equal(ledger.snapshot().reservedTokens, 0);
  });

  it('releases the reservation when the provider fails, and passes the error through', async () => {
    const fake = new FakeLlmProvider([new ForgeError('RATE_LIMITED', 'slow down', { retryAfterMs: 1000 })]);
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 1000 });
    const result = await withBudget(fake, ledger).complete(ask('hi'));
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'RATE_LIMITED');
    assert.deepEqual(ledger.snapshot(), { spentUsd: 0, usedTokens: 0, reservedUsd: 0, reservedTokens: 0, calls: 0, refused: 0 });
  });

  it('releases the reservation and rethrows when the provider throws', async () => {
    const fake = new FakeLlmProvider(() => { throw new Error('bug'); });
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 1000 });
    await assert.rejects(withBudget(fake, ledger).complete(ask('hi')), /bug/);
    assert.equal(ledger.snapshot().reservedTokens, 0);
  });

  it('turns invalid provider usage into an UPSTREAM error', async () => {
    const fake = new FakeLlmProvider([{ text: 'x', usage: { inputTokens: -10, outputTokens: 1 } }]);
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 1000 });
    const result = await withBudget(fake, ledger).complete(ask('abcd', 10));
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(ledger.snapshot().usedTokens, 11);
  });
});
