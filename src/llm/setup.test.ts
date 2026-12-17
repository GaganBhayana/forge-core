import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeHttpClient, jsonResponse } from '../http/fake.ts';
import type { HttpRequest } from '../http/client.ts';
import { FakeClock } from '../util/clock.ts';
import type { ForgeError } from '../util/errors.ts';
import { createProvider } from './setup.ts';
import type { CompletionRequest } from './types.ts';

const KEY = 'sk-test-SETUPKEY0123456789abcdefghijklmnop';
const env = { LLM_KEY: KEY };
const ask: CompletionRequest = { messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 };

const anthropicReply = () => jsonResponse(200, {
  model: 'claude-sonnet-5-5',
  content: [{ type: 'text', text: 'hello' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 10, output_tokens: 5 },
});

const openAiReply = () => jsonResponse(200, {
  model: 'llama-3.3-70b',
  choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

function issuePaths(error: ForgeError): string[] {
  return (error.details.issues as { path: string }[]).map((issue) => issue.path);
}

function assertNoKey(error: ForgeError): void {
  for (const text of [error.message, JSON.stringify(error.toJSON()), String(error.stack)]) {
    assert.doesNotMatch(text, /SETUPKEY|sk-test/);
  }
}

describe('createProvider', () => {
  it('builds an Anthropic provider that reads the key from the named variable', async () => {
    const http = new FakeHttpClient([anthropicReply()]);
    const setup = createProvider({ provider: 'anthropic', model: 'claude-sonnet-5-5', apiKeyEnv: 'LLM_KEY' }, { http, env });
    assert.ok(setup.ok);
    assert.equal(setup.value.provider.name, 'anthropic');
    assert.equal(setup.value.price.origin, 'table');
    assert.equal(setup.value.ledger, undefined);
    assert.equal(setup.value.cache, undefined);
    const reply = await setup.value.provider.complete(ask);
    assert.ok(reply.ok);
    assert.equal(reply.value.text, 'hello');
    const sent = http.requests[0] as HttpRequest;
    assert.equal(sent.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(sent.headers?.['x-api-key'], KEY);
  });

  it('builds an OpenAI-compatible provider with a base URL and a configured price', async () => {
    const http = new FakeHttpClient([openAiReply()]);
    const setup = createProvider({
      provider: 'openai-compatible',
      model: 'llama-3.3-70b',
      apiKeyEnv: 'LLM_KEY',
      baseUrl: 'http://localhost:8000/v1',
      pricing: { inputPerMTokUsd: 0, outputPerMTokUsd: 0 },
    }, { http, env });
    assert.ok(setup.ok);
    assert.equal(setup.value.provider.name, 'openai-compatible');
    assert.equal(setup.value.price.origin, 'override');
    const reply = await setup.value.provider.complete(ask);
    assert.ok(reply.ok);
    assert.equal(reply.value.costUsd, 0);
    const sent = http.requests[0] as HttpRequest;
    assert.equal(sent.url, 'http://localhost:8000/v1/chat/completions');
    assert.equal(sent.headers?.authorization, `Bearer ${KEY}`);
  });

  it('puts the budget outside the cache, so a hit costs nothing and a refusal sends nothing', async () => {
    const http = new FakeHttpClient([anthropicReply()]);
    const clock = new FakeClock();
    const setup = createProvider({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      apiKeyEnv: 'LLM_KEY',
      budget: { maxUsd: 1, maxTokens: 300 },
      cache: { maxEntries: 10, ttlMs: 60_000 },
    }, { http, env, clock });
    assert.ok(setup.ok);
    const { provider, ledger, cache } = setup.value;
    assert.ok(ledger && cache);

    assert.ok((await provider.complete(ask)).ok);
    const hit = await provider.complete(ask);
    assert.ok(hit.ok);
    assert.equal(hit.value.cached, true);
    assert.equal(ledger.snapshot().usedTokens, 15, 'the hit is not charged');
    assert.equal(ledger.snapshot().calls, 2);
    assert.deepEqual({ hits: cache.stats().hits, misses: cache.stats().misses }, { hits: 1, misses: 1 });

    const tooBig = await provider.complete({ ...ask, maxTokens: 1000 });
    assert.equal(!tooBig.ok && tooBig.error.code, 'BUDGET_EXCEEDED');
    assert.equal(http.requests.length, 1, 'only the first call reached the API');
    assert.equal(cache.stats().misses, 1, 'the refused call never reached the cache');
  });

  it('gives the budget the model price, so the dollar cap is checked before a call', async () => {
    const http = new FakeHttpClient([]);
    const setup = createProvider({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      apiKeyEnv: 'LLM_KEY',
      budget: { maxUsd: 0.0001, maxTokens: 1_000_000 },
    }, { http, env });
    assert.ok(setup.ok);
    assert.deepEqual(setup.value.ledger?.limits.pricing && {
      input: setup.value.ledger.limits.pricing.inputPerMTokUsd,
      output: setup.value.ledger.limits.pricing.outputPerMTokUsd,
    }, { input: 2, output: 10 });
    const reply = await setup.value.provider.complete(ask);
    assert.equal(!reply.ok && reply.error.code, 'BUDGET_EXCEEDED');
    assert.equal(http.requests.length, 0);
  });

  it('names a missing or empty key variable and never shows a value', () => {
    const http = new FakeHttpClient([]);
    for (const vars of [{}, { LLM_KEY: '' }]) {
      const setup = createProvider({ provider: 'anthropic', model: 'claude-sonnet-5-5', apiKeyEnv: 'LLM_KEY' }, { http, env: vars });
      assert.equal(setup.ok, false);
      assert.ok(!setup.ok);
      assert.equal(setup.error.code, 'INVALID_INPUT');
      assert.equal(setup.error.message, 'environment variable LLM_KEY is not set');
      assert.deepEqual(setup.error.details, { apiKeyEnv: 'LLM_KEY' });
    }
  });

  it('does not read inherited properties as variables', () => {
    const setup = createProvider(
      { provider: 'anthropic', model: 'claude-sonnet-5-5', apiKeyEnv: 'LLM_KEY' },
      { http: new FakeHttpClient([]), env: Object.create({ LLM_KEY: KEY }) as Record<string, string> },
    );
    assert.equal(!setup.ok && setup.error.message, 'environment variable LLM_KEY is not set');
  });

  it('refuses an API key pasted as the variable name without quoting it', () => {
    // Groq and Fireworks keys are letters, digits and underscores, like a variable name.
    for (const pasted of ['gsk_aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9fG1hJ3kL5mN', 'fw_3ZaBcD9eFgH2iJkL', 'toString']) {
      const setup = createProvider(
        { provider: 'openai-compatible', model: 'llama-3.3-70b', apiKeyEnv: pasted, baseUrl: 'https://llm.example.com/v1', pricing: { inputPerMTokUsd: 1, outputPerMTokUsd: 1 } },
        { http: new FakeHttpClient([]), env: {} },
      );
      assert.ok(!setup.ok);
      assert.equal(setup.error.message, 'invalid provider config');
      assert.deepEqual(issuePaths(setup.error), ['apiKeyEnv']);
      for (const text of [setup.error.message, JSON.stringify(setup.error.toJSON()), String(setup.error.stack)]) {
        assert.equal(text.includes(pasted), false);
      }
    }
  });

  it('rejects a key that cannot go in a header without quoting it', () => {
    const setup = createProvider(
      { provider: 'anthropic', model: 'claude-sonnet-5-5', apiKeyEnv: 'LLM_KEY' },
      { http: new FakeHttpClient([]), env: { LLM_KEY: `${KEY}\r\nx-evil: 1` } },
    );
    assert.ok(!setup.ok);
    assert.equal(setup.error.code, 'INVALID_INPUT');
    assert.equal(setup.error.message, 'environment variable LLM_KEY does not hold a valid API key');
    assertNoKey(setup.error);
  });

  it('reports every problem in an invalid config by path', () => {
    const setup = createProvider({
      provider: 'gemini',
      model: '',
      apiKeyEnv: 'sk-ant-literal-key',
      budget: { maxUsd: -1, maxTokens: 1.5 },
      cache: { maxEntries: 0, ttlMs: 1000 },
      apikeyEnv: 'typo',
    }, { http: new FakeHttpClient([]), env });
    assert.ok(!setup.ok);
    assert.equal(setup.error.code, 'INVALID_INPUT');
    assert.equal(setup.error.message, 'invalid provider config');
    assert.deepEqual(issuePaths(setup.error).sort(), [
      'apiKeyEnv', 'apikeyEnv', 'budget.maxTokens', 'budget.maxUsd', 'cache.maxEntries', 'model', 'provider',
    ]);
    assert.doesNotMatch(JSON.stringify(setup.error.toJSON()), /sk-ant-literal-key/, 'a key pasted into the config is not echoed');
  });

  it('rejects a config that is not an object', () => {
    for (const value of [null, undefined, 'anthropic', []]) {
      const setup = createProvider(value, { http: new FakeHttpClient([]), env });
      assert.equal(!setup.ok && setup.error.code, 'INVALID_INPUT');
    }
  });

  it('requires a base URL for openai-compatible', () => {
    const setup = createProvider({ provider: 'openai-compatible', model: 'gpt-4.1-mini', apiKeyEnv: 'LLM_KEY' }, { http: new FakeHttpClient([]), env });
    assert.ok(!setup.ok);
    assert.deepEqual(issuePaths(setup.error), ['baseUrl']);
  });

  it('reports an insecure base URL or unusable model as a config issue', () => {
    const http = new FakeHttpClient([]);
    const insecure = createProvider(
      { provider: 'openai-compatible', model: 'gpt-4.1-mini', apiKeyEnv: 'LLM_KEY', baseUrl: 'http://gateway.example.com/v1' },
      { http, env },
    );
    assert.ok(!insecure.ok);
    assert.equal(insecure.error.code, 'INVALID_INPUT');
    assert.deepEqual(issuePaths(insecure.error), ['baseUrl']);

    const model = createProvider(
      { provider: 'anthropic', model: 'claude sonnet', apiKeyEnv: 'LLM_KEY', pricing: { inputPerMTokUsd: 1, outputPerMTokUsd: 1 } },
      { http, env },
    );
    assert.ok(!model.ok);
    assert.deepEqual(issuePaths(model.error), ['model']);
  });

  it('returns NOT_FOUND for a model with no price before anything is sent, naming the pricing key', () => {
    const http = new FakeHttpClient([]);
    const setup = createProvider(
      { provider: 'openai-compatible', model: 'llama-3.3-70b', apiKeyEnv: 'LLM_KEY', baseUrl: 'https://llm.example.com/v1' },
      { http, env },
    );
    assert.ok(!setup.ok);
    assert.equal(setup.error.code, 'NOT_FOUND');
    assert.equal(setup.error.message, 'no price for this model; add pricing to the provider config');
    assert.deepEqual(setup.error.details, { provider: 'openai', model: 'llama-3.3-70b' });
    assert.equal(http.requests.length, 0);
  });

  it('reports an unusable model as a config issue even without pricing', () => {
    const setup = createProvider(
      { provider: 'anthropic', model: 'claude sonnet', apiKeyEnv: 'LLM_KEY' },
      { http: new FakeHttpClient([]), env },
    );
    assert.ok(!setup.ok);
    assert.equal(setup.error.code, 'INVALID_INPUT');
    assert.deepEqual(issuePaths(setup.error), ['model']);
  });
});
