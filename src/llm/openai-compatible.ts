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

/** Request field that carries `maxTokens`. */
export type MaxTokensField = 'max_tokens' | 'max_completion_tokens';

/** Options for {@link createOpenAiCompatibleProvider}. */
export interface OpenAiCompatibleProviderOptions {
  /** Sends the requests, for example `createFetchClient()`. */
  readonly http: HttpClient;
  /** API key. Sent only as the bearer token; never written to errors. */
  readonly apiKey: string;
  /** Model ID as the server expects it, for example `gpt-4.1-mini`. */
  readonly model: string;
  /**
   * API root that `/chat/completions` is appended to, for example `https://api.openai.com/v1`.
   * Must be `https:`, or `http:` on a loopback host (a local server or a test).
   */
  readonly baseUrl: string;
  /** Price of `model`. Wins over the `openai` rows of {@link PRICE_TABLE}; required for other models. */
  readonly pricing?: Pricing;
  /**
   * Field for the output limit. Defaults to `max_completion_tokens` on `api.openai.com`, which
   * its reasoning models require, and to the older `max_tokens` elsewhere, which most
   * compatible servers accept.
   */
  readonly maxTokensField?: MaxTokensField;
  /** Time source for `retry-after` dates. Defaults to the system clock. */
  readonly clock?: Clock;
}

const API = 'OpenAI-compatible API';
const NAME_PATTERN = /^[A-Za-z][\w.-]{0,63}$/;
const QUOTA = 'insufficient_quota';

// `content` is read by contentText: a string, or an array of content parts.
const responseSchema = object({
  model: optional(string({ min: 1, max: 200 })),
  choices: array(object({
    message: optional(nullable(object({
      refusal: optional(nullable(string())),
    }))),
    finish_reason: optional(nullable(string())),
  })),
  usage: object({
    // A count past MAX_SAFE_INTEGER is not a real usage, and would make the cost overflow.
    prompt_tokens: number({ int: true, min: 0, max: Number.MAX_SAFE_INTEGER }),
    completion_tokens: number({ int: true, min: 0, max: Number.MAX_SAFE_INTEGER }),
  }),
});

const partsSchema = array(object({ type: string({ min: 1, max: 100 }), text: optional(string()) }));

/**
 * An {@link LlmProvider} for OpenAI-style chat completions (`POST {baseUrl}/chat/completions`),
 * as served by OpenAI and by compatible servers such as vLLM, Ollama or a gateway. The key
 * goes in a bearer `authorization` header and the system prompt is the first message. With
 * `json` set, the request asks for `response_format: { type: 'json_object' }` and the system
 * prompt says to answer with JSON only (OpenAI rejects JSON mode when no message mentions
 * JSON); the caller still validates the text. The first choice is the answer: a refusal, or
 * an empty `choices` array, gives empty `text` with its usage and cost still counted, and
 * `stopReason` is `refusal` or the choice's `finish_reason`. Usage is required, since the
 * cost comes from it. Cost comes from `pricing` or the `openai` rows of {@link priceFor}; a
 * model with no price fails with `NOT_FOUND` before anything is sent. HTTP errors map as for
 * the Anthropic adapter: `INVALID_INPUT` (400 and other 4xx), `NOT_FOUND` (404),
 * `UNAUTHORIZED` (401, 403, and a 429 with `insufficient_quota`, which retrying cannot fix),
 * `RATE_LIMITED` (other 429s, with the `retry-after-ms` or `retry-after` hint) and `UPSTREAM`
 * (5xx, redirects, malformed answers). `content` may be a string or an array of content
 * parts, whose `text` parts are joined. The API key never appears in an
 * error. Throws only for invalid options.
 */
export function createOpenAiCompatibleProvider(options: OpenAiCompatibleProviderOptions): LlmProvider {
  const { http, apiKey, model } = options;
  checkKeyAndModel(apiKey, model);
  const root = checkBaseUrl(options.baseUrl);
  const maxTokensField = options.maxTokensField ?? (new URL(root).hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens');
  if (maxTokensField !== 'max_tokens' && maxTokensField !== 'max_completion_tokens') {
    throw new TypeError('maxTokensField must be max_tokens or max_completion_tokens');
  }
  const url = `${root}/chat/completions`;
  const clock = options.clock ?? systemClock;
  const price = priceFor('openai', model, options.pricing === undefined ? undefined : {
    // fromEntries defines an own property, so a model named "__proto__" stays a plain key.
    openai: Object.fromEntries([[model, options.pricing]]),
  });
  const scrub = keyScrubber(apiKey);

  return {
    name: 'openai-compatible',
    async complete(request) {
      if (!price.ok) return price;
      const body = requestBody(model, maxTokensField, request);
      if (!body.ok) return body;
      const sent = await http.request({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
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
function requestBody(model: string, maxTokensField: MaxTokensField, request: CompletionRequest): Result<string, ForgeError> {
  const checked = checkRequest(request);
  if (!checked.ok) return checked;
  const system = systemPrompt(request);
  return ok(JSON.stringify({
    model,
    messages: [
      ...(system === '' ? [] : [{ role: 'system', content: system }]),
      ...request.messages.map(({ role, content }) => ({ role, content })),
    ],
    [maxTokensField]: request.maxTokens,
    ...(request.json ? { response_format: { type: 'json_object' } } : {}),
  }));
}

/** Decodes a 2xx answer into a {@link Completion}. */
function readCompletion(response: HttpResponse, model: string, price: ModelPrice, scrub: (text: string) => string): Result<Completion, ForgeError> {
  let json: unknown;
  try {
    json = JSON.parse(response.body);
  } catch {
    return err(new ForgeError('UPSTREAM', `${API} answer is not JSON`, { details: details(response, scrub) }));
  }
  const parsed = parse(responseSchema, json, { maxIssues: 5 });
  if (!parsed.ok) {
    return err(new ForgeError('UPSTREAM', `${API} answer has an unexpected shape`, {
      details: { ...details(response, scrub), issues: parsed.error.map((issue) => issue.message.slice(0, 200)) },
    }));
  }
  const { choices, usage } = parsed.value;
  const choice = choices[0];
  const message = choice?.message ?? undefined;
  const raw = (json as { choices: { message?: { content?: unknown } | null }[] }).choices[0]?.message?.content;
  const content = contentText(raw);
  if (content === undefined) {
    return err(new ForgeError('UPSTREAM', `${API} answer has an unexpected shape`, {
      details: { ...details(response, scrub), issues: ['choices[0].message.content: expected a string or an array of content parts'] },
    }));
  }
  const refused = typeof message?.refusal === 'string' && message.refusal !== '' && content === '';
  const reason = refused ? 'refusal' : safeName(choice?.finish_reason, /^[a-z_]{1,40}$/);
  // prompt_tokens already includes cached prompt tokens and completion_tokens any reasoning tokens.
  const totals = { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens };
  return ok({
    text: content,
    model: safeName(parsed.value.model, /^[\x21-\x7e]+$/, scrub) ?? model,
    usage: totals,
    costUsd: costOf(totals, price),
    ...(reason === undefined ? {} : { stopReason: reason }),
  });
}

/**
 * The text of a message's `content`: the string itself, or the `text` parts of a content-part
 * array joined, skipping other parts (Mistral's reasoning models send `thinking` parts first).
 * Empty for a missing or null content; `undefined` when it is neither.
 */
function contentText(content: unknown): string | undefined {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  const parts = parse(partsSchema, content, { maxIssues: 1 });
  if (!parts.ok) return undefined;
  return parts.value.flatMap((part) => (part.type === 'text' && part.text !== undefined ? [part.text] : [])).join('');
}

/** Maps a non-2xx answer to a `ForgeError` that names the status, the API's error type and code and its message, clipped and without the key. */
function errorFromResponse(response: HttpResponse, nowMs: number, scrub: (text: string) => string): ForgeError {
  const info = { ...details(response, scrub), ...readApiError(response.body, scrub) };
  if (response.status === 429 && (info.errorType === QUOTA || info.errorCode === QUOTA)) {
    // OpenAI answers 429 when the account is out of credit: retrying cannot help, so it is not RATE_LIMITED.
    return new ForgeError('UNAUTHORIZED', `${API} returned 429 (${QUOTA})`, { details: info });
  }
  const ms = response.headers['retry-after-ms']?.trim();
  // The official SDKs read retry-after-ms as a float, so a fraction is rounded up rather than ignored.
  const retryAfterMs = ms !== undefined && /^\d{1,9}(?:\.\d{1,6})?$/.test(ms) ? Math.ceil(Number(ms)) : retryAfter(response.headers['retry-after'], nowMs);
  return errorForStatus(API, response.status, info, retryAfterMs);
}

function details(response: HttpResponse, scrub: (text: string) => string): { status: number; requestId?: string } {
  return responseDetails(response, 'x-request-id', scrub);
}

/**
 * The error type, code and message of an API error body, made safe for logs. Reads the
 * OpenAI shape `{ error: { type, code, message } }`, a bare `{ error: "message" }` and the
 * flat `{ object: "error", type, message }` some compatible servers send.
 */
function readApiError(body: string, scrub: (text: string) => string): { errorType?: string; errorCode?: string; apiMessage?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null) return {};
  const outer = parsed as { error?: unknown; object?: unknown };
  let source: { type?: unknown; code?: unknown; message?: unknown };
  if (typeof outer.error === 'string') source = { message: outer.error };
  else if (typeof outer.error === 'object' && outer.error !== null) source = outer.error;
  else if (outer.object === 'error') source = parsed;
  else return {};
  // A name that quotes the key, or anything that looks like a secret, is dropped rather than scrubbed.
  const name = (value: unknown) => safeName(value, NAME_PATTERN, scrub);
  const errorType = name(source.type);
  const errorCode = name(source.code);
  return {
    ...(errorType === undefined ? {} : { errorType }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(typeof source.message === 'string' ? { apiMessage: cleanApiMessage(source.message, scrub) } : {}),
  };
}
