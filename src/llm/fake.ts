import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import { estimateInputTokens } from './budget.ts';
import { costOf, type Completion, type CompletionRequest, type LlmProvider, type Pricing, type Usage } from './types.ts';

/** What a fake answers with: plain text, text with explicit usage, cost or stop reason, or an error. */
export type FakeLlmReply =
  | string
  | { readonly text: string; readonly usage?: Usage; readonly costUsd?: number; readonly stopReason?: string }
  | ForgeError;

/** Decides the reply for a request. */
export type FakeLlmHandler = (request: CompletionRequest, index: number) => FakeLlmReply | Promise<FakeLlmReply>;

/** Options for {@link FakeLlmProvider}. */
export interface FakeLlmOptions {
  /** Model name reported in completions. Defaults to `fake-model`. */
  readonly model?: string;
  /** Prices used to compute `costUsd` when a reply does not give one. Defaults to $1 / $5 per million tokens. */
  readonly pricing?: Pricing;
}

const DEFAULT_PRICING: Pricing = { inputPerMTokUsd: 1, outputPerMTokUsd: 5 };

/**
 * An in-memory {@link LlmProvider} for tests. Give it a list of replies, used in
 * order, or a handler. Without explicit usage, input tokens are estimated from the
 * request and output tokens from the reply text (four characters per token).
 * Every request is recorded in `requests`. Running out of replies throws.
 */
export class FakeLlmProvider implements LlmProvider {
  readonly name = 'fake';
  readonly requests: CompletionRequest[] = [];
  readonly #handler: FakeLlmHandler;
  readonly #model: string;
  readonly #pricing: Pricing;

  constructor(replies: readonly FakeLlmReply[] | FakeLlmHandler, options: FakeLlmOptions = {}) {
    this.#model = options.model ?? 'fake-model';
    this.#pricing = options.pricing ?? DEFAULT_PRICING;
    if (typeof replies === 'function') {
      this.#handler = replies;
    } else {
      const queue = [...replies];
      this.#handler = () => {
        const next = queue.shift();
        if (next === undefined) throw new Error('FakeLlmProvider: no reply queued');
        return next;
      };
    }
  }

  /** Records the request and answers with the next queued reply or the handler's; a `ForgeError` reply is returned as an error. */
  async complete(request: CompletionRequest): Promise<Result<Completion, ForgeError>> {
    const index = this.requests.length;
    this.requests.push(request);
    const reply = await this.#handler(request, index);
    if (reply instanceof ForgeError) return err(reply);
    const text = typeof reply === 'string' ? reply : reply.text;
    const usage = (typeof reply === 'string' ? undefined : reply.usage) ?? {
      inputTokens: estimateInputTokens(request),
      outputTokens: Math.ceil(text.length / 4),
    };
    const costUsd = (typeof reply === 'string' ? undefined : reply.costUsd) ?? costOf(usage, this.#pricing);
    const stopReason = typeof reply === 'string' ? undefined : reply.stopReason;
    return ok({ text, model: this.#model, usage, costUsd, ...(stopReason === undefined ? {} : { stopReason }) });
  }
}
