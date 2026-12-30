import { parse, type Schema, type SchemaIssueCode } from '../schema/schema.ts';
import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import { UNTRUSTED_DATA_SYSTEM_NOTE, asUntrustedData } from './guard.ts';
import type { Completion, CompletionRequest, LlmProvider, Message, Usage } from './types.ts';

/** Options for {@link completeJson}. */
export interface CompleteJsonOptions {
  /** Repair turns to try after a first answer that does not validate, 0–10. Defaults to 1. */
  readonly maxRepairs?: number;
}

/**
 * One reason an answer was rejected: a schema issue, `invalid_json` when no JSON value
 * could be read, or `truncated` when it could not be read and the model stopped at the
 * output token limit (raise `maxTokens` or ask for less).
 */
export interface JsonOutputIssue {
  readonly code: SchemaIssueCode | 'invalid_json' | 'truncated';
  /** Path of the bad value, as the schema module formats it; empty for the root. */
  readonly path: string;
  readonly message: string;
}

/** A validated answer from {@link completeJson}. */
export interface JsonCompletion<T> {
  /** The parsed and validated value. */
  readonly value: T;
  /** The raw text of the answer that validated. */
  readonly text: string;
  readonly model: string;
  /** Requests sent, including the first one. */
  readonly attempts: number;
  /** Tokens of every attempt, summed. */
  readonly usage: Usage;
  /** Cost of every attempt, summed, in US dollars. */
  readonly costUsd: number;
}

const MAX_REPAIRS = 10;
/** Most characters of a rejected answer quoted back in a repair turn. */
export const MAX_QUOTED_ANSWER_CHARS = 4_000;
const MAX_QUOTED_ISSUES = 20;
const MAX_PATH_CHARS = 200;
// The info string is optional as a whole, so the two runs of blanks around it can never
// both match the same blanks: `[ \t]*[\w+.-]*[ \t]*` backtracks quadratically on a fence
// followed by a long run of blanks and any other character.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*(?:[\w+.-]+[ \t]*)?$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/** Stop reasons that mean the answer hit the output token limit (Anthropic, OpenAI). */
const TOKEN_LIMIT_STOPS: ReadonlySet<string> = new Set(['max_tokens', 'length']);

/** Cuts `text` to `max` UTF-16 units without leaving half a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return text.slice(0, end);
}

function parseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** Bodies of the closed fenced code blocks in `text` (``` or ~~~, any info string). */
function fencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  let open: string | undefined;
  let body: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (open === undefined) {
      const start = FENCE_OPEN.exec(line);
      if (start) {
        open = start[1] as string;
        body = [];
      }
      continue;
    }
    const end = FENCE_CLOSE.exec(line);
    if (end && (end[1] as string)[0] === open[0] && (end[1] as string).length >= open.length) {
      blocks.push(body.join('\n'));
      open = undefined;
    } else {
      body.push(line);
    }
  }
  return blocks;
}

/**
 * Reads the JSON value in a model answer: the whole answer as JSON, or else the
 * body of its only fenced code block (prose around the block is ignored). Several
 * blocks, an unclosed block or text that does not parse give an `invalid_json` issue.
 */
export function extractJson(text: string): Result<unknown, JsonOutputIssue> {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  const whole = parseJson(trimmed);
  if (whole.ok) return ok(whole.value);
  const blocks = fencedBlocks(trimmed);
  if (blocks.length > 1) {
    return err({ code: 'invalid_json', path: '', message: `expected one JSON value, found ${blocks.length} code blocks` });
  }
  const inner = blocks.length === 1 ? parseJson((blocks[0] as string).trim()) : { ok: false as const };
  if (inner.ok) return ok(inner.value);
  return err({ code: 'invalid_json', path: '', message: 'the answer is not a JSON value or a single fenced JSON code block' });
}

function check<T>(schema: Schema<T>, completion: Completion, maxTokens: number): Result<T, JsonOutputIssue[]> {
  const extracted = extractJson(completion.text);
  if (!extracted.ok) {
    if (completion.stopReason === undefined || !TOKEN_LIMIT_STOPS.has(completion.stopReason)) return err([extracted.error]);
    const message = `the answer was cut off at the output token limit (maxTokens ${maxTokens}); reply with a shorter JSON value`;
    return err([{ code: 'truncated', path: '', message }]);
  }
  const parsed = parse(schema, extracted.value, { maxIssues: MAX_QUOTED_ISSUES });
  if (parsed.ok) return parsed;
  return err(parsed.error.map((issue) => ({ ...issue, path: clip(issue.path, MAX_PATH_CHARS) })));
}

/** The text that asks for a corrected answer. Issues and answer are both model-derived, so both are fenced. */
function repairText(issues: readonly JsonOutputIssue[], answer: string): string {
  const listed = issues.map((issue) => `- ${issue.path === '' ? '(root)' : issue.path}: ${issue.message}`).join('\n');
  const quoted = clip(answer, MAX_QUOTED_ANSWER_CHARS);
  const cut = answer.length > quoted.length ? `\n[answer cut: ${answer.length - quoted.length} more characters]` : '';
  return [
    'Your previous answer could not be used. Reply again with only a JSON value that fixes every issue listed below ' +
      'and still answers the original request. The two blocks below come from the previous attempt.',
    asUntrustedData('validation issues', listed),
    asUntrustedData('previous answer', quoted + cut),
  ].join('\n\n');
}

/**
 * The original messages with the repair text added to the last user turn, so roles
 * still alternate (vLLM and Ollama chat templates for Mistral, Gemma or Llama 2 reject
 * two user turns in a row). After an assistant turn it is a new user turn.
 */
function withRepair(messages: readonly Message[], text: string): Message[] {
  const last = messages.at(-1);
  if (last === undefined || last.role !== 'user') return [...messages, { role: 'user', content: text }];
  return [...messages.slice(0, -1), { role: 'user', content: `${last.content}\n\n${text}` }];
}

function repairRequest(request: CompletionRequest, issues: readonly JsonOutputIssue[], answer: string): CompletionRequest {
  const system = request.system ?? '';
  return {
    ...request,
    json: true,
    system: system.includes(UNTRUSTED_DATA_SYSTEM_NOTE) ? system : `${system}${system === '' ? '' : '\n\n'}${UNTRUSTED_DATA_SYSTEM_NOTE}`,
    messages: withRepair(request.messages, repairText(issues, answer)),
  };
}

/** Keeps the provider's error code and hint, adding what the earlier attempts spent. */
function withSpend(error: ForgeError, attempts: number, usage: Usage, costUsd: number): ForgeError {
  if (attempts === 0) return error;
  return new ForgeError(error.code, error.message, {
    cause: error,
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
    details: { ...error.details, completeJson: { attempts, usage, costUsd } },
  });
}

/**
 * Asks `provider` for JSON and validates it with `schema`. The request is sent with
 * `json: true`; the answer may be a bare JSON value or one fenced code block. When it
 * does not parse or validate, the repair request adds text to the end of the last user
 * turn (or a new user turn after an assistant turn), so roles still alternate. The text
 * lists the issues and quotes the bad answer (cut to {@link MAX_QUOTED_ANSWER_CHARS}),
 * both fenced with `asUntrustedData`, and the system prompt gains
 * `UNTRUSTED_DATA_SYSTEM_NOTE`. An answer that does not parse and stopped at the token
 * limit (`stopReason` `max_tokens` or `length`) gets a `truncated` issue that asks for
 * a shorter answer. This repeats up to `maxRepairs` times; each repair is built from
 * the original messages, so the request does not grow, and the rejected answer is
 * never replayed as an assistant turn.
 *
 * Returns the value with the usage and cost of every attempt summed. If no answer
 * validates, returns `INVALID_INPUT` whose details hold the last `issues`, `attempts`,
 * `usage` and `costUsd`. A provider error is returned with its own code; after the
 * first attempt it is a copy whose `details.completeJson` holds what earlier attempts
 * spent (a budget wrapped around the provider has already recorded that spend).
 * Throws `RangeError` when `maxRepairs` is not an integer from 0 to 10.
 */
export async function completeJson<T>(
  provider: LlmProvider,
  request: CompletionRequest,
  schema: Schema<T>,
  options: CompleteJsonOptions = {},
): Promise<Result<JsonCompletion<T>, ForgeError>> {
  const maxRepairs = options.maxRepairs ?? 1;
  if (!Number.isInteger(maxRepairs) || maxRepairs < 0 || maxRepairs > MAX_REPAIRS) {
    throw new RangeError(`completeJson: maxRepairs must be an integer from 0 to ${MAX_REPAIRS}, got ${maxRepairs}`);
  }
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let costUsd = 0;
  let attempts = 0;
  let next: CompletionRequest = { ...request, json: true };
  let issues: JsonOutputIssue[] = [];
  while (attempts <= maxRepairs) {
    const reply = await provider.complete(next);
    if (!reply.ok) return err(withSpend(reply.error, attempts, usage, costUsd));
    attempts += 1;
    const completion = reply.value;
    usage = {
      inputTokens: usage.inputTokens + completion.usage.inputTokens,
      outputTokens: usage.outputTokens + completion.usage.outputTokens,
    };
    costUsd += completion.costUsd;
    const checked = check(schema, completion, request.maxTokens);
    if (checked.ok) {
      return ok({ value: checked.value, text: completion.text, model: completion.model, attempts, usage, costUsd });
    }
    issues = checked.error;
    next = repairRequest(request, issues, completion.text);
  }
  return err(
    new ForgeError('INVALID_INPUT', `model output did not validate after ${attempts} attempt${attempts === 1 ? '' : 's'}`, {
      details: { issues, attempts, usage, costUsd },
    }),
  );
}
