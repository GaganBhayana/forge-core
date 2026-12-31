import { inspect } from 'node:util';
import type { HttpResponse } from '../http/client.ts';
import { ForgeError } from '../util/errors.ts';
import { REDACTED, redactString } from '../util/redact.ts';
import { err, ok, type Result } from '../util/result.ts';
import type { CompletionRequest } from './types.ts';

// Helpers shared by the HTTP provider adapters. Internal: not exported from the `llm` entry point.

/** Added to the system prompt when a request sets `json`. */
export const JSON_INSTRUCTION = 'Answer with a single JSON value only: no prose before or after it and no code fences.';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_API_MESSAGE = 300;
// Control characters and line breaks: they would let text from the API forge log lines.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;

/** Throws unless `apiKey` and `model` are safe to put in a header and a body. Never quotes the key. */
export function checkKeyAndModel(apiKey: unknown, model: unknown): void {
  if (typeof apiKey !== 'string' || !VISIBLE_ASCII.test(apiKey)) {
    throw new TypeError('apiKey must be a non-empty string of visible ASCII characters');
  }
  if (typeof model !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(model)) {
    throw new TypeError('model must be 1–200 visible ASCII characters');
  }
}

/** The base URL without a trailing slash; throws when it is not https (or loopback http) or carries credentials, a query or a fragment. */
export function checkBaseUrl(baseUrl: unknown): string {
  let parsed: URL;
  try {
    if (typeof baseUrl !== 'string') throw new TypeError('not a string');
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

/** `INVALID_INPUT` for a request no API would accept, checked before anything is sent. */
export function checkRequest(request: CompletionRequest): Result<void, ForgeError> {
  const { messages, maxTokens } = request;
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
  return ok(undefined);
}

/** The request's system prompt plus {@link JSON_INSTRUCTION} when `json` is set; empty when there is neither. */
export function systemPrompt(request: CompletionRequest): string {
  return [request.system, request.json ? JSON_INSTRUCTION : undefined].filter((part) => part !== undefined && part !== '').join('\n\n');
}

/** Replaces the key, then any other recognisable secret, in text from the API or a transport. */
export function keyScrubber(apiKey: string): (text: string) => string {
  return (text) => redactString(text.split(apiKey).join(REDACTED));
}

/** A message from the API made safe for logs: one line, no key, at most 300 characters. */
export function cleanApiMessage(message: string, scrub: (text: string) => string): string {
  return scrub(message.replace(CONTROL, ' ')).slice(0, MAX_API_MESSAGE);
}

/**
 * A model name or stop reason from the API, or `undefined` when it does not look like one or,
 * given `scrub`, when it quotes the key or another secret (a server or gateway that echoes it).
 */
export function safeName(value: unknown, pattern: RegExp, scrub?: (text: string) => string): string | undefined {
  return typeof value === 'string' && pattern.test(value) && (scrub === undefined || scrub(value) === value) ? value : undefined;
}

/** The response status plus the request ID from `header`, when it looks like one and quotes no secret. */
export function responseDetails(response: HttpResponse, header: string, scrub: (text: string) => string): { status: number; requestId?: string } {
  const requestId = safeName(response.headers[header], /^[\w-]{1,128}$/, scrub);
  return { status: response.status, ...(requestId === undefined ? {} : { requestId }) };
}

/**
 * Maps a non-2xx answer to a `ForgeError` named after its status: `RATE_LIMITED` (429, with
 * the retry hint), `UNAUTHORIZED` (401, 403), `NOT_FOUND` (404), `INVALID_INPUT` (other 4xx)
 * and `UPSTREAM` (5xx and anything else, such as a redirect, which is never followed). The
 * message names the API, the status and `details.errorType` when there is one.
 */
export function errorForStatus(
  api: string,
  status: number,
  details: Readonly<Record<string, unknown>> & { readonly errorType?: string },
  retryAfterMs: number | undefined,
): ForgeError {
  const message = `${api} returned ${status}${details.errorType === undefined ? '' : ` (${details.errorType})`}`;
  const hint = retryAfterMs === undefined || !(status === 429 || status >= 500) ? {} : { retryAfterMs };
  if (status === 429) return new ForgeError('RATE_LIMITED', message, { details, ...hint });
  if (status === 401 || status === 403) return new ForgeError('UNAUTHORIZED', message, { details });
  if (status === 404) return new ForgeError('NOT_FOUND', message, { details });
  if (status >= 400 && status < 500) return new ForgeError('INVALID_INPUT', message, { details });
  return new ForgeError('UPSTREAM', message, { details, ...hint });
}

/** Milliseconds from a `retry-after` header holding seconds or an HTTP date; `undefined` when it holds neither or overflows. */
export function retryAfter(header: string | undefined, nowMs: number): number | undefined {
  const value = header?.trim();
  if (value === undefined || value === '') return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    // A number too large for a double (hundreds of digits) is no hint, not an infinite wait.
    const ms = Math.round(Number(value) * 1000);
    return Number.isFinite(ms) ? ms : undefined;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - nowMs) : undefined;
}

/**
 * A transport error as is, or, when a custom client quoted the key in its message,
 * details or cause (which `console.error` and `util.inspect` print), a copy with the key
 * scrubbed from the message and no details or cause.
 */
export function withoutKey(error: ForgeError, apiKey: string, scrub: (text: string) => string): ForgeError {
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
