import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import type { Pricing } from './types.ts';

/** One row of {@link PRICE_TABLE}: list prices for one model, with where and when they were read. */
export interface PriceEntry extends Pricing {
  /** Provider key, for example `anthropic` or `openai`. */
  readonly provider: string;
  /** Model ID as sent to the provider's API. */
  readonly model: string;
  /** Dated snapshot IDs the API may report for the same model at the same price. */
  readonly snapshots?: readonly string[];
  /** Day the price was read from `sourceUrl`, as `YYYY-MM-DD`. */
  readonly asOf: string;
  /** The provider's pricing page. */
  readonly sourceUrl: string;
}

/**
 * Caller prices keyed by provider, then model ID. They win over {@link PRICE_TABLE},
 * so a stale or missing table row never blocks a run. A price of 0 is allowed,
 * for example for a self-hosted model.
 */
export type PriceOverrides = Readonly<Record<string, Readonly<Record<string, Pricing>>>>;

/** The price {@link priceFor} settled on. */
export interface ModelPrice extends Pricing {
  /** `override` when a caller price was used, `table` for a {@link PRICE_TABLE} row. */
  readonly origin: 'override' | 'table';
  /** When the table price was read; absent for overrides. */
  readonly asOf?: string;
}

const ANTHROPIC_PRICING = 'https://platform.claude.com/docs/en/about-claude/pricing';
const OPENAI_PRICING = 'https://developers.openai.com/api/docs/pricing';

type Row = Omit<PriceEntry, 'provider' | 'asOf' | 'sourceUrl'>;

function rows(provider: string, asOf: string, sourceUrl: string, list: readonly Row[]): PriceEntry[] {
  return list.map((row) => Object.freeze({
    provider,
    ...row,
    ...(row.snapshots ? { snapshots: Object.freeze([...row.snapshots]) } : {}),
    asOf,
    sourceUrl,
  }));
}

/**
 * Standard list prices, in US dollars per million tokens, for models the adapters
 * are expected to call. Batch, cache, fast-mode and regional prices are not covered.
 * Models whose price depends on prompt length (such as `claude-haiku-5-5` or the
 * `gpt-6` family) are left out on purpose, since one flat price would be wrong for
 * some requests: pass them as {@link PriceOverrides}. Prices change; check `asOf`.
 */
export const PRICE_TABLE: readonly PriceEntry[] = Object.freeze([
  ...rows('anthropic', '2026-12-12', ANTHROPIC_PRICING, [
    { model: 'claude-fable-5-2', inputPerMTokUsd: 8, outputPerMTokUsd: 40 },
    { model: 'claude-opus-5-5', inputPerMTokUsd: 4, outputPerMTokUsd: 20 },
    { model: 'claude-sonnet-5-5', inputPerMTokUsd: 2, outputPerMTokUsd: 10 },
    { model: 'claude-opus-5', inputPerMTokUsd: 5, outputPerMTokUsd: 25 },
    { model: 'claude-sonnet-5', inputPerMTokUsd: 2, outputPerMTokUsd: 10 },
    { model: 'claude-opus-4-8', inputPerMTokUsd: 5, outputPerMTokUsd: 25 },
    { model: 'claude-opus-4-7', inputPerMTokUsd: 5, outputPerMTokUsd: 25 },
    { model: 'claude-opus-4-6', inputPerMTokUsd: 5, outputPerMTokUsd: 25 },
    { model: 'claude-sonnet-4-6', inputPerMTokUsd: 3, outputPerMTokUsd: 15 },
    { model: 'claude-opus-4-5', snapshots: ['claude-opus-4-5-20251101'], inputPerMTokUsd: 5, outputPerMTokUsd: 25 },
    { model: 'claude-haiku-4-5', snapshots: ['claude-haiku-4-5-20251001'], inputPerMTokUsd: 1, outputPerMTokUsd: 5 },
  ]),
  ...rows('openai', '2026-12-12', OPENAI_PRICING, [
    { model: 'gpt-5.4-mini', inputPerMTokUsd: 0.75, outputPerMTokUsd: 4.5 },
    { model: 'gpt-4.1', snapshots: ['gpt-4.1-2025-04-14'], inputPerMTokUsd: 2, outputPerMTokUsd: 8 },
    { model: 'gpt-4.1-mini', snapshots: ['gpt-4.1-mini-2025-04-14'], inputPerMTokUsd: 0.4, outputPerMTokUsd: 1.6 },
    { model: 'gpt-4o', snapshots: ['gpt-4o-2024-08-06', 'gpt-4o-2024-11-20'], inputPerMTokUsd: 2.5, outputPerMTokUsd: 10 },
    { model: 'gpt-4o-mini', snapshots: ['gpt-4o-mini-2024-07-18'], inputPerMTokUsd: 0.15, outputPerMTokUsd: 0.6 },
  ]),
]);

/** Table rows by provider, then by model ID and every snapshot ID. */
const BY_ID: ReadonlyMap<string, ReadonlyMap<string, PriceEntry>> = (() => {
  const byProvider = new Map<string, Map<string, PriceEntry>>();
  for (const entry of PRICE_TABLE) {
    const ids = byProvider.get(entry.provider) ?? new Map<string, PriceEntry>();
    for (const id of [entry.model, ...(entry.snapshots ?? [])]) ids.set(id, entry);
    byProvider.set(entry.provider, ids);
  }
  return byProvider;
})();

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownValue(record: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function isPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function clip(text: string): string {
  return text.length > 100 ? `${text.slice(0, 100)}…` : text;
}

function invalidOverride(message: string, details: Record<string, string>): Result<never, ForgeError> {
  return err(new ForgeError('INVALID_INPUT', message, { details }));
}

/** Validates the override found under `key`, which is `model` or the table model a snapshot belongs to. */
function fromOverride(price: unknown, provider: string, model: string, key: string): Result<ModelPrice, ForgeError> {
  const candidate = (isRecord(price) ? price : {}) as Partial<Pricing>;
  const { inputPerMTokUsd, outputPerMTokUsd } = candidate;
  if (!isPrice(inputPerMTokUsd) || !isPrice(outputPerMTokUsd)) {
    return invalidOverride('price override needs finite, non-negative inputPerMTokUsd and outputPerMTokUsd', {
      provider: clip(provider), model: clip(model), overrideKey: clip(key),
    });
  }
  return ok({ inputPerMTokUsd, outputPerMTokUsd, origin: 'override' });
}

/** The override result for `model`, or undefined when no override applies. */
function lookupOverride(overrides: unknown, provider: string, model: string, entry: PriceEntry | undefined): Result<ModelPrice, ForgeError> | undefined {
  if (!isRecord(overrides)) {
    return invalidOverride('price overrides must be an object keyed by provider', { provider: clip(provider), model: clip(model) });
  }
  const forProvider = ownValue(overrides, provider);
  if (forProvider === undefined) return undefined;
  if (!isRecord(forProvider)) {
    return invalidOverride('price overrides for a provider must be an object keyed by model', { provider: clip(provider), model: clip(model) });
  }
  const keys = entry !== undefined && entry.model !== model ? [model, entry.model] : [model];
  for (const key of keys) {
    const price = ownValue(forProvider, key);
    if (price !== undefined) return fromOverride(price, provider, model, key);
  }
  return undefined;
}

/**
 * Price of `model` from `provider`. An override for the exact ID wins, then an override
 * for the table model a snapshot ID belongs to, then the table. IDs match exactly
 * (case and whitespace count). Returns `NOT_FOUND` when nothing matches and
 * `INVALID_INPUT` when the matching override is not a valid price, or when `overrides`
 * or the provider's entry in it is not an object.
 */
export function priceFor(provider: string, model: string, overrides?: PriceOverrides): Result<ModelPrice, ForgeError> {
  const entry = BY_ID.get(provider)?.get(model);
  if (overrides !== undefined) {
    const fromCaller = lookupOverride(overrides, provider, model, entry);
    if (fromCaller !== undefined) return fromCaller;
  }
  if (entry !== undefined) {
    return ok({ inputPerMTokUsd: entry.inputPerMTokUsd, outputPerMTokUsd: entry.outputPerMTokUsd, origin: 'table', asOf: entry.asOf });
  }
  return err(new ForgeError('NOT_FOUND', 'no price for this model; pass a price override', {
    details: { provider: clip(provider), model: clip(model) },
  }));
}
