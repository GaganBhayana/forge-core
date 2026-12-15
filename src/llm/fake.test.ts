import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeLlmProvider } from './fake.ts';
import { costOf, totalTokens } from './types.ts';
import { ForgeError } from '../util/errors.ts';

describe('costOf and totalTokens', () => {
  it('prices usage per million tokens', () => {
    assert.equal(costOf({ inputTokens: 1_000_000, outputTokens: 2_000_000 }, { inputPerMTokUsd: 3, outputPerMTokUsd: 15 }), 33);
    assert.equal(totalTokens({ inputTokens: 4, outputTokens: 6 }), 10);
  });
});

describe('FakeLlmProvider', () => {
  it('answers queued replies in order, estimates usage and records requests', async () => {
    const fake = new FakeLlmProvider(['abcdefgh'], { model: 'm1', pricing: { inputPerMTokUsd: 1_000_000, outputPerMTokUsd: 0 } });
    const request = { system: 'sys!', messages: [{ role: 'user' as const, content: 'abcd' }], maxTokens: 10, json: true };
    const result = await fake.complete(request);
    assert.ok(result.ok);
    assert.deepEqual(result.value, { text: 'abcdefgh', model: 'm1', usage: { inputTokens: 2, outputTokens: 2 }, costUsd: 2 });
    assert.deepEqual(fake.requests, [request]);
  });

  it('reports a stop reason only when the reply gives one', async () => {
    const fake = new FakeLlmProvider([{ text: '{"a":', stopReason: 'max_tokens' }, { text: 'done' }]);
    const cut = await fake.complete({ messages: [], maxTokens: 1 });
    const plain = await fake.complete({ messages: [], maxTokens: 1 });
    assert.ok(cut.ok && plain.ok);
    assert.equal(cut.value.stopReason, 'max_tokens');
    assert.ok(!('stopReason' in plain.value));
  });

  it('returns a queued ForgeError as a failure', async () => {
    const fake = new FakeLlmProvider([new ForgeError('TIMEOUT', 'too slow')]);
    const result = await fake.complete({ messages: [], maxTokens: 1 });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'TIMEOUT');
  });

  it('uses a handler with the call index', async () => {
    const fake = new FakeLlmProvider((_request, index) => `reply ${index}`);
    const a = await fake.complete({ messages: [], maxTokens: 1 });
    const b = await fake.complete({ messages: [], maxTokens: 1 });
    assert.ok(a.ok && b.ok);
    assert.equal(b.value.text, 'reply 1');
  });

  it('throws when no reply is queued, because the test expected fewer calls', async () => {
    await assert.rejects(new FakeLlmProvider([]).complete({ messages: [], maxTokens: 1 }), /no reply queued/);
  });
});
