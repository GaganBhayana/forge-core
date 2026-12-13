import { inspect } from 'node:util';
import type { HttpClient, HttpResponse } from '../http/client.ts';
import { array, nullable, number, object, optional, parse, string } from '../schema/schema.ts';
import { systemClock, type Clock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';
import { REDACTED, redactString } from '../util/redact.ts';
import { err, ok, type Result } from '../util/result.ts';
import { priceFor, type ModelPrice } from './pricing.ts';
import { costOf, type Completion, type CompletionRequest, type LlmProvider, type Pricing } from './types.ts';

/** Options for {@link createAnthropicProvider}. */
export interface AnthropicProviderOptions {
  /** Sends the requests, for example `createFetchClient()`. */
  readonly http: HttpClient;
  /** Anthropic API key. Sent only in the `x-api-key` header; never written to errors. */
  readonly apiKey: string;
  /** Model ID as the API expects it, for example `claude-sonnet-5-5`. */
  readonly model: string;
  /** API root. Defaults to `https://api.anthropic.com`. Must be `https:`, or `http:` on a loopback host for tests. */
  readonly baseUrl?: string;
  /** Price of `model`. Wins over {@link PRICE_TABLE}; required for models the table does not list. */
  readonly pricing?: Pricing;
  /** Time source for `retry-after` dates. Defaults to the system clock. */
  readonly clock?: Clock;
}

/** The `anthropic-version` header the adapter sends. */
export const ANTHROPIC_API_VERSION = '2023-06-01';

const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const JSON_INSTRUCTION = 'Answer with a single JSON value only: no prose before or after it and no code fences.';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_API_MESSAGE = 300;
// Control characters and line breaks: they would let text from the API forge log lines.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

const responseSchema = object({
  model: optional(string({ min: 1, max: 200 })),
  content: array(object({ type: string({ max: 64 }), text: optional(string()) })),
  stop_reason: optional(nullable(string())),
  usage: object({
    input_tokens: number({ int: true, min: 0 }),
    output_tokens: number({ int: true, min: 0 }),
    cache_creation_input_tokens: optional(nullable(number({ int: true, min: 0 }))),
    cache_read_input_tokens: optional(nullable(number({ int: true, min: 0 }))),
  }),
});

/**
 * An {@link LlmProvider} for the Anthropic Messages API (`POST /v1/messages`).
 * `system`, `messages` and `maxTokens` map to the request body; with `json` set, an
 * instruction to answer with JSON only is added to the system prompt (the caller still
 * validates the text). Text blocks of the answer are joined; an answer with none has
 * empty `text` and its `stopReason` (for example `refusal`), so its cost still counts.
 * Cost comes from `pricing` or {@link priceFor}; a model with no price fails with
 * `NOT_FOUND` before anything is sent. HTTP errors map to `INVALID_INPUT` (400 and
 * other 4xx), `NOT_FOUND` (404), `UNAUTHORIZED` (401, 403), `RATE_LIMITED` (429, with
 * the `retry-after` hint) and `UPSTREAM` (529, 5xx, malformed answers). The API key
 * never appears in an error. Throws only for invalid options.
 */
export function createAnthropicProvider(options: AnthropicProviderOptions): LlmProvider {
  const { http, apiKey, model } = options;
  if (typeof apiKey !== 'string' || !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new TypeError('apiKey must be a non-empty string of visible ASCII characters');
  }
  if (typeof model !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(model)) {
    throw new TypeError('model must be 1–200 visible ASCII characters');
  }
  const url = `${checkBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL)}/v1/messages`;
  const clock = options.clock ?? systemClock;
  const price = priceFor('anthropic', model, options.pricing === undefined ? undefined : {
    // fromEntries defines an own property, so a model named "__proto__" stays a plain key.
    anthropic: Object.fromEntries([[model, options.pricing]]),
  });
  const scrub = (text: string): string => redactString(text.split(apiKey).join(REDACTED));

  return {
    name: 'anthropic',
    async complete(request) {
      if (!price.ok) return price;
      const body = requestBody(model, request);
      if (!body.ok) return body;
      const sent = await http.request({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_API_VERSION },
        body: body.value,
      });
      if (!sent.ok) return err(withoutKey(sent.error, apiKey, scrub));
      const response = sent.value;
      if (response.status < 200 || response.status >= 300) return err(errorFromResponse(response, clock.now(), scrub));
      return readCompletion(response, model, price.value);
    },
  };
}

/** The base URL without a trailing slash; throws when it is not https (or loopback http) or carries credentials, a query or a fragment. */
function checkBaseUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new TypeError('baseUrl must be an absolute URL');
  }
  const secure = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOOPBACK.has(parsed.hostname));
  if (!secure) throw new TypeError('baseUrl must use https (http is allowed only for localhost)');
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new TypeError('baseUrl must not contain credentials, a query or a fragment');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

/** The JSON body for `request`, or `INVALID_INPUT` when the request cannot be sent. */
function requestBody(model: string, request: CompletionRequest): Result<string, ForgeError> {
  const { messages, maxTokens, json } = request;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) {
    return err(new ForgeError('INVALID_INPUT', 'maxTokens must be a positive integer'));
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return err(new ForgeError('INVALID_INPUT', 'a request needs at least one message'));
  }
  for (const [index, message] of messages.entries()) {
    if ((message.role !== 'user' && message.role !== 'assistant') || typeof message.content !== 'string') {
      return err(new ForgeError('INVALID_INPUT', 'each message needs a user or assistant role and string content', { details: { index } }));
    }
  }
  const system = [request.system, json ? JSON_INSTRUCTION : undefined].filter((part) => part !== undefined && part !== '').join('\n\n');
  return ok(JSON.stringify({
    model,
    max_tokens: maxTokens,
    ...(system === '' ? {} : { system }),
    messages: messages.map(({ role, content }) => ({ role, content })),
  }));
}

/** Decodes a 2xx answer into a {@link Completion}. */
function readCompletion(response: HttpResponse, model: string, price: ModelPrice): Result<Completion, ForgeError> {
  let json: unknown;
  try {
    json = JSON.parse(response.body);
  } catch {
    return err(new ForgeError('UPSTREAM', 'Anthropic API answer is not JSON', { details: details(response) }));
  }
  const parsed = parse(responseSchema, json, { maxIssues: 5 });
  if (!parsed.ok) {
    return err(new ForgeError('UPSTREAM', 'Anthropic API answer has an unexpected shape', {
      details: { ...details(response), issues: parsed.error.map((issue) => issue.message.slice(0, 200)) },
    }));
  }
  const { content, usage, stop_reason: stopReason } = parsed.value;
  const text = content.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('');
  // Cache writes and reads are input too. They are priced at the standard input rate,
  // which the adapter never triggers on its own as it sends no cache_control.
  const inputTokens = usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  const totals = { inputTokens, outputTokens: usage.output_tokens };
  return ok({
    text,
    model: parsed.value.model !== undefined && /^[\x21-\x7e]+$/.test(parsed.value.model) ? parsed.value.model : model,
    usage: totals,
    costUsd: costOf(totals, price),
    ...(typeof stopReason === 'string' && /^[a-z_]{1,40}$/.test(stopReason) ? { stopReason } : {}),
  });
}

/** Maps a non-2xx answer to a `ForgeError` that names the status, the API's error type and its message, clipped and without the key. */
function errorFromResponse(response: HttpResponse, nowMs: number, scrub: (text: string) => string): ForgeError {
  const { status } = response;
  const apiError = readApiError(response.body, scrub);
  const info = { ...details(response), ...apiError };
  const message = `Anthropic API returned ${status}${apiError.errorType === undefined ? '' : ` (${apiError.errorType})`}`;
  const retryAfterMs = status === 429 || status >= 500 ? retryAfter(response.headers['retry-after'], nowMs) : undefined;
  const hint = retryAfterMs === undefined ? {} : { retryAfterMs };
  if (status === 429) return new ForgeError('RATE_LIMITED', message, { details: info, ...hint });
  if (status === 401 || status === 403) return new ForgeError('UNAUTHORIZED', message, { details: info });
  if (status === 404) return new ForgeError('NOT_FOUND', message, { details: info });
  if (status >= 400 && status < 500) return new ForgeError('INVALID_INPUT', message, { details: info });
  // 529 (overloaded), other 5xx and anything unexpected, such as a redirect, which is never followed.
  return new ForgeError('UPSTREAM', message, { details: info, ...hint });
}

function details(response: HttpResponse): { status: number; requestId?: string } {
  const requestId = response.headers['request-id'];
  return {
    status: response.status,
    ...(requestId !== undefined && /^[\w-]{1,128}$/.test(requestId) ? { requestId } : {}),
  };
}

/** The `error.type` and `error.message` of an API error body, made safe for logs. */
function readApiError(body: string, scrub: (text: string) => string): { errorType?: string; apiMessage?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  const error = typeof parsed === 'object' && parsed !== null ? (parsed as { error?: unknown }).error : undefined;
  if (typeof error !== 'object' || error === null) return {};
  const { type, message } = error as { type?: unknown; message?: unknown };
  return {
    ...(typeof type === 'string' && /^[a-z_]{1,64}$/.test(type) ? { errorType: type } : {}),
    ...(typeof message === 'string' ? { apiMessage: scrub(message.replace(CONTROL, ' ')).slice(0, MAX_API_MESSAGE) } : {}),
  };
}

/** Milliseconds from a `retry-after` header holding seconds or an HTTP date. */
function retryAfter(header: string | undefined, nowMs: number): number | undefined {
  const value = header?.trim();
  if (value === undefined || value === '') return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Math.round(Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - nowMs) : undefined;
}

/**
 * A transport error as is, or, when a custom client quoted the key in its message,
 * details or cause (which `console.error` and `util.inspect` print), a copy with the key
 * scrubbed from the message and no details or cause.
 */
function withoutKey(error: ForgeError, apiKey: string, scrub: (text: string) => string): ForgeError {
  let attached: string;
  try {
    attached = `${JSON.stringify(error.details) ?? ''}\n${error.cause === undefined ? '' : inspect(error.cause, { depth: 8 })}`;
  } catch {
    attached = apiKey;
  }
  if (!error.message.includes(apiKey) && !attached.includes(apiKey)) return error;
  const { code, retryAfterMs } = error;
  return new ForgeError(code, scrub(error.message), { ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
}
