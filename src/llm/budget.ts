import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import { costOf, totalTokens, type CompletionRequest, type LlmProvider, type Pricing, type Usage } from './types.ts';

/**
 * Caps for one run. A call is refused when its reservation could pass a cap.
 * Reservations use an estimate of the input size (see {@link estimateInputTokens}),
 * so a call whose real input beats the estimate can finish slightly past a cap;
 * every later call is then refused. Leave a margin when sizing the caps.
 */
export interface BudgetLimits {
  /** Most the run may spend, in US dollars. */
  readonly maxUsd: number;
  /** Most input plus output tokens the run may use. */
  readonly maxTokens: number;
  /**
   * Prices of the model in use. With pricing, a call is refused up front when its
   * worst case (estimated input plus `maxTokens` output) could pass `maxUsd`.
   * Without it, calls are refused only once the recorded spend reaches `maxUsd`,
   * so calls already in flight together can pass it. Set pricing to make the
   * dollar cap hold for concurrent calls.
   */
  readonly pricing?: Pricing;
}

/** Totals so far. `reserved*` counts calls that are still in flight. */
export interface BudgetSnapshot {
  readonly spentUsd: number;
  readonly usedTokens: number;
  readonly reservedUsd: number;
  readonly reservedTokens: number;
  readonly calls: number;
  readonly refused: number;
}

/** Room held for one in-flight call. Pass it back to {@link BudgetLedger.settle} or {@link BudgetLedger.release}. */
export interface Reservation {
  readonly tokens: number;
  readonly usd: number;
}

/**
 * Rough input size of a request, leaning high: one token per four ASCII characters
 * plus one token per other code point, rounded up. Non-Latin scripts such as CJK
 * take about a token per character, so counting them at four per token would
 * under-reserve them. Used only to reserve room before a call; the provider's usage
 * is what gets recorded.
 */
export function estimateInputTokens(request: CompletionRequest): number {
  let ascii = 0;
  let other = 0;
  const count = (text: string): void => {
    for (const char of text) {
      if (char.charCodeAt(0) < 0x80) ascii += 1;
      else other += 1;
    }
  };
  count(request.system ?? '');
  for (const message of request.messages) count(message.content);
  return Math.ceil(ascii / 4) + other;
}

function isAmount(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function isValidUsage(usage: Usage, costUsd: number): boolean {
  return Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0
    && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0
    && isAmount(costUsd);
}

/**
 * Tracks token and dollar spend for one run and refuses calls that would pass the caps.
 * In-flight calls hold a reservation, so concurrent calls cannot overshoot together.
 */
export class BudgetLedger {
  readonly limits: BudgetLimits;
  #spentUsd = 0;
  #usedTokens = 0;
  #reservedUsd = 0;
  #reservedTokens = 0;
  #calls = 0;
  #refused = 0;

  constructor(limits: BudgetLimits) {
    if (!isAmount(limits.maxUsd)) throw new TypeError('BudgetLedger: maxUsd must be a finite number >= 0');
    if (!Number.isSafeInteger(limits.maxTokens) || limits.maxTokens < 0) {
      throw new TypeError('BudgetLedger: maxTokens must be an integer >= 0');
    }
    if (limits.pricing && !(isAmount(limits.pricing.inputPerMTokUsd) && isAmount(limits.pricing.outputPerMTokUsd))) {
      throw new TypeError('BudgetLedger: pricing must be finite numbers >= 0');
    }
    this.limits = limits;
  }

  /** Current totals. */
  snapshot(): BudgetSnapshot {
    return {
      spentUsd: this.#spentUsd,
      usedTokens: this.#usedTokens,
      reservedUsd: this.#reservedUsd,
      reservedTokens: this.#reservedTokens,
      calls: this.#calls,
      refused: this.#refused,
    };
  }

  /**
   * Holds room for `request`, or refuses with `BUDGET_EXCEEDED`. A request whose
   * `maxTokens` is not a positive integer is refused with `INVALID_INPUT`.
   */
  reserve(request: CompletionRequest): Result<Reservation, ForgeError> {
    if (!Number.isSafeInteger(request.maxTokens) || request.maxTokens <= 0) {
      return err(new ForgeError('INVALID_INPUT', 'maxTokens must be a positive integer'));
    }
    const input = estimateInputTokens(request);
    const tokens = input + request.maxTokens;
    const usd = this.limits.pricing ? costOf({ inputTokens: input, outputTokens: request.maxTokens }, this.limits.pricing) : 0;
    const tokensAfter = this.#usedTokens + this.#reservedTokens + tokens;
    const usdAfter = this.#spentUsd + this.#reservedUsd + usd;
    const overUsd = this.limits.pricing ? usdAfter > this.limits.maxUsd : this.#spentUsd >= this.limits.maxUsd;
    if (tokensAfter > this.limits.maxTokens || overUsd) {
      this.#refused += 1;
      return err(new ForgeError('BUDGET_EXCEEDED', 'LLM call refused: it could pass the run budget', {
        details: { ...this.snapshot(), requestTokens: tokens, requestUsd: usd, maxTokens: this.limits.maxTokens, maxUsd: this.limits.maxUsd },
      }));
    }
    this.#reservedTokens += tokens;
    this.#reservedUsd += usd;
    return ok({ tokens, usd });
  }

  /** Frees a reservation for a call that failed before the provider charged anything. */
  release(reservation: Reservation): void {
    this.#reservedTokens = Math.max(0, this.#reservedTokens - reservation.tokens);
    this.#reservedUsd = Math.max(0, this.#reservedUsd - reservation.usd);
  }

  /**
   * Frees a reservation and records what the call really used. Usage that is
   * negative, fractional or not finite is not trusted: the reservation is charged
   * instead and an `UPSTREAM` error is returned.
   */
  settle(reservation: Reservation, usage: Usage, costUsd: number): Result<void, ForgeError> {
    this.release(reservation);
    this.#calls += 1;
    if (!isValidUsage(usage, costUsd)) {
      this.#usedTokens += reservation.tokens;
      this.#spentUsd += reservation.usd;
      return err(new ForgeError('UPSTREAM', 'LLM provider reported invalid usage; charged the reservation instead', {
        details: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costUsd },
      }));
    }
    this.#usedTokens += totalTokens(usage);
    this.#spentUsd += costUsd;
    return ok(undefined);
  }
}

/**
 * Wraps a provider so every call goes through `ledger`: refused up front when it
 * could pass the caps, and recorded afterwards with the provider's real usage.
 */
export function withBudget(provider: LlmProvider, ledger: BudgetLedger): LlmProvider {
  return {
    name: provider.name,
    async complete(request) {
      const reserved = ledger.reserve(request);
      if (!reserved.ok) return reserved;
      let result;
      try {
        result = await provider.complete(request);
      } catch (error) {
        ledger.release(reserved.value);
        throw error;
      }
      if (!result.ok) {
        ledger.release(reserved.value);
        return result;
      }
      const settled = ledger.settle(reserved.value, result.value.usage, result.value.costUsd);
      return settled.ok ? result : settled;
    },
  };
}
