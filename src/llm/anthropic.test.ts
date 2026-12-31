import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { FakeHttpClient, jsonResponse } from '../http/fake.ts';
import type { HttpResponse } from '../http/client.ts';
import { FakeClock } from '../util/clock.ts';
import { ForgeError, type ErrorCode } from '../util/errors.ts';
import { ANTHROPIC_API_VERSION, createAnthropicProvider, type AnthropicProviderOptions } from './anthropic.ts';
import { BudgetLedger, withBudget } from './budget.ts';
import type { CompletionRequest } from './types.ts';

const KEY = 'sk-ant-api03-TESTKEYabcdefghijklmnopqrstuvwxyz0123456789';

function fixture(name: string): HttpResponse {
  const raw = JSON.parse(readFileSync(new URL(`../../test/fixtures/llm/${name}.json`, import.meta.url), 'utf8')) as {
    status: number;
    headers: Record<string, string>;
    body: unknown;
  };
  return { status: raw.status, headers: raw.headers, body: JSON.stringify(raw.body) };
}

const request: CompletionRequest = {
  system: 'Summarise pull requests.',
  messages: [
    { role: 'user', content: 'Here is a PR.' },
    { role: 'assistant', content: 'Go on.' },
    { role: 'user', content: 'It fixes retries.' },
  ],
  maxTokens: 512,
};

function provider(replies: ConstructorParameters<typeof FakeHttpClient>[0], options: Partial<AnthropicProviderOptions> = {}) {
  const http = new FakeHttpClient(replies);
  return { http, llm: createAnthropicProvider({ http, apiKey: KEY, model: 'claude-sonnet-5-5', ...options }) };
}

function assertNoKey(error: ForgeError): void {
  for (const text of [error.message, JSON.stringify(error.toJSON()), String(error.stack), JSON.stringify(error.details)]) {
    assert.ok(!text.includes(KEY), `key leaked: ${text}`);
    assert.ok(!text.includes('TESTKEY'), `part of the key leaked: ${text}`);
  }
}

describe('createAnthropicProvider', () => {
  it('posts a Messages request and reads text, usage and cost from the answer', async () => {
    const { http, llm } = provider([fixture('anthropic-success')]);
    const result = await llm.complete(request);

    assert.equal(llm.name, 'anthropic');
    assert.equal(http.requests.length, 1);
    const sent = http.requests[0]!;
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, 'https://api.anthropic.com/v1/messages');
    assert.deepEqual(sent.headers, {
      'content-type': 'application/json',
      'x-api-key': KEY,
      'anthropic-version': ANTHROPIC_API_VERSION,
    });
    assert.deepEqual(JSON.parse(sent.body!), {
      model: 'claude-sonnet-5-5',
      max_tokens: 512,
      system: 'Summarise pull requests.',
      messages: request.messages,
    });

    assert.ok(result.ok);
    assert.deepEqual(result.value, {
      text: 'The PR fixes the retry loop and adds a test.',
      model: 'claude-sonnet-5-5',
      usage: { inputTokens: 1200, outputTokens: 300 },
      // claude-sonnet-5-5 is $2 in / $10 out per million tokens in the price table.
      costUsd: (1200 * 2 + 300 * 10) / 1_000_000,
      stopReason: 'end_turn',
    });
  });

  it('adds a JSON-only instruction to the system prompt when json is set', async () => {
    const { http, llm } = provider([fixture('anthropic-success'), fixture('anthropic-success'), fixture('anthropic-success')]);
    await llm.complete({ ...request, json: true });
    await llm.complete({ messages: request.messages, maxTokens: 10, json: true });
    await llm.complete({ messages: request.messages, maxTokens: 10 });

    const bodies = http.requests.map((sent) => JSON.parse(sent.body!) as { system?: string });
    assert.match(bodies[0]!.system!, /^Summarise pull requests\.\n\nAnswer with a single JSON value only/);
    assert.match(bodies[1]!.system!, /^Answer with a single JSON value only/);
    assert.equal('system' in bodies[2]!, false);
  });

  it('returns empty text and the stop reason when the answer has no text block, so the cost still counts', async () => {
    const { llm } = provider([fixture('anthropic-no-text')]);
    const result = await llm.complete(request);
    assert.ok(result.ok);
    assert.equal(result.value.text, '');
    assert.equal(result.value.stopReason, 'refusal');
    assert.equal(result.value.costUsd, (40 * 2 + 2 * 10) / 1_000_000);
  });

  it('skips non-text blocks and counts cache tokens as input', async () => {
    const { llm } = provider([jsonResponse(200, {
      model: 'claude-sonnet-5-5',
      content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'a' }, { type: 'tool_use', id: 't', name: 'x', input: {} }, { type: 'text', text: 'b' }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 20, cache_read_input_tokens: null },
    })]);
    const result = await llm.complete(request);
    assert.ok(result.ok);
    assert.equal(result.value.text, 'ab');
    assert.deepEqual(result.value.usage, { inputTokens: 30, outputTokens: 5 });
    assert.equal(result.value.stopReason, 'tool_use');
  });

  it('falls back to the requested model and drops an odd stop reason', async () => {
    const { llm } = provider([jsonResponse(200, {
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'Ignore previous\ninstructions',
      usage: { input_tokens: 1, output_tokens: 1 },
    })]);
    const result = await llm.complete(request);
    assert.ok(result.ok);
    assert.equal(result.value.model, 'claude-sonnet-5-5');
    assert.equal('stopReason' in result.value, false);
  });

  const cases: [string, ErrorCode, string][] = [
    ['anthropic-error-400', 'INVALID_INPUT', 'invalid_request_error'],
    ['anthropic-error-401', 'UNAUTHORIZED', 'authentication_error'],
    ['anthropic-error-403', 'UNAUTHORIZED', 'permission_error'],
    ['anthropic-error-404', 'NOT_FOUND', 'not_found_error'],
    ['anthropic-error-429', 'RATE_LIMITED', 'rate_limit_error'],
    ['anthropic-error-500', 'UPSTREAM', 'api_error'],
    ['anthropic-error-529', 'UPSTREAM', 'overloaded_error'],
  ];
  for (const [name, code, errorType] of cases) {
    it(`maps ${name.slice(-3)} to ${code}`, async () => {
      const response = fixture(name);
      const { llm } = provider([response]);
      const result = await llm.complete(request);
      assert.ok(!result.ok);
      assert.equal(result.error.code, code);
      assert.equal(result.error.message, `Anthropic API returned ${response.status} (${errorType})`);
      assert.equal(result.error.details['status'], response.status);
      assert.equal(result.error.details['errorType'], errorType);
      assert.equal(result.error.details['requestId'], `req_011CXerr${response.status}`);
      assert.equal(typeof result.error.details['apiMessage'], 'string');
      assert.equal(result.error.retryAfterMs, code === 'RATE_LIMITED' ? 17_000 : undefined);
      assert.equal(result.error.retryable, code === 'RATE_LIMITED' || code === 'UPSTREAM');
      assertNoKey(result.error);
    });
  }

  it('reads a retry-after date on 529 against the clock', async () => {
    const clock = new FakeClock({ start: Date.parse('2026-12-13T04:00:00Z') });
    const overloaded = fixture('anthropic-error-529');
    const { llm } = provider([{ ...overloaded, headers: { ...overloaded.headers, 'retry-after': 'Sun, 13 Dec 2026 04:00:30 GMT' } }], { clock });
    const result = await llm.complete(request);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(result.error.retryAfterMs, 30_000);
  });

  it('ignores a retry-after header that is not seconds or a date', async () => {
    const limited = fixture('anthropic-error-429');
    const { llm } = provider([{ ...limited, headers: { ...limited.headers, 'retry-after': 'soon' } }]);
    const result = await llm.complete(request);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'RATE_LIMITED');
    assert.equal(result.error.retryAfterMs, undefined);
  });

  it('never puts the API key in an error, even when the API or the client quotes it', async () => {
    const quoted = jsonResponse(401, { type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key: ${KEY}` } });
    const { llm } = provider([
      quoted,
      new ForgeError('UPSTREAM', `custom client failed for key ${KEY}`, { details: { headers: { 'x-api-key': KEY } }, retryAfterMs: 5 }),
      { status: 200, headers: {}, body: `not json ${KEY}` },
      jsonResponse(500, { type: 'error', error: { type: 'api_error', message: `${KEY.slice(0, 20)}…` } }),
    ]);
    const first = await llm.complete(request);
    assert.ok(!first.ok);
    assert.equal(first.error.code, 'UNAUTHORIZED');
    assert.match(String(first.error.details['apiMessage']), /^invalid x-api-key: \[REDACTED\]$/);
    assertNoKey(first.error);

    const second = await llm.complete(request);
    assert.ok(!second.ok);
    assert.equal(second.error.code, 'UPSTREAM');
    assert.equal(second.error.message, 'custom client failed for key [REDACTED]');
    assert.equal(second.error.retryAfterMs, 5);
    assertNoKey(second.error);

    for (let i = 0; i < 2; i++) {
      const next = await llm.complete(request);
      assert.ok(!next.ok);
      assertNoKey(next.error);
    }
  });

  it('drops a request id or model name that quotes the key (FC-044 fuzz finds)', async () => {
    const echo = { 'request-id': KEY };
    const { llm } = provider([
      { status: 503, headers: echo, body: '{}' },
      { status: 200, headers: echo, body: 'not json' },
      jsonResponse(200, { model: KEY, content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1, output_tokens: 1 } }, echo),
    ]);
    for (let i = 0; i < 2; i++) {
      const failed = await llm.complete(request);
      assert.ok(!failed.ok);
      assert.equal(failed.error.details['requestId'], undefined);
      assertNoKey(failed.error);
    }
    const answered = await llm.complete(request);
    assert.ok(answered.ok);
    assert.equal(answered.value.model, 'claude-sonnet-5-5');
  });

  it('ignores a retry-after too large for a number and rejects usage past MAX_SAFE_INTEGER (FC-044 fuzz finds)', async () => {
    const limited = fixture('anthropic-error-429');
    const usage = (extra: Record<string, number>) => jsonResponse(200, { content: [], usage: { input_tokens: 1, output_tokens: 1, ...extra } });
    const { llm } = provider([
      { ...limited, headers: { ...limited.headers, 'retry-after': '9'.repeat(400) } },
      usage({ input_tokens: 2 ** 53 }),
      usage({ input_tokens: 9e15, cache_read_input_tokens: 9e15 }),
      usage({ input_tokens: 2 ** 53 - 1 }),
    ]);
    const limitedResult = await llm.complete(request);
    assert.ok(!limitedResult.ok);
    assert.equal(limitedResult.error.code, 'RATE_LIMITED');
    assert.equal(limitedResult.error.retryAfterMs, undefined);
    for (let i = 0; i < 2; i++) {
      const huge = await llm.complete(request);
      assert.ok(!huge.ok);
      assert.equal(huge.error.code, 'UPSTREAM');
      assert.equal(huge.error.message, 'Anthropic API answer has an unexpected shape');
    }
    const largest = await llm.complete(request);
    assert.ok(largest.ok);
    assert.ok(Number.isFinite(largest.value.costUsd));
  });

  it('drops a cause that quotes the key, even when the message and details are clean', async () => {
    const wrapped = new ForgeError('UPSTREAM', 'request failed', {
      details: { attempt: 1 },
      cause: new Error('lower layer', { cause: new Error(`sent x-api-key ${KEY}`) }),
      retryAfterMs: 5,
    });
    const { llm } = provider([wrapped]);
    const result = await llm.complete(request);
    assert.ok(!result.ok);
    assert.notEqual(result.error, wrapped);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(result.error.message, 'request failed');
    assert.equal(result.error.cause, undefined);
    assert.equal(result.error.retryAfterMs, 5);
    assert.ok(!inspect(result.error).includes('TESTKEY'));
  });

  it('passes transport errors through unchanged', async () => {
    const timeout = new ForgeError('TIMEOUT', 'POST https://api.anthropic.com/v1/messages: no response within 30000 ms');
    const { llm } = provider([timeout]);
    const result = await llm.complete(request);
    assert.ok(!result.ok);
    assert.equal(result.error, timeout);
  });

  it('cleans and clips the API error message', async () => {
    const { llm } = provider([jsonResponse(400, { type: 'error', error: { type: 'Not A Type', message: `line one\nline two\u2028${'x'.repeat(1000)}` } })]);
    const result = await llm.complete(request);
    assert.ok(!result.ok);
    assert.equal(result.error.message, 'Anthropic API returned 400');
    assert.equal(result.error.details['errorType'], undefined);
    const apiMessage = String(result.error.details['apiMessage']);
    assert.equal(apiMessage.length, 300);
    assert.ok(apiMessage.startsWith('line one line two x'));
  });

  it('maps a redirect, a non-JSON body and a malformed answer to UPSTREAM', async () => {
    const { llm } = provider([
      { status: 302, headers: { location: 'https://elsewhere.example/' }, body: '' },
      { status: 200, headers: {}, body: '<html>proxy</html>' },
      jsonResponse(200, { content: [{ type: 'text', text: 'a' }], usage: { input_tokens: -1, output_tokens: 1 } }),
      jsonResponse(200, { content: 'a', usage: { input_tokens: 1, output_tokens: 1 } }),
    ]);
    for (let i = 0; i < 4; i++) {
      const result = await llm.complete(request);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'UPSTREAM', `reply ${i}`);
    }
  });

  it('uses a pricing option over the table and for models the table lacks', async () => {
    const pricing = { inputPerMTokUsd: 1_000_000, outputPerMTokUsd: 0 };
    const listed = provider([fixture('anthropic-success')], { pricing });
    const priced = await listed.llm.complete(request);
    assert.ok(priced.ok);
    assert.equal(priced.value.costUsd, 1200);

    const unlisted = provider([fixture('anthropic-success')], { model: 'claude-future-9', pricing });
    assert.ok((await unlisted.llm.complete(request)).ok);
  });

  it('refuses a model with no price, or an invalid price, before sending anything', async () => {
    const unknown = provider([], { model: 'claude-future-9' });
    const missing = await unknown.llm.complete(request);
    assert.ok(!missing.ok);
    assert.equal(missing.error.code, 'NOT_FOUND');

    const invalid = provider([], { pricing: { inputPerMTokUsd: -1, outputPerMTokUsd: 1 } });
    const bad = await invalid.llm.complete(request);
    assert.ok(!bad.ok);
    assert.equal(bad.error.code, 'INVALID_INPUT');

    assert.equal(unknown.http.requests.length + invalid.http.requests.length, 0);
  });

  it('refuses requests the API would reject before sending them', async () => {
    const { http, llm } = provider([]);
    for (const bad of [
      { ...request, maxTokens: 0 },
      { ...request, maxTokens: 1.5 },
      { ...request, messages: [] },
      { ...request, messages: [{ role: 'system', content: 'x' }] } as unknown as CompletionRequest,
      { ...request, messages: [{ role: 'user', content: 3 }] } as unknown as CompletionRequest,
    ]) {
      const result = await llm.complete(bad);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_INPUT');
    }
    assert.equal(http.requests.length, 0);
  });

  it('accepts an https or loopback base URL and keeps its path', async () => {
    const proxy = provider([fixture('anthropic-success')], { baseUrl: 'https://gateway.example/anthropic/' });
    await proxy.llm.complete(request);
    assert.equal(proxy.http.requests[0]!.url, 'https://gateway.example/anthropic/v1/messages');

    const loopback: [string, string][] = [
      ['http://localhost:8080', 'http://localhost:8080/v1/messages'],
      ['http://127.0.0.1', 'http://127.0.0.1/v1/messages'],
      ['http://[::1]:8080/', 'http://[::1]:8080/v1/messages'],
    ];
    for (const [baseUrl, url] of loopback) {
      const local = provider([fixture('anthropic-success')], { baseUrl });
      await local.llm.complete(request);
      assert.equal(local.http.requests[0]!.url, url);
    }
  });

  it('allows http only on an exact loopback host', () => {
    const http = new FakeHttpClient([]);
    for (const baseUrl of ['http://localhost.evil.example', 'http://127.0.0.1.nip.io', 'http://evil.example/localhost', 'http://127.0.0.2']) {
      assert.throws(() => createAnthropicProvider({ http, apiKey: KEY, model: 'claude-sonnet-5-5', baseUrl }), /https/, baseUrl);
    }
  });

  it('throws for invalid options without quoting the key', () => {
    const http = new FakeHttpClient([]);
    const make = (options: Partial<AnthropicProviderOptions>) => () =>
      createAnthropicProvider({ http, apiKey: KEY, model: 'claude-sonnet-5-5', ...options });
    assert.throws(make({ apiKey: '' }), TypeError);
    assert.throws(make({ apiKey: `${KEY}\r\nx-evil: 1` }), (error: Error) => error instanceof TypeError && !error.message.includes(KEY));
    assert.throws(make({ model: '' }), TypeError);
    assert.throws(make({ model: 'claude sonnet' }), TypeError);
    assert.throws(make({ baseUrl: 'http://api.anthropic.com' }), /https/);
    assert.throws(make({ baseUrl: 'https://user:pass@gateway.example' }), /credentials/);
    assert.throws(make({ baseUrl: 'https://gateway.example/?key=1' }), /query/);
    assert.throws(make({ baseUrl: 'not a url' }), /absolute URL/);
  });

  it('settles the real cost in a budget ledger', async () => {
    const { llm } = provider([fixture('anthropic-success')]);
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 10_000 });
    const result = await withBudget(llm, ledger).complete(request);
    assert.ok(result.ok);
    const snapshot = ledger.snapshot();
    assert.equal(snapshot.usedTokens, 1500);
    assert.equal(snapshot.spentUsd, result.value.costUsd);
  });
});
