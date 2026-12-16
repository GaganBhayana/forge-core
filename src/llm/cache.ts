import { createHash } from 'node:crypto';
import { systemClock, type Clock } from '../util/clock.ts';
import type { ForgeError } from '../util/errors.ts';
import { ok, type Result } from '../util/result.ts';
import type { Completion, CompletionRequest, LlmProvider } from './types.ts';

/** Options for {@link withCache}. */
export interface CacheOptions {
  /** Most answers kept. The least recently used one is dropped first. A positive integer. */
  readonly maxEntries: number;
  /** How long an answer stays usable, in milliseconds. Positive; `Infinity` keeps answers until they are evicted. */
  readonly ttlMs: number;
  /** Source of time for expiry. Defaults to the system clock. */
  readonly clock?: Clock;
}

/** Counters for a {@link CachedLlmProvider}. */
export interface CacheStats {
  /** Calls answered from the cache, including calls answered by an identical call in flight. */
  readonly hits: number;
  /** Calls passed to the wrapped provider. */
  readonly misses: number;
  /** Answers held now, expired ones not yet dropped included. */
  readonly entries: number;
}

/** An {@link LlmProvider} that answers repeated requests from memory. */
export interface CachedLlmProvider extends LlmProvider {
  /** Current counters. */
  stats(): CacheStats;
  /**
   * Drops every stored answer and forgets calls in flight: their answers are not stored,
   * and later identical calls do not join them.
   */
  clear(): void;
}

interface Entry {
  readonly completion: Completion;
  readonly storedAt: number;
}

/**
 * Cache key for `request` sent to the provider named `providerName`: the hex SHA-256
 * of a fixed-order JSON array of the provider name, system prompt, messages (role and
 * content), `maxTokens` and `json`. Other fields and the key order of the request
 * objects do not change it; a missing `json` hashes like `false`.
 */
export function requestCacheKey(providerName: string, request: CompletionRequest): string {
  const canonical = JSON.stringify([
    providerName,
    request.system ?? null,
    request.messages.map((message) => [message.role, message.content]),
    request.maxTokens,
    request.json === true,
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function asHit(completion: Completion): Completion {
  return { ...completion, usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0, cached: true };
}

/** A refusal or an empty answer is paid for but not worth reusing, so it is never stored. */
function isReusable(completion: Completion): boolean {
  return completion.text !== '' && completion.stopReason !== 'refusal';
}

function checkOptions(options: CacheOptions): void {
  if (!Number.isSafeInteger(options.maxEntries) || options.maxEntries <= 0) {
    throw new RangeError(`withCache: maxEntries must be a positive integer, got ${options.maxEntries}`);
  }
  if (typeof options.ttlMs !== 'number' || Number.isNaN(options.ttlMs) || options.ttlMs <= 0) {
    throw new RangeError(`withCache: ttlMs must be a positive number, got ${options.ttlMs}`);
  }
}

/**
 * Wraps `provider` so a request identical to an earlier one (see {@link requestCacheKey})
 * gets the stored answer while it is younger than `ttlMs`. Identical calls made while
 * the first is in flight share it. Errors, refusals and empty answers are never stored. A hit returns the stored
 * text with `cached: true` and zero usage and cost, so a cache inside `withBudget`
 * (`withBudget(withCache(provider, …), ledger)`) charges nothing for hits.
 *
 * The cache belongs to this wrapper and its one provider, so answers are never shared
 * between providers or models. Put it only around requests whose answer may be reused.
 */
export function withCache(provider: LlmProvider, options: CacheOptions): CachedLlmProvider {
  checkOptions(options);
  const clock = options.clock ?? systemClock;
  const entries = new Map<string, Entry>();
  const inFlight = new Map<string, Promise<Result<Completion, ForgeError>>>();
  let hits = 0;
  let misses = 0;
  let generation = 0;

  const lookup = (key: string): Completion | undefined => {
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    const age = clock.now() - entry.storedAt;
    entries.delete(key);
    if (age < 0 || age >= options.ttlMs) return undefined;
    entries.set(key, entry); // most recently used goes to the end
    return entry.completion;
  };

  const store = (key: string, completion: Completion): void => {
    entries.delete(key);
    while (entries.size >= options.maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      entries.delete(oldest.value);
    }
    entries.set(key, { completion, storedAt: clock.now() });
  };

  return {
    name: provider.name,
    async complete(request) {
      const key = requestCacheKey(provider.name, request);
      const stored = lookup(key);
      if (stored !== undefined) {
        hits += 1;
        return ok(asHit(stored));
      }
      const pending = inFlight.get(key);
      if (pending !== undefined) {
        const shared = await pending;
        if (!shared.ok) return shared;
        hits += 1;
        return ok(asHit(shared.value));
      }
      misses += 1;
      const startedIn = generation;
      // The callbacks below always run after `set`, even if `complete` throws synchronously.
      const call: Promise<Result<Completion, ForgeError>> = Promise.resolve()
        .then(() => provider.complete(request))
        .then((result) => {
          if (result.ok && startedIn === generation && isReusable(result.value)) store(key, result.value);
          return result;
        })
        .finally(() => {
          if (inFlight.get(key) === call) inFlight.delete(key);
        });
      inFlight.set(key, call);
      return call;
    },
    stats: () => ({ hits, misses, entries: entries.size }),
    clear: () => {
      generation += 1;
      entries.clear();
      inFlight.clear();
    },
  };
}
