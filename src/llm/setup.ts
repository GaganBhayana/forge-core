import type { HttpClient } from '../http/client.ts';
import { enumOf, number, object, optional, parse, string, type Infer } from '../schema/schema.ts';
import type { Clock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import { createAnthropicProvider } from './anthropic.ts';
import { BudgetLedger, withBudget } from './budget.ts';
import { withCache, type CachedLlmProvider } from './cache.ts';
import { createOpenAiCompatibleProvider } from './openai-compatible.ts';
import { priceFor, type ModelPrice } from './pricing.ts';
import type { LlmProvider } from './types.ts';

/**
 * Schema for a provider config, for example the `llm:` block of a product's config file.
 * Unknown keys are rejected so a typo (`apikeyEnv`) is reported instead of ignored.
 */
export const providerConfigSchema = object({
  /** Which adapter to use. */
  provider: enumOf(['anthropic', 'openai-compatible']),
  /** Model ID as the API expects it. */
  model: string({ min: 1, max: 200 }),
  /**
   * Name of the environment variable that holds the API key, in the usual upper-case form
   * (`ANTHROPIC_API_KEY`). The key itself never goes in a config file. Lower-case letters are
   * refused because API keys are mixed case: a key pasted here by mistake fails the schema,
   * whose issues never quote the value, instead of being named in a "not set" error.
   */
  apiKeyEnv: string({ max: 128, pattern: /[A-Z_][A-Z0-9_]*/ }),
  /** API root. Optional for `anthropic`, required for `openai-compatible`. */
  baseUrl: optional(string({ min: 1, max: 2048 })),
  /** Price of `model`, for models the price table does not list (0 is fine for a self-hosted model). */
  pricing: optional(object({
    inputPerMTokUsd: number({ min: 0 }),
    outputPerMTokUsd: number({ min: 0 }),
  }, { unknownKeys: 'reject' })),
  /** Hard caps for every call made through the provider (see `BudgetLedger`). */
  budget: optional(object({
    maxUsd: number({ min: 0 }),
    maxTokens: number({ int: true, min: 0 }),
  }, { unknownKeys: 'reject' })),
  /** Answer repeated requests from memory (see `withCache`). */
  cache: optional(object({
    maxEntries: number({ int: true, min: 1 }),
    ttlMs: number({ min: 1 }),
  }, { unknownKeys: 'reject' })),
}, { unknownKeys: 'reject' });

/** A validated provider config. */
export type ProviderConfig = Infer<typeof providerConfigSchema>;

/** Dependencies for {@link createProvider}. */
export interface ProviderSetupOptions {
  /** Sends the requests, for example `createFetchClient()`. */
  readonly http: HttpClient;
  /** Time source for the cache TTL and `retry-after` dates. Defaults to the system clock. */
  readonly clock?: Clock;
  /** Where `apiKeyEnv` is looked up. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** What {@link createProvider} built. */
export interface ProviderSetup {
  /** The provider to call: the adapter, wrapped by the cache and then the budget when configured. */
  readonly provider: LlmProvider;
  /** The model's price, used for cost and by the budget. */
  readonly price: ModelPrice;
  /** The run's ledger when `budget` is set, for `snapshot()`. */
  readonly ledger?: BudgetLedger;
  /** The cache layer when `cache` is set, for `stats()` and `clear()`. It sits under the budget: call `provider`, since calls through `cache` are not charged or capped. */
  readonly cache?: CachedLlmProvider;
}

/** Key of the price table rows each adapter reads. */
const PRICE_KEY = { anthropic: 'anthropic', 'openai-compatible': 'openai' } as const;

function invalid(message: string, details: Readonly<Record<string, unknown>> = {}): ForgeError {
  return new ForgeError('INVALID_INPUT', message, { details });
}

/**
 * Builds an {@link LlmProvider} from a config value (typically parsed from YAML).
 *
 * The layers go adapter, then `withCache`, then `withBudget` on the outside:
 * `withBudget(withCache(adapter))`. A cache hit costs 0, so it never counts against
 * the budget, and a call the budget refuses never reaches the cache or the network.
 * The budget gets the model's price, so its dollar cap holds for concurrent calls.
 *
 * The API key is read from the environment variable named by `apiKeyEnv`. Expected
 * failures come back as a result: an invalid config is `INVALID_INPUT` with the schema
 * issues in `details.issues`; a missing, empty or malformed key is `INVALID_INPUT`
 * naming the variable (never its value); a model with no price is `NOT_FOUND`.
 */
export function createProvider(config: unknown, options: ProviderSetupOptions): Result<ProviderSetup, ForgeError> {
  const parsed = parse(providerConfigSchema, config);
  if (!parsed.ok) return err(invalid('invalid provider config', { issues: parsed.error }));
  const value = parsed.value;
  if (value.provider === 'openai-compatible' && value.baseUrl === undefined) {
    return err(invalid('invalid provider config', {
      issues: [{ code: 'invalid_type', path: 'baseUrl', message: 'required for openai-compatible' }],
    }));
  }

  const env = options.env ?? process.env;
  const apiKey = Object.hasOwn(env, value.apiKeyEnv) ? env[value.apiKeyEnv] : undefined;
  if (apiKey === undefined || apiKey === '') {
    return err(invalid(`environment variable ${value.apiKeyEnv} is not set`, { apiKeyEnv: value.apiKeyEnv }));
  }

  // The adapter checks the key, model and base URL, so build it before looking up the
  // price: an unusable model is a config issue, not a missing price.
  const adapter = buildAdapter(value, apiKey, options);
  if (!adapter.ok) return adapter;

  const overrides = value.pricing === undefined
    ? undefined
    // fromEntries defines an own property, so a model named "__proto__" stays a plain key.
    : { [PRICE_KEY[value.provider]]: Object.fromEntries([[value.model, value.pricing]]) };
  const price = priceFor(PRICE_KEY[value.provider], value.model, overrides);
  if (!price.ok) {
    if (price.error.code !== 'NOT_FOUND') return price;
    return err(new ForgeError('NOT_FOUND', 'no price for this model; add pricing to the provider config', { details: price.error.details }));
  }

  const cache = value.cache === undefined
    ? undefined
    : withCache(adapter.value, { ...value.cache, ...(options.clock === undefined ? {} : { clock: options.clock }) });
  const ledger = value.budget === undefined ? undefined : new BudgetLedger({ ...value.budget, pricing: price.value });
  const cached = cache ?? adapter.value;
  return ok({
    provider: ledger === undefined ? cached : withBudget(cached, ledger),
    price: price.value,
    ...(ledger === undefined ? {} : { ledger }),
    ...(cache === undefined ? {} : { cache }),
  });
}

/** The adapter, or `INVALID_INPUT` when the key, model or base URL is unusable. The adapters throw only fixed messages that never quote the key or URL. */
function buildAdapter(config: ProviderConfig, apiKey: string, options: ProviderSetupOptions): Result<LlmProvider, ForgeError> {
  const common = {
    http: options.http,
    apiKey,
    model: config.model,
    ...(config.pricing === undefined ? {} : { pricing: config.pricing }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  };
  try {
    return ok(config.provider === 'anthropic'
      ? createAnthropicProvider({ ...common, ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }) })
      : createOpenAiCompatibleProvider({ ...common, baseUrl: config.baseUrl ?? '' }));
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    if (error.message.startsWith('apiKey')) {
      return err(invalid(`environment variable ${config.apiKeyEnv} does not hold a valid API key`, { apiKeyEnv: config.apiKeyEnv }));
    }
    const path = error.message.startsWith('model') ? 'model' : 'baseUrl';
    return err(invalid('invalid provider config', { issues: [{ code: 'pattern', path, message: error.message }] }));
  }
}
