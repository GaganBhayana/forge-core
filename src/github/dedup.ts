import { systemClock, type Clock } from '../util/clock.ts';

/** Options for {@link DeliveryDedupStore}. */
export interface DeliveryDedupOptions {
  /** Most delivery IDs kept; the least recently seen is evicted first. Defaults to 10,000. */
  readonly maxEntries?: number;
  /**
   * Forget an ID this many milliseconds after it was first seen. Leave unset to
   * keep IDs until they are evicted by `maxEntries`.
   */
  readonly ttlMs?: number;
  /** Time source for `ttlMs`. Defaults to the system clock. */
  readonly clock?: Clock;
}

const DEFAULT_MAX_ENTRIES = 10_000;

/**
 * In-memory store of webhook delivery IDs (`x-github-delivery`) that drops
 * repeats. It is a bounded LRU: a repeat moves the ID to the most recent end,
 * and the least recently seen ID is evicted once `maxEntries` is reached.
 *
 * GitHub sends a redelivery with the original delivery ID, so call
 * {@link DeliveryDedupStore.delete} when handling fails if a later redelivery
 * should be processed. State lives in one process; use a shared store when
 * running several instances.
 */
export class DeliveryDedupStore {
  readonly #maxEntries: number;
  readonly #ttlMs: number | undefined;
  readonly #clock: Clock;
  /** Delivery ID to expiry time (ms); `Infinity` when there is no TTL. Map order is recency. */
  readonly #entries = new Map<string, number>();

  constructor(options: DeliveryDedupOptions = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(`maxEntries must be a positive integer, got ${maxEntries}`);
    }
    const ttlMs = options.ttlMs;
    if (ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
      throw new RangeError(`ttlMs must be a positive finite number, got ${ttlMs}`);
    }
    this.#maxEntries = maxEntries;
    this.#ttlMs = ttlMs;
    this.#clock = options.clock ?? systemClock;
  }

  /**
   * Records a delivery ID. Returns `true` the first time it is seen (process the
   * event) and `false` for a repeat (drop it). A repeat does not extend the TTL,
   * so a delivery that keeps arriving is still forgotten on schedule.
   */
  add(id: string): boolean {
    assertId(id);
    const now = this.#clock.now();
    const expiresAt = this.#entries.get(id);
    if (expiresAt !== undefined) {
      this.#entries.delete(id);
      if (expiresAt > now) {
        this.#entries.set(id, expiresAt);
        return false;
      }
    }
    this.#entries.set(id, this.#ttlMs === undefined ? Infinity : now + this.#ttlMs);
    this.#evict();
    return true;
  }

  /** True when `id` was seen and has not expired or been evicted. Does not change recency. */
  has(id: string): boolean {
    assertId(id);
    const expiresAt = this.#entries.get(id);
    if (expiresAt === undefined) return false;
    if (expiresAt > this.#clock.now()) return true;
    this.#entries.delete(id);
    return false;
  }

  /** Forgets `id`, so the next delivery with it is processed. Returns whether it was stored. */
  delete(id: string): boolean {
    assertId(id);
    return this.#entries.delete(id);
  }

  /** Number of stored IDs, including expired ones not yet looked up again. */
  get size(): number {
    return this.#entries.size;
  }

  /** Forgets every ID. */
  clear(): void {
    this.#entries.clear();
  }

  #evict(): void {
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) return;
      this.#entries.delete(oldest.value);
    }
  }
}

function assertId(id: string): void {
  if (typeof id !== 'string' || id === '') {
    throw new TypeError('Delivery ID must be a non-empty string.');
  }
}
