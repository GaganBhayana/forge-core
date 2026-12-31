import type { HttpClient, HttpResponse } from '../http/client.ts';
import { array, nullable, number, object, optional, parse, string } from '../schema/schema.ts';
import { systemClock, type Clock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import {
  checkBaseUrl, checkKeyAndModel, checkRequest, cleanApiMessage, errorForStatus, keyScrubber, responseDetails, retryAfter, safeName, systemPrompt, withoutKey,
} from './http-adapter.ts';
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

// A count past MAX_SAFE_INTEGER is not a real usage, and would make the cost overflow.
const tokenCount = number({ int: true, min: 0, max: Number.MAX_SAFE_INTEGER });

const responseSchema = object({
  model: optional(string({ min: 1, max: 200 })),
  content: array(object({ type: string({ max: 64 }), text: optional(string()) })),
  stop_reason: optional(nullable(string())),
  usage: object({
    input_tokens: tokenCount,
    output_tokens: tokenCount,
    cache_creation_input_tokens: optional(nullable(tokenCount)),
    cache_read_input_tokens: optional(nullable(tokenCount)),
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
  checkKeyAndModel(apiKey, model);
  const url = `${checkBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL)}/v1/messages`;
  const clock = options.clock ?? systemClock;
  const price = priceFor('anthropic', model, options.pricing === undefined ? undefined : {
    // fromEntries defines an own property, so a model named "__proto__" stays a plain key.
    anthropic: Object.fromEntries([[model, options.pricing]]),
  });
  const scrub = keyScrubber(apiKey);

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
      return readCompletion(response, model, price.value, scrub);
    },
  };
}

/** The JSON body for `request`, or `INVALID_INPUT` when the request cannot be sent. */
function requestBody(model: string, request: CompletionRequest): Result<string, ForgeError> {
  const checked = checkRequest(request);
  if (!checked.ok) return checked;
  const system = systemPrompt(request);
  return ok(JSON.stringify({
    model,
    max_tokens: request.maxTokens,
    ...(system === '' ? {} : { system }),
    messages: request.messages.map(({ role, content }) => ({ role, content })),
  }));
}

/** Decodes a 2xx answer into a {@link Completion}. */
function readCompletion(response: HttpResponse, model: string, price: ModelPrice, scrub: (text: string) => string): Result<Completion, ForgeError> {
  let json: unknown;
  try {
    json = JSON.parse(response.body);
  } catch {
    return err(new ForgeError('UPSTREAM', 'Anthropic API answer is not JSON', { details: details(response, scrub) }));
  }
  const parsed = parse(responseSchema, json, { maxIssues: 5 });
  if (!parsed.ok) {
    return err(new ForgeError('UPSTREAM', 'Anthropic API answer has an unexpected shape', {
      details: { ...details(response, scrub), issues: parsed.error.map((issue) => issue.message.slice(0, 200)) },
    }));
  }
  const { content, usage, stop_reason: stopReason } = parsed.value;
  const text = content.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('');
  // Cache writes and reads are input too. They are priced at the standard input rate,
  // which the adapter never triggers on its own as it sends no cache_control.
  const inputTokens = usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  if (!Number.isSafeInteger(inputTokens)) {
    return err(new ForgeError('UPSTREAM', 'Anthropic API answer has an unexpected shape', {
      details: { ...details(response, scrub), issues: ['usage: input token total is above Number.MAX_SAFE_INTEGER'] },
    }));
  }
  const totals = { inputTokens, outputTokens: usage.output_tokens };
  const reason = safeName(stopReason, /^[a-z_]{1,40}$/);
  return ok({
    text,
    model: safeName(parsed.value.model, /^[\x21-\x7e]+$/, scrub) ?? model,
    usage: totals,
    costUsd: costOf(totals, price),
    ...(reason === undefined ? {} : { stopReason: reason }),
  });
}

/** Maps a non-2xx answer to a `ForgeError` that names the status, the API's error type and its message, clipped and without the key. */
function errorFromResponse(response: HttpResponse, nowMs: number, scrub: (text: string) => string): ForgeError {
  const { status } = response;
  const info = { ...details(response, scrub), ...readApiError(response.body, scrub) };
  // 529 means overloaded and maps to UPSTREAM like other 5xx.
  const retryAfterMs = retryAfter(response.headers['retry-after'], nowMs);
  return errorForStatus('Anthropic API', status, info, retryAfterMs);
}

function details(response: HttpResponse, scrub: (text: string) => string): { status: number; requestId?: string } {
  return responseDetails(response, 'request-id', scrub);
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
    ...(typeof message === 'string' ? { apiMessage: cleanApiMessage(message, scrub) } : {}),
  };
}
