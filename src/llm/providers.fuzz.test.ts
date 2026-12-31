import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { fuzzAsync, type FuzzCorpus } from '../../test/helpers/fuzz.ts';
import { FakeHttpClient } from '../http/fake.ts';
import { ERROR_CODES, ForgeError } from '../util/errors.ts';
import { FakeClock } from '../util/clock.ts';
import { createAnthropicProvider } from './anthropic.ts';
import { createOpenAiCompatibleProvider } from './openai-compatible.ts';
import type { CompletionRequest, LlmProvider } from './types.ts';

// The API key, which must never reach an error, and a marker planted in answers, which error
// messages and schema issues must never quote. The key matches no generic secret pattern, so
// only the adapters' own scrubbing can hide it.
const KEY = 'kx_FUZZ-key-31337';
const MARKER = 'QXZJ';
const MARKER_PARTS = /QX|XZ|ZJ/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const pricing = { inputPerMTokUsd: 3, outputPerMTokUsd: 15 };
const request: CompletionRequest = { system: 'Be brief.', messages: [{ role: 'user', content: 'Hello' }], maxTokens: 64, json: true };

// Each input is a status line, header lines, a blank line, then the body, as on the wire.
const reply = (status: number, body: unknown, headers: Record<string, string> = {}): string =>
  [String(status), ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), '', typeof body === 'string' ? body : JSON.stringify(body)].join('\n');

function parseReply(input: string): { status: number; headers: Record<string, string>; body: string } {
  const [head = '', ...rest] = input.split('\n\n');
  const [statusLine = '', ...headerLines] = head.split('\n');
  const status = /^\d{3}$/.test(statusLine) ? Number(statusLine) : 200;
  const headers: Record<string, string> = {};
  for (const line of headerLines) {
    const at = line.indexOf(':');
    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return { status, headers, body: rest.join('\n\n') };
}

const apiError = (type: string, message: string) => ({ type: 'error', error: { type, code: type, message } });
const errorSeeds = [
  reply(400, apiError('invalid_request_error', `bad ${MARKER} key ${KEY}`), { 'request-id': 'req_011abc', 'x-request-id': 'req_011abc' }),
  reply(401, apiError(KEY, `invalid x-api-key ${KEY}\n2026-01-01 forged log line`)),
  reply(429, apiError('rate_limit_error', 'slow down'), { 'retry-after': '30', 'retry-after-ms': '1500.5' }),
  reply(429, apiError('insufficient_quota', 'pay up')),
  reply(429, { error: 'busy' }, { 'retry-after': 'Wed, 31 Dec 2026 10:00:00 GMT' }),
  reply(529, apiError('overloaded_error', MARKER.repeat(200)), { 'retry-after': '9'.repeat(400) }),
  reply(503, { object: 'error', type: 'server_error', message: `down ${KEY}` }, { 'request-id': KEY, 'x-request-id': KEY }),
  reply(404, 'not json at all'),
  reply(302, '', { location: 'https://evil.example/' }),
];

const anthropicSeeds = [
  reply(200, {
    id: 'msg_1', model: 'claude-fuzz-1', content: [{ type: 'text', text: `{"a":"${MARKER}"}` }, { type: 'tool_use', id: 't' }, { type: 'text', text: '' }],
    stop_reason: 'end_turn', usage: { input_tokens: 12, output_tokens: 3, cache_creation_input_tokens: null, cache_read_input_tokens: 4 },
  }, { 'request-id': 'req_011CX' }),
  reply(200, { model: KEY, content: [], stop_reason: 'refusal', usage: { input_tokens: 1, output_tokens: 0 } }, { 'request-id': KEY }),
  reply(200, { content: [{ type: 'text' }], stop_reason: `${MARKER}\n`, usage: { input_tokens: 1.5, output_tokens: -1 } }),
  reply(200, { content: [{ type: 'text', text: 1 }], usage: { input_tokens: 9007199254740993, output_tokens: 1e308, cache_read_input_tokens: 1e308 } }),
  reply(200, { content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 9e15, output_tokens: 1, cache_read_input_tokens: 9e15 } }),
  reply(200, { __proto__: { polluted: MARKER }, content: { length: 1 }, usage: null }),
  reply(200, `{"content":[{"type":"text","text":"${MARKER}"}],"usage":{"input_tokens":1,"output_tokens":`),
  ...errorSeeds,
];

const openAiSeeds = [
  reply(200, {
    id: 'c1', model: 'gpt-fuzz-1', choices: [{ index: 0, message: { role: 'assistant', content: `{"a":"${MARKER}"}`, refusal: null }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 3 },
  }, { 'x-request-id': 'req_abc' }),
  reply(200, { model: KEY, choices: [{ message: { content: null, refusal: `no ${MARKER}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 0 } }, { 'x-request-id': KEY }),
  reply(200, { choices: [{ message: { content: [{ type: 'thinking', text: 'hm' }, { type: 'text', text: MARKER }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
  reply(200, { choices: [{ message: { content: { text: MARKER } } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
  reply(200, { choices: [], usage: { prompt_tokens: 1e308, completion_tokens: 1e308 } }),
  reply(200, { choices: [{ message: null, finish_reason: 'length' }], usage: { prompt_tokens: -1, completion_tokens: '1' } }),
  reply(200, `{"choices":[{"message":{"content":"${MARKER}"}}],"usage":{"prompt_tokens":1,`),
  ...errorSeeds,
];

const tokens = [MARKER, KEY, '\n\n', '\n', ': ', '{"', '":', '"text"', '"content"', '"usage"', 'null', '[]', '{}', '429', '200', '500', '1e308', '-1', '9'.repeat(30)];

/** The error codes a non-2xx status may map to (an OpenAI 429 is UNAUTHORIZED when the quota ran out). */
function codesFor(status: number, provider: string): readonly string[] {
  if (status === 429) return provider === 'openai-compatible' ? ['RATE_LIMITED', 'UNAUTHORIZED'] : ['RATE_LIMITED'];
  if (status === 401 || status === 403) return ['UNAUTHORIZED'];
  if (status === 404) return ['NOT_FOUND'];
  if (status >= 400 && status < 500) return ['INVALID_INPUT'];
  return ['UPSTREAM'];
}

/** Why an error breaks the documented contract, or undefined. */
function errorProblem(error: unknown, status: number, provider: string, api: string): string | undefined {
  if (!(error instanceof ForgeError) || !(ERROR_CODES as readonly string[]).includes(error.code)) return 'not a ForgeError';
  let shown: string;
  try {
    shown = `${error.message}\n${JSON.stringify(error)}\n${inspect(error, { depth: 8 })}`;
  } catch (caught) {
    return `the error cannot be logged: ${String(caught)}`;
  }
  if (shown.includes(KEY)) return 'the API key is in the error';
  if (status >= 200 && status < 300) {
    if (error.code !== 'UPSTREAM') return `a malformed answer is ${error.code}, not UPSTREAM`;
    if (error.message !== `${api} answer is not JSON` && error.message !== `${api} answer has an unexpected shape`) return 'an unexpected message';
  } else {
    if (!codesFor(status, provider).includes(error.code)) return `status ${status} mapped to ${error.code}`;
    if (!new RegExp(`^${api} returned ${status}(?: \\([A-Za-z][\\w.-]{0,63}\\))?$`).test(error.message)) return 'an unexpected message';
  }
  const { retryAfterMs, details } = error;
  if (retryAfterMs !== undefined && !(Number.isFinite(retryAfterMs) && retryAfterMs >= 0)) return `retryAfterMs is ${retryAfterMs}`;
  const { apiMessage, issues, requestId } = details as { apiMessage?: unknown; issues?: unknown; requestId?: unknown };
  if (apiMessage !== undefined && (typeof apiMessage !== 'string' || apiMessage.length > 300 || CONTROL.test(apiMessage))) return 'apiMessage is not one short line';
  if (issues !== undefined) {
    if (!Array.isArray(issues) || issues.length > 5) return 'more than 5 issues';
    if (issues.some((issue) => typeof issue !== 'string' || issue.length > 200 || MARKER_PARTS.test(issue))) return 'an issue quotes the answer';
  }
  if (requestId !== undefined && (typeof requestId !== 'string' || !/^[\w-]{1,128}$/.test(requestId))) return 'an odd request id';
  return undefined;
}

/** Why a completion breaks the documented contract, or undefined. */
function completionProblem(completion: { text: unknown; model: unknown; usage: { inputTokens: number; outputTokens: number }; costUsd: number; stopReason?: string }, status: number): string | undefined {
  if (status < 200 || status >= 300) return `status ${status} gave a completion`;
  if (typeof completion.text !== 'string') return 'text is not a string';
  if (typeof completion.model !== 'string' || !/^[\x21-\x7e]+$/.test(completion.model) || completion.model.includes(KEY)) return 'an odd or secret model name';
  const { inputTokens, outputTokens } = completion.usage;
  if (![inputTokens, outputTokens].every((n) => Number.isInteger(n) && n >= 0)) return 'token counts are not non-negative integers';
  if (!(Number.isFinite(completion.costUsd) && completion.costUsd >= 0)) return `costUsd is ${completion.costUsd}`;
  if (completion.stopReason !== undefined && !/^[a-z_]{1,40}$/.test(completion.stopReason)) return 'an odd stop reason';
  return undefined;
}

function target(make: (http: FakeHttpClient) => LlmProvider, api: string, reached: Set<string>) {
  return async (input: string): Promise<string | undefined> => {
    const { status, headers, body } = parseReply(input);
    const http = new FakeHttpClient(() => ({ status, headers, body }));
    const provider = make(http);
    const result = await provider.complete(request);
    if (http.requests.length !== 1) return `${http.requests.length} requests sent`;
    if (result.ok) {
      reached.add('ok');
      return completionProblem(result.value, status);
    }
    reached.add(status >= 200 && status < 300 ? 'malformed answer' : result.error.code);
    if (result.error.retryAfterMs !== undefined) reached.add('retry hint');
    if (result.error.details['apiMessage'] !== undefined) reached.add('api message');
    return errorProblem(result.error, status, provider.name, api);
  };
}

const clock = new FakeClock({ start: Date.parse('2026-12-31T09:00:00Z') });
const EXPECTED = ['INVALID_INPUT', 'NOT_FOUND', 'RATE_LIMITED', 'UNAUTHORIZED', 'UPSTREAM', 'api message', 'malformed answer', 'ok', 'retry hint'];

test('fuzz: the Anthropic adapter turns any answer into a completion or a safe error', async () => {
  const reached = new Set<string>();
  const corpus: FuzzCorpus = { seeds: anthropicSeeds, tokens, maxLength: 16_384 };
  const make = (http: FakeHttpClient) => createAnthropicProvider({ http, apiKey: KEY, model: 'claude-fuzz-1', pricing, clock });
  const report = await fuzzAsync({ ...corpus, name: 'anthropic', iterations: 3000, seed: 5022, timeLimitMs: 100, target: target(make, 'Anthropic API', reached) });
  assert.equal(report.failure, undefined);
  assert.deepEqual([...reached].sort(), EXPECTED);
});

test('fuzz: the OpenAI-compatible adapter turns any answer into a completion or a safe error', async () => {
  const reached = new Set<string>();
  const corpus: FuzzCorpus = { seeds: openAiSeeds, tokens, maxLength: 16_384 };
  const make = (http: FakeHttpClient) =>
    createOpenAiCompatibleProvider({ http, apiKey: KEY, model: 'gpt-fuzz-1', baseUrl: 'https://llm.example.com/v1', pricing, clock });
  const report = await fuzzAsync({ ...corpus, name: 'openai-compatible', iterations: 3000, seed: 5023, timeLimitMs: 100, target: target(make, 'OpenAI-compatible API', reached) });
  assert.equal(report.failure, undefined);
  assert.deepEqual([...reached].sort(), EXPECTED);
});
