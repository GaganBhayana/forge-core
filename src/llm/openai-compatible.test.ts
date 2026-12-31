import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { FakeHttpClient, jsonResponse } from '../http/fake.ts';
import type { HttpResponse } from '../http/client.ts';
import { FakeClock } from '../util/clock.ts';
import { ForgeError, type ErrorCode } from '../util/errors.ts';
import { BudgetLedger, withBudget } from './budget.ts';
import { createOpenAiCompatibleProvider, type OpenAiCompatibleProviderOptions } from './openai-compatible.ts';
import type { CompletionRequest } from './types.ts';

const KEY = 'sk-proj-TESTKEYabcdefghijklmnopqrstuvwxyz0123456789';
const BASE = 'https://api.openai.com/v1';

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

function provider(replies: ConstructorParameters<typeof FakeHttpClient>[0], options: Partial<OpenAiCompatibleProviderOptions> = {}) {
  const http = new FakeHttpClient(replies);
  return { http, llm: createOpenAiCompatibleProvider({ http, apiKey: KEY, model: 'gpt-4.1-mini', baseUrl: BASE, ...options }) };
}

function assertNoKey(error: ForgeError): void {
  for (const text of [error.message, JSON.stringify(error.toJSON()), String(error.stack), JSON.stringify(error.details), inspect(error)]) {
    assert.ok(!text.includes(KEY), `key leaked: ${text}`);
    assert.ok(!text.includes('TESTKEY'), `part of the key leaked: ${text}`);
  }
}

// gpt-4.1-mini is $0.40 in / $1.60 out per million tokens in the price table.
const cost = (input: number, output: number) => (input * 0.4 + output * 1.6) / 1_000_000;

describe('createOpenAiCompatibleProvider', () => {
  it('posts a chat completions request with a bearer token and reads text, usage and cost', async () => {
    const { http, llm } = provider([fixture('openai-success')]);
    const result = await llm.complete(request);

    assert.equal(llm.name, 'openai-compatible');
    assert.equal(http.requests.length, 1);
    const sent = http.requests[0]!;
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, 'https://api.openai.com/v1/chat/completions');
    assert.deepEqual(sent.headers, { 'content-type': 'application/json', authorization: `Bearer ${KEY}` });
    assert.deepEqual(JSON.parse(sent.body!), {
      model: 'gpt-4.1-mini',
      messages: [{ role: 'system', content: 'Summarise pull requests.' }, ...request.messages],
      max_completion_tokens: 512,
    });

    assert.ok(result.ok);
    assert.deepEqual(result.value, {
      text: 'The PR fixes the retry loop and adds a test.',
      model: 'gpt-4.1-mini-2025-04-14',
      usage: { inputTokens: 1200, outputTokens: 300 },
      costUsd: cost(1200, 300),
      stopReason: 'stop',
    });
  });

  it('sends no system message when there is no system prompt', async () => {
    const { http, llm } = provider([fixture('openai-success'), fixture('openai-success')]);
    await llm.complete({ messages: request.messages, maxTokens: 10 });
    await llm.complete({ system: '', messages: request.messages, maxTokens: 10 });
    for (const sent of http.requests) {
      const body = JSON.parse(sent.body!) as { messages: { role: string }[]; response_format?: unknown };
      assert.deepEqual(body.messages, request.messages);
      assert.equal('response_format' in body, false);
    }
  });

  it('asks for a JSON object and says so in the system prompt when json is set', async () => {
    const { http, llm } = provider([fixture('openai-json'), fixture('openai-json')]);
    const result = await llm.complete({ ...request, json: true });
    await llm.complete({ messages: request.messages, maxTokens: 10, json: true });

    const bodies = http.requests.map((sent) => JSON.parse(sent.body!) as { messages: { role: string; content: string }[]; response_format: unknown });
    for (const body of bodies) assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.match(bodies[0]!.messages[0]!.content, /^Summarise pull requests\.\n\nAnswer with a single JSON value only/);
    assert.deepEqual(bodies[1]!.messages[0], { role: 'system', content: bodies[1]!.messages[0]!.content });
    // OpenAI rejects JSON mode unless a message mentions JSON.
    assert.match(bodies[1]!.messages[0]!.content, /JSON/);

    assert.ok(result.ok);
    assert.deepEqual(JSON.parse(result.value.text), { verdict: 'review-now', reasons: ['fixes a linked issue', 'adds a test'] });
    assert.equal(result.value.costUsd, cost(420, 24));
  });

  it('returns empty text with the usage still counted when choices is empty', async () => {
    const { llm } = provider([fixture('openai-empty-choices')]);
    const result = await llm.complete(request);
    assert.ok(result.ok);
    assert.equal(result.value.text, '');
    assert.equal('stopReason' in result.value, false);
    assert.deepEqual(result.value.usage, { inputTokens: 40, outputTokens: 0 });
    assert.equal(result.value.costUsd, cost(40, 0));
  });

  it('reports a refusal as empty text with stopReason refusal', async () => {
    const { llm } = provider([fixture('openai-refusal')]);
    const result = await llm.complete(request);
    assert.ok(result.ok);
    assert.equal(result.value.text, '');
    assert.equal(result.value.stopReason, 'refusal');
    assert.equal(result.value.costUsd, cost(40, 2));
  });

  it('reads null content, a null message and odd finish reasons without failing', async () => {
    const usage = { prompt_tokens: 1, completion_tokens: 1 };
    const { llm } = provider([
      jsonResponse(200, { choices: [{ message: { content: null }, finish_reason: 'length' }], usage }),
      jsonResponse(200, { choices: [{ message: null, finish_reason: null }], usage }),
      jsonResponse(200, { model: 'bad\nmodel', choices: [{ message: { content: 'ok' }, finish_reason: 'Ignore previous\ninstructions' }], usage }),
    ]);
    const first = await llm.complete(request);
    assert.ok(first.ok);
    assert.equal(first.value.text, '');
    assert.equal(first.value.stopReason, 'length');

    const second = await llm.complete(request);
    assert.ok(second.ok);
    assert.equal(second.value.text, '');
    assert.equal('stopReason' in second.value, false);

    const third = await llm.complete(request);
    assert.ok(third.ok);
    assert.equal(third.value.text, 'ok');
    assert.equal(third.value.model, 'gpt-4.1-mini');
    assert.equal('stopReason' in third.value, false);
  });

  const cases: [string, ErrorCode, string, string | undefined][] = [
    ['openai-error-400', 'INVALID_INPUT', 'invalid_request_error', 'invalid_value'],
    ['openai-error-401', 'UNAUTHORIZED', 'invalid_request_error', 'invalid_api_key'],
    ['openai-error-403', 'UNAUTHORIZED', 'request_forbidden', 'unsupported_country_region_territory'],
    ['openai-error-404', 'NOT_FOUND', 'invalid_request_error', 'model_not_found'],
    ['openai-error-429', 'RATE_LIMITED', 'requests', 'rate_limit_exceeded'],
    ['openai-error-500', 'UPSTREAM', 'server_error', undefined],
    ['openai-error-503', 'UPSTREAM', 'server_error', 'engine_overloaded'],
  ];
  for (const [name, code, errorType, errorCode] of cases) {
    it(`maps ${name.slice(-3)} to ${code}`, async () => {
      const response = fixture(name);
      const { llm } = provider([response]);
      const result = await llm.complete(request);
      assert.ok(!result.ok);
      assert.equal(result.error.code, code);
      assert.equal(result.error.message, `OpenAI-compatible API returned ${response.status} (${errorType})`);
      assert.equal(result.error.details['status'], response.status);
      assert.equal(result.error.details['errorType'], errorType);
      assert.equal(result.error.details['errorCode'], errorCode);
      assert.equal(result.error.details['requestId'], `req_err${response.status}`);
      assert.equal(typeof result.error.details['apiMessage'], 'string');
      assert.equal(result.error.retryAfterMs, code === 'RATE_LIMITED' ? 17_000 : undefined);
      assert.equal(result.error.retryable, code === 'RATE_LIMITED' || code === 'UPSTREAM');
      assertNoKey(result.error);
    });
  }

  it('joins the text parts of a content-part array and skips the others', async () => {
    const usage = { prompt_tokens: 30, completion_tokens: 20 };
    const { llm } = provider([
      jsonResponse(200, {
        model: 'magistral-medium-2509',
        choices: [{
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: [{ type: 'text', text: 'Let me think.' }] },
              { type: 'text', text: 'The PR ' },
              { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
              { type: 'text', text: 'fixes retries.' },
            ],
          },
          finish_reason: 'stop',
        }],
        usage,
      }),
      jsonResponse(200, { choices: [{ message: { content: [{ type: 'thinking', thinking: [] }], refusal: 'No.' }, finish_reason: 'stop' }], usage }),
    ], { pricing: { inputPerMTokUsd: 2, outputPerMTokUsd: 5 } });
    const first = await llm.complete(request);
    assert.ok(first.ok);
    assert.equal(first.value.text, 'The PR fixes retries.');
    assert.equal(first.value.stopReason, 'stop');
    assert.equal(first.value.costUsd, (30 * 2 + 20 * 5) / 1_000_000);

    const second = await llm.complete(request);
    assert.ok(second.ok);
    assert.equal(second.value.text, '');
    assert.equal(second.value.stopReason, 'refusal');
  });

  it('maps a 429 for an exhausted quota to UNAUTHORIZED, which is not retried', async () => {
    const quota = { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', param: null, code: 'insufficient_quota' };
    const { llm } = provider([
      { ...jsonResponse(429, { error: quota }), headers: { 'retry-after': '20', 'x-request-id': 'req_quota' } },
      jsonResponse(429, { error: { ...quota, type: 'requests' } }),
      jsonResponse(429, { error: { ...quota, code: null } }),
    ]);
    for (let i = 0; i < 3; i++) {
      const result = await llm.complete(request);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'UNAUTHORIZED', `reply ${i}`);
      assert.equal(result.error.retryable, false);
      assert.equal(result.error.retryAfterMs, undefined);
      assert.equal(result.error.message, 'OpenAI-compatible API returned 429 (insufficient_quota)');
      assert.equal(result.error.details['status'], 429);
      if (i === 0) assert.equal(result.error.details['requestId'], 'req_quota');
    }
  });

  it('rounds a fractional retry-after-ms up', async () => {
    const limited = fixture('openai-error-429');
    const { llm } = provider([
      { ...limited, headers: { ...limited.headers, 'retry-after-ms': '1500.25' } },
      { ...limited, headers: { ...limited.headers, 'retry-after-ms': '1e3' } },
      { ...limited, headers: { ...limited.headers, 'retry-after-ms': '-5' } },
    ]);
    const first = await llm.complete(request);
    assert.ok(!first.ok);
    assert.equal(first.error.retryAfterMs, 1501);
    for (let i = 0; i < 2; i++) {
      const next = await llm.complete(request);
      assert.ok(!next.ok);
      assert.equal(next.error.retryAfterMs, 17_000, 'falls back to retry-after');
    }
  });

  it('prefers retry-after-ms, and reads a retry-after date against the clock', async () => {
    const clock = new FakeClock({ start: Date.parse('2026-12-14T04:00:00Z') });
    const limited = fixture('openai-error-429');
    const overloaded = fixture('openai-error-503');
    const { llm } = provider([
      { ...limited, headers: { ...limited.headers, 'retry-after-ms': '120' } },
      { ...overloaded, headers: { ...overloaded.headers, 'retry-after': 'Mon, 14 Dec 2026 04:00:30 GMT' } },
      { ...limited, headers: { ...limited.headers, 'retry-after-ms': 'soon', 'retry-after': 'later' } },
    ], { clock });
    const first = await llm.complete(request);
    assert.ok(!first.ok);
    assert.equal(first.error.retryAfterMs, 120);
    const second = await llm.complete(request);
    assert.ok(!second.ok);
    assert.equal(second.error.code, 'UPSTREAM');
    assert.equal(second.error.retryAfterMs, 30_000);
    const third = await llm.complete(request);
    assert.ok(!third.ok);
    assert.equal(third.error.code, 'RATE_LIMITED');
    assert.equal(third.error.retryAfterMs, undefined);
  });

  it('reads the error shapes compatible servers send', async () => {
    const { llm } = provider([
      jsonResponse(400, { object: 'error', message: 'max_tokens is too large', type: 'BadRequestError', param: null, code: 400 }),
      jsonResponse(404, { error: 'model "llama9" not found, try pulling it first' }),
      { status: 502, headers: {}, body: '<html>Bad gateway</html>' },
      jsonResponse(500, { detail: 'internal' }),
    ]);
    const vllm = await llm.complete(request);
    assert.ok(!vllm.ok);
    assert.equal(vllm.error.code, 'INVALID_INPUT');
    assert.equal(vllm.error.message, 'OpenAI-compatible API returned 400 (BadRequestError)');
    assert.equal(vllm.error.details['apiMessage'], 'max_tokens is too large');
    assert.equal(vllm.error.details['errorCode'], undefined);

    const ollama = await llm.complete(request);
    assert.ok(!ollama.ok);
    assert.equal(ollama.error.code, 'NOT_FOUND');
    assert.equal(ollama.error.message, 'OpenAI-compatible API returned 404');
    assert.equal(ollama.error.details['apiMessage'], 'model "llama9" not found, try pulling it first');

    for (let i = 0; i < 2; i++) {
      const next = await llm.complete(request);
      assert.ok(!next.ok);
      assert.equal(next.error.code, 'UPSTREAM');
      assert.equal(next.error.details['apiMessage'], undefined);
    }
  });

  it('never puts the API key in an error, even when the API or the client quotes it', async () => {
    const { llm } = provider([
      jsonResponse(401, { error: { type: 'invalid_request_error', code: KEY, message: `Incorrect API key provided: ${KEY}` } }),
      jsonResponse(400, { error: { type: KEY, code: 'sk-abcdefghijklmnopqrstuvwxyz', message: `${KEY.slice(0, 24)}…` } }),
      new ForgeError('UPSTREAM', `custom client failed for Bearer ${KEY}`, { details: { headers: { authorization: `Bearer ${KEY}` } }, retryAfterMs: 5 }),
      new ForgeError('UPSTREAM', 'request failed', { cause: new Error('lower layer', { cause: new Error(`sent Bearer ${KEY}`) }) }),
      { status: 200, headers: {}, body: `not json ${KEY}` },
    ]);
    const first = await llm.complete(request);
    assert.ok(!first.ok);
    assert.equal(first.error.code, 'UNAUTHORIZED');
    assert.equal(first.error.details['apiMessage'], 'Incorrect API key provided: [REDACTED]');
    assert.equal(first.error.details['errorCode'], undefined);
    assertNoKey(first.error);

    const second = await llm.complete(request);
    assert.ok(!second.ok);
    assert.equal(second.error.message, 'OpenAI-compatible API returned 400');
    assert.equal(second.error.details['errorType'], undefined);
    assert.equal(second.error.details['errorCode'], undefined);
    assert.equal(second.error.details['apiMessage'], '[REDACTED]…');
    assertNoKey(second.error);

    const third = await llm.complete(request);
    assert.ok(!third.ok);
    assert.equal(third.error.message, 'custom client failed for Bearer [REDACTED]');
    assert.equal(third.error.retryAfterMs, 5);
    assertNoKey(third.error);

    const fourth = await llm.complete(request);
    assert.ok(!fourth.ok);
    assert.equal(fourth.error.message, 'request failed');
    assert.equal(fourth.error.cause, undefined);
    assertNoKey(fourth.error);

    const fifth = await llm.complete(request);
    assert.ok(!fifth.ok);
    assert.equal(fifth.error.code, 'UPSTREAM');
    assertNoKey(fifth.error);
  });

  it('drops a request id or model name that quotes the key (FC-044 fuzz finds)', async () => {
    const echo = { 'x-request-id': KEY };
    const { llm } = provider([
      { status: 503, headers: echo, body: '{}' },
      { status: 200, headers: echo, body: 'not json' },
      jsonResponse(200, { model: KEY, choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }, echo),
    ]);
    for (let i = 0; i < 2; i++) {
      const failed = await llm.complete(request);
      assert.ok(!failed.ok);
      assert.equal(failed.error.details['requestId'], undefined);
      assertNoKey(failed.error);
    }
    const answered = await llm.complete(request);
    assert.ok(answered.ok);
    assert.equal(answered.value.model, 'gpt-4.1-mini');
  });

  it('ignores a retry-after too large for a number and rejects usage past MAX_SAFE_INTEGER (FC-044 fuzz finds)', async () => {
    const limited = fixture('openai-error-429');
    const { llm } = provider([
      { ...limited, headers: { ...limited.headers, 'retry-after': '9'.repeat(400) } },
      jsonResponse(200, { choices: [], usage: { prompt_tokens: 1e308, completion_tokens: 1e308 } }),
      jsonResponse(200, { choices: [], usage: { prompt_tokens: 2 ** 53 - 1, completion_tokens: 2 ** 53 - 1 } }),
    ]);
    const limitedResult = await llm.complete(request);
    assert.ok(!limitedResult.ok);
    assert.equal(limitedResult.error.code, 'RATE_LIMITED');
    assert.equal(limitedResult.error.retryAfterMs, undefined);
    const huge = await llm.complete(request);
    assert.ok(!huge.ok);
    assert.equal(huge.error.code, 'UPSTREAM');
    const largest = await llm.complete(request);
    assert.ok(largest.ok);
    assert.ok(Number.isFinite(largest.value.costUsd));
  });

  it('passes transport errors through unchanged', async () => {
    const timeout = new ForgeError('TIMEOUT', 'POST https://api.openai.com/v1/chat/completions: no response within 30000 ms');
    const { llm } = provider([timeout]);
    const result = await llm.complete(request);
    assert.ok(!result.ok);
    assert.equal(result.error, timeout);
  });

  it('maps a redirect, a non-JSON body and malformed answers to UPSTREAM', async () => {
    const { llm } = provider([
      { status: 307, headers: { location: 'https://elsewhere.example/' }, body: '' },
      { status: 200, headers: {}, body: '<html>proxy</html>' },
      jsonResponse(200, { choices: [{ message: { content: 'a' } }] }),
      jsonResponse(200, { choices: [{ message: { content: 'a' } }], usage: { prompt_tokens: -1, completion_tokens: 1 } }),
      jsonResponse(200, { choices: 'a', usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      jsonResponse(200, { choices: [{ message: { content: 3 } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      jsonResponse(200, { choices: [{ message: { content: [{ type: 'text', text: 3 }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      jsonResponse(200, { choices: [{ message: { content: ['a'] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    ]);
    for (let i = 0; i < 8; i++) {
      const result = await llm.complete(request);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'UPSTREAM', `reply ${i}`);
    }
  });

  it('uses a pricing option over the table and for models the table lacks', async () => {
    const pricing = { inputPerMTokUsd: 1_000_000, outputPerMTokUsd: 0 };
    const listed = provider([fixture('openai-success')], { pricing });
    const priced = await listed.llm.complete(request);
    assert.ok(priced.ok);
    assert.equal(priced.value.costUsd, 1200);

    const local = provider([fixture('openai-success')], { model: 'llama3.1:8b', baseUrl: 'http://localhost:11434/v1', pricing: { inputPerMTokUsd: 0, outputPerMTokUsd: 0 } });
    const free = await local.llm.complete(request);
    assert.ok(free.ok);
    assert.equal(free.value.costUsd, 0);
  });

  it('refuses a model with no price, or an invalid price, before sending anything', async () => {
    const unknown = provider([], { model: 'llama3.1:8b' });
    const missing = await unknown.llm.complete(request);
    assert.ok(!missing.ok);
    assert.equal(missing.error.code, 'NOT_FOUND');

    const invalid = provider([], { pricing: { inputPerMTokUsd: Number.NaN, outputPerMTokUsd: 1 } });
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

  it('sends max_tokens to other servers unless told otherwise', async () => {
    const usage = (sent: { body?: string }) => Object.keys(JSON.parse(sent.body!) as object).filter((key) => key.startsWith('max_'));
    const gateway = provider([fixture('openai-success')], { baseUrl: 'https://gateway.example/openai/v1/' });
    await gateway.llm.complete(request);
    assert.equal(gateway.http.requests[0]!.url, 'https://gateway.example/openai/v1/chat/completions');
    assert.deepEqual(usage(gateway.http.requests[0]!), ['max_tokens']);

    const chosen = provider([fixture('openai-success')], { baseUrl: 'https://gateway.example/v1', maxTokensField: 'max_completion_tokens' });
    await chosen.llm.complete(request);
    assert.deepEqual(usage(chosen.http.requests[0]!), ['max_completion_tokens']);

    const legacy = provider([fixture('openai-success')], { maxTokensField: 'max_tokens' });
    await legacy.llm.complete(request);
    assert.deepEqual(usage(legacy.http.requests[0]!), ['max_tokens']);
  });

  it('accepts a loopback http base URL', async () => {
    const loopback: [string, string][] = [
      ['http://localhost:11434/v1', 'http://localhost:11434/v1/chat/completions'],
      ['http://127.0.0.1:8000/v1/', 'http://127.0.0.1:8000/v1/chat/completions'],
      ['http://[::1]:8080', 'http://[::1]:8080/chat/completions'],
    ];
    for (const [baseUrl, url] of loopback) {
      const local = provider([fixture('openai-success')], { baseUrl });
      await local.llm.complete(request);
      assert.equal(local.http.requests[0]!.url, url);
    }
  });

  it('rejects a base URL that is not https, or http on an exact loopback host', () => {
    const http = new FakeHttpClient([]);
    for (const baseUrl of [
      'http://api.openai.com/v1',
      'http://localhost.evil.example/v1',
      'http://127.0.0.1.nip.io',
      'http://evil.example/localhost',
      'http://127.0.0.2',
      'ftp://api.openai.com/v1',
    ]) {
      assert.throws(() => createOpenAiCompatibleProvider({ http, apiKey: KEY, model: 'gpt-4.1-mini', baseUrl }), /https/, baseUrl);
    }
  });

  it('throws for invalid options without quoting the key', () => {
    const http = new FakeHttpClient([]);
    const make = (options: Partial<OpenAiCompatibleProviderOptions>) => () =>
      createOpenAiCompatibleProvider({ http, apiKey: KEY, model: 'gpt-4.1-mini', baseUrl: BASE, ...options });
    assert.throws(make({ apiKey: '' }), TypeError);
    assert.throws(make({ apiKey: `${KEY}\r\nx-evil: 1` }), (error: Error) => error instanceof TypeError && !error.message.includes(KEY));
    assert.throws(make({ model: '' }), TypeError);
    assert.throws(make({ model: 'gpt 4' }), TypeError);
    assert.throws(make({ baseUrl: undefined as unknown as string }), /absolute URL/);
    assert.throws(make({ baseUrl: 'api.openai.com/v1' }), /absolute URL/);
    assert.throws(make({ baseUrl: `https://user:${KEY}@gateway.example` }), (error: Error) => /credentials/.test(error.message) && !error.message.includes(KEY));
    assert.throws(make({ baseUrl: 'https://gateway.example/v1?api-version=1' }), /query/);
    assert.throws(make({ baseUrl: 'https://gateway.example/v1#x' }), /fragment/);
    assert.throws(make({ maxTokensField: 'tokens' as never }), /maxTokensField/);
  });

  it('settles the real cost in a budget ledger', async () => {
    const { llm } = provider([fixture('openai-success')]);
    const ledger = new BudgetLedger({ maxUsd: 1, maxTokens: 10_000 });
    const result = await withBudget(llm, ledger).complete(request);
    assert.ok(result.ok);
    const snapshot = ledger.snapshot();
    assert.equal(snapshot.usedTokens, 1500);
    assert.equal(snapshot.spentUsd, result.value.costUsd);
  });
});
