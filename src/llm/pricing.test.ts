import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PRICE_TABLE, priceFor, type PriceOverrides } from './pricing.ts';
import { costOf } from './types.ts';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

describe('PRICE_TABLE', () => {
  it('gives every entry positive finite prices, a real asOf date and an https source', () => {
    assert.ok(PRICE_TABLE.length > 0);
    const today = new Date().toISOString().slice(0, 10);
    for (const entry of PRICE_TABLE) {
      const label = `${entry.provider}/${entry.model}`;
      for (const price of [entry.inputPerMTokUsd, entry.outputPerMTokUsd]) {
        assert.ok(Number.isFinite(price) && price > 0, `${label} has a positive price`);
      }
      assert.match(entry.asOf, ISO_DATE, `${label} asOf is YYYY-MM-DD`);
      assert.equal(new Date(`${entry.asOf}T00:00:00Z`).toISOString().slice(0, 10), entry.asOf, `${label} asOf is a real date`);
      assert.ok(entry.asOf <= today, `${label} asOf is not in the future`);
      assert.equal(new URL(entry.sourceUrl).protocol, 'https:', `${label} source is https`);
      assert.ok(entry.outputPerMTokUsd >= entry.inputPerMTokUsd, `${label} output costs at least input`);
    }
  });

  it('names each model id once per provider, snapshots included', () => {
    const seen = new Set<string>();
    for (const entry of PRICE_TABLE) {
      for (const id of [entry.model, ...(entry.snapshots ?? [])]) {
        const key = `${entry.provider}/${id}`;
        assert.ok(!seen.has(key), `${key} appears once`);
        seen.add(key);
      }
    }
  });

  it('is frozen so a caller cannot change shared prices', () => {
    assert.ok(Object.isFrozen(PRICE_TABLE));
    for (const entry of PRICE_TABLE) {
      assert.ok(Object.isFrozen(entry));
      if (entry.snapshots) assert.ok(Object.isFrozen(entry.snapshots));
    }
    assert.throws(() => {
      (PRICE_TABLE[0] as { inputPerMTokUsd: number }).inputPerMTokUsd = 0;
    }, TypeError);
  });
});

describe('priceFor', () => {
  it('returns the table price for a known model', () => {
    const result = priceFor('anthropic', 'claude-opus-5-5');
    assert.ok(result.ok);
    assert.equal(result.value.inputPerMTokUsd, 4);
    assert.equal(result.value.outputPerMTokUsd, 20);
    assert.equal(result.value.origin, 'table');
    assert.match(result.value.asOf ?? '', ISO_DATE);
    assert.equal(costOf({ inputTokens: 50_000, outputTokens: 15_000 }, result.value), 0.5);
  });

  it('resolves a dated snapshot id, as the API reports it, to its model', () => {
    const alias = priceFor('anthropic', 'claude-haiku-4-5');
    const snapshot = priceFor('anthropic', 'claude-haiku-4-5-20251001');
    assert.ok(alias.ok && snapshot.ok);
    assert.deepEqual(snapshot.value, alias.value);
    const openai = priceFor('openai', 'gpt-4o-mini-2024-07-18');
    assert.ok(openai.ok);
    assert.equal(openai.value.inputPerMTokUsd, 0.15);
  });

  it('does not guess a price for an unlisted dated id', () => {
    // gpt-4o-2024-05-13 was priced differently from later gpt-4o snapshots.
    const result = priceFor('openai', 'gpt-4o-2024-05-13');
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'NOT_FOUND');
  });

  it('returns NOT_FOUND for an unknown model or provider', () => {
    for (const [provider, model] of [
      ['anthropic', 'claude-unknown-9'],
      ['anthropic', 'CLAUDE-OPUS-5-5'],
      ['anthropic', ' claude-opus-5-5'],
      ['anthropic', ''],
      ['unknown', 'claude-opus-5-5'],
      ['openai', 'claude-opus-5-5'],
    ] as const) {
      const result = priceFor(provider, model);
      assert.ok(!result.ok, `${provider}/${model}`);
      assert.equal(result.error.code, 'NOT_FOUND');
      assert.equal(result.error.retryable, false);
    }
  });

  it('leaves models priced by prompt length out of the table, so they need an override', () => {
    for (const [provider, model] of [['anthropic', 'claude-haiku-5-5'], ['openai', 'gpt-6.2-sol']] as const) {
      assert.ok(!priceFor(provider, model).ok, `${provider}/${model}`);
      const result = priceFor(provider, model, { [provider]: { [model]: { inputPerMTokUsd: 0.5, outputPerMTokUsd: 2.5 } } });
      assert.ok(result.ok);
      assert.equal(result.value.origin, 'override');
    }
  });

  it('keeps the error message free of the requested names and bounds them in details', () => {
    const model = `evil\n${'x'.repeat(10_000)}`;
    const result = priceFor('anthropic', model);
    assert.ok(!result.ok);
    assert.ok(!result.error.message.includes('evil'));
    assert.equal(result.error.details['provider'], 'anthropic');
    assert.ok(String(result.error.details['model']).length <= 101);
  });

  it('prefers an override over the table, so a stale table price never blocks a run', () => {
    const overrides: PriceOverrides = { anthropic: { 'claude-opus-5-5': { inputPerMTokUsd: 3, outputPerMTokUsd: 18 } } };
    const result = priceFor('anthropic', 'claude-opus-5-5', overrides);
    assert.ok(result.ok);
    assert.deepEqual(result.value, { inputPerMTokUsd: 3, outputPerMTokUsd: 18, origin: 'override' });
  });

  it('prices a model the table does not know from an override, including a free local model', () => {
    const overrides: PriceOverrides = { openai: { 'llama-3-local': { inputPerMTokUsd: 0, outputPerMTokUsd: 0 } } };
    const result = priceFor('openai', 'llama-3-local', overrides);
    assert.ok(result.ok);
    assert.equal(result.value.origin, 'override');
    assert.equal(result.value.inputPerMTokUsd, 0);
  });

  it('applies an override for a model to its dated snapshot ids too', () => {
    const overrides: PriceOverrides = { anthropic: { 'claude-haiku-4-5': { inputPerMTokUsd: 0.8, outputPerMTokUsd: 4 } } };
    const result = priceFor('anthropic', 'claude-haiku-4-5-20251001', overrides);
    assert.ok(result.ok);
    assert.equal(result.value.origin, 'override');
    assert.equal(result.value.inputPerMTokUsd, 0.8);
  });

  it('lets an override for an exact snapshot win over one for its model', () => {
    const overrides: PriceOverrides = {
      anthropic: {
        'claude-haiku-4-5': { inputPerMTokUsd: 0.8, outputPerMTokUsd: 4 },
        'claude-haiku-4-5-20251001': { inputPerMTokUsd: 0.7, outputPerMTokUsd: 3.5 },
      },
    };
    const result = priceFor('anthropic', 'claude-haiku-4-5-20251001', overrides);
    assert.ok(result.ok);
    assert.equal(result.value.inputPerMTokUsd, 0.7);
  });

  it('falls back to the table when overrides cover other models or providers', () => {
    const overrides: PriceOverrides = { openai: { 'gpt-4.1': { inputPerMTokUsd: 1, outputPerMTokUsd: 2 } }, anthropic: {} };
    const result = priceFor('anthropic', 'claude-sonnet-5-5', overrides);
    assert.ok(result.ok);
    assert.equal(result.value.origin, 'table');
    assert.equal(result.value.inputPerMTokUsd, 2);
  });

  it('refuses an invalid override with INVALID_INPUT instead of using it or the table', () => {
    for (const bad of [
      { inputPerMTokUsd: -1, outputPerMTokUsd: 1 },
      { inputPerMTokUsd: 1, outputPerMTokUsd: Number.NaN },
      { inputPerMTokUsd: Number.POSITIVE_INFINITY, outputPerMTokUsd: 1 },
      { inputPerMTokUsd: '1', outputPerMTokUsd: 1 },
      { inputPerMTokUsd: 1 },
      null,
      'free',
    ]) {
      const overrides = { anthropic: { 'claude-opus-5-5': bad } } as unknown as PriceOverrides;
      const result = priceFor('anthropic', 'claude-opus-5-5', overrides);
      assert.ok(!result.ok, JSON.stringify(bad));
      assert.equal(result.error.code, 'INVALID_INPUT');
    }
  });

  it('refuses an invalid model-level override for a snapshot id and names the key to fix', () => {
    const overrides = { anthropic: { 'claude-haiku-4-5': { inputPerMTokUsd: -1, outputPerMTokUsd: 4 } } };
    const result = priceFor('anthropic', 'claude-haiku-4-5-20251001', overrides);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_INPUT');
    assert.equal(result.error.details['model'], 'claude-haiku-4-5-20251001');
    assert.equal(result.error.details['overrideKey'], 'claude-haiku-4-5');
  });

  it('returns INVALID_INPUT instead of throwing for malformed override containers', () => {
    for (const overrides of [null, 'free', 3, [], { anthropic: null }, { anthropic: 'x' }, { anthropic: [] }, { anthropic: 7 }]) {
      const result = priceFor('anthropic', 'claude-opus-5-5', overrides as unknown as PriceOverrides);
      assert.ok(!result.ok, JSON.stringify(overrides));
      assert.equal(result.error.code, 'INVALID_INPUT');
    }
  });

  it('ignores a malformed entry for another provider', () => {
    const result = priceFor('anthropic', 'claude-opus-5-5', { openai: null } as unknown as PriceOverrides);
    assert.ok(result.ok);
    assert.equal(result.value.origin, 'table');
  });

  it('copies the override so later changes to the caller object do not leak in', () => {
    const price = { inputPerMTokUsd: 1, outputPerMTokUsd: 2 };
    const result = priceFor('openai', 'm', { openai: { m: price } });
    assert.ok(result.ok);
    price.inputPerMTokUsd = 99;
    assert.equal(result.value.inputPerMTokUsd, 1);
  });

  it('ignores inherited keys such as __proto__ and constructor in names and overrides', () => {
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      assert.equal(priceFor(name, name).ok, false, name);
      assert.equal(priceFor('anthropic', name, {}).ok, false, name);
      assert.equal(priceFor('anthropic', name, { anthropic: {} }).ok, false, name);
    }
    const parsed = JSON.parse('{"__proto__": {"m": {"inputPerMTokUsd": 1, "outputPerMTokUsd": 2}}}') as PriceOverrides;
    const own = priceFor('__proto__', 'm', parsed);
    assert.ok(own.ok, 'an own __proto__ key from JSON is a real provider name');
    assert.equal(own.value.origin, 'override');
  });
});
