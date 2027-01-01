import type { ForgeError } from '../util/errors.ts';
import type { Result } from '../util/result.ts';

/** Who wrote a chat message. The system prompt is passed separately. */
export type MessageRole = 'user' | 'assistant';

/** One turn of a conversation sent to a model. */
export interface Message {
  readonly role: MessageRole;
  readonly content: string;
}

/** A single completion request. */
export interface CompletionRequest {
  /** System prompt. Never put untrusted text here; wrap it with `asUntrustedData` in a message instead. */
  readonly system?: string;
  /** Conversation turns, oldest first. */
  readonly messages: readonly Message[];
  /** Upper bound on output tokens. A positive integer. */
  readonly maxTokens: number;
  /** Ask the provider for a JSON-only answer. The caller still validates the text. */
  readonly json?: boolean;
}

/** Tokens consumed by one call. */
export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** A provider's answer to a {@link CompletionRequest}. */
export interface Completion {
  /** The model's text output. */
  readonly text: string;
  /** The model that answered, as the provider names it. */
  readonly model: string;
  readonly usage: Usage;
  /** What the call cost, in US dollars. */
  readonly costUsd: number;
  /** Why the model stopped, as the provider names it (for example `end_turn`, `max_tokens` or `refusal`), when it says. */
  readonly stopReason?: string;
  /** True when the answer came from a cache (see `withCache`); usage and cost are then 0. */
  readonly cached?: boolean;
}

/**
 * A language-model backend. Expected failures (rate limits, timeouts, refusals
 * by a budget) come back as a `ForgeError` inside the result; `complete` never throws for them.
 */
export interface LlmProvider {
  /** Short provider name for logs, for example `anthropic` or `fake`. */
  readonly name: string;
  /** Sends one completion request and returns the answer with its usage and cost. */
  complete(request: CompletionRequest): Promise<Result<Completion, ForgeError>>;
}

/** Prices per million tokens, in US dollars. */
export interface Pricing {
  readonly inputPerMTokUsd: number;
  readonly outputPerMTokUsd: number;
}

/** Cost of `usage` under `pricing`, in US dollars. */
export function costOf(usage: Usage, pricing: Pricing): number {
  return (usage.inputTokens * pricing.inputPerMTokUsd + usage.outputTokens * pricing.outputPerMTokUsd) / 1_000_000;
}

/** Total tokens in `usage`. */
export function totalTokens(usage: Usage): number {
  return usage.inputTokens + usage.outputTokens;
}
