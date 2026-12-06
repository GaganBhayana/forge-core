import type { KeyObject } from 'node:crypto';
import type { HttpClient, HttpResponse } from '../http/client.ts';
import { describeTarget } from '../http/client.ts';
import { object, parse, string } from '../schema/schema.ts';
import { systemClock, type Clock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import { retry, type BackoffOptions } from '../util/retry.ts';
import { createAppJwt, loadAppPrivateKey } from './app-jwt.ts';
import { errorFromResponse, type TokenSource } from './rest.ts';

/** A cached token is replaced once it is this close to expiry: 5 minutes. */
export const INSTALLATION_TOKEN_REFRESH_MS = 5 * 60 * 1000;

/** An installation access token and when GitHub says it expires. */
export interface InstallationToken {
  /** The token, for an `Authorization: Bearer` header. Never log it. */
  readonly token: string;
  /** Expiry in milliseconds since the Unix epoch, from `expires_at`. */
  readonly expiresAt: number;
}

/** Options for {@link createInstallationTokenCache}. */
export interface InstallationTokenCacheOptions extends BackoffOptions {
  readonly http: HttpClient;
  /** The numeric App ID or the App's Client ID, as for `createAppJwt`. */
  readonly appId: number | string;
  /** The App's private key PEM, or a key from `loadAppPrivateKey`. */
  readonly privateKey: string | KeyObject;
  /** API root. Defaults to `https://api.github.com`; set it for GitHub Enterprise Server. */
  readonly baseUrl?: string;
  /** Defaults to `forge-core`. */
  readonly userAgent?: string;
  /** Time source for expiry checks, JWTs and retry waits. Defaults to the system clock. */
  readonly clock?: Clock;
  /** How long before expiry a cached token is replaced. Defaults to {@link INSTALLATION_TOKEN_REFRESH_MS}. */
  readonly refreshBeforeMs?: number;
  /** Attempts per token request, including the first. Defaults to 3. */
  readonly maxAttempts?: number;
}

/** Installation tokens per installation ID, fetched on demand and reused until close to expiry. */
export interface InstallationTokenCache {
  /**
   * Returns a token for the installation: the cached one while it has more than
   * `refreshBeforeMs` left, otherwise a new one. Concurrent calls for the same
   * installation share one request. Failures are returned, never cached. If a
   * refresh fails with a retryable error (5xx, timeout, rate limit) after its
   * retries, the cached token is returned while it has not expired.
   */
  get(installationId: number): Promise<Result<InstallationToken, ForgeError>>;
  /**
   * A token source for `createGitHubRest` that reads through this cache. It
   * rejects with the `ForgeError` on failure; the REST client returns that error
   * without retrying, since the cache has already retried.
   */
  tokenSource(installationId: number): TokenSource;
  /** Drops the cached token, for example after GitHub rejects it or the installation changes. */
  invalidate(installationId: number): void;
}

const DEFAULT_BASE_URL = 'https://api.github.com';
const API_VERSION = '2022-11-28';
/** Printable ASCII without spaces, so the token is safe in a header. */
const TOKEN = /^[\x21-\x7e]{1,1024}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const tokenResponse = object({ token: string(), expires_at: string() });

/**
 * Creates an {@link InstallationTokenCache} that exchanges App JWTs for
 * installation tokens (`POST /app/installations/{id}/access_tokens`).
 *
 * The key and App ID are checked once here; a bad one is returned as the
 * `INVALID_INPUT` error from `createAppJwt`. A fresh JWT is signed for every
 * request. Errors map like the REST client's (401 to `UNAUTHORIZED`, 404 to
 * `NOT_FOUND`, ...); transport, 5xx and rate-limit failures are retried, and a
 * malformed or already expired token is `UPSTREAM`. Error messages never
 * contain a token. Throws a `RangeError` for a negative `refreshBeforeMs`.
 */
export function createInstallationTokenCache(
  options: InstallationTokenCacheOptions,
): Result<InstallationTokenCache, ForgeError> {
  const refreshBeforeMs = options.refreshBeforeMs ?? INSTALLATION_TOKEN_REFRESH_MS;
  if (!Number.isFinite(refreshBeforeMs) || refreshBeforeMs < 0) {
    throw new RangeError(`refreshBeforeMs must be a non-negative finite number, got ${refreshBeforeMs}`);
  }
  const clock = options.clock ?? systemClock;
  const key = typeof options.privateKey === 'string' ? loadAppPrivateKey(options.privateKey) : ok(options.privateKey);
  if (!key.ok) return key;
  const jwtOptions = { appId: options.appId, privateKey: key.value, clock };
  const trial = createAppJwt(jwtOptions);
  if (!trial.ok) return trial;

  const root = new URL(options.baseUrl ?? DEFAULT_BASE_URL).href.replace(/\/+$/, '');
  const { baseDelayMs, maxDelayMs, random, maxAttempts } = options;
  const retryOptions = {
    clock,
    ...(baseDelayMs === undefined ? {} : { baseDelayMs }),
    ...(maxDelayMs === undefined ? {} : { maxDelayMs }),
    ...(random === undefined ? {} : { random }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
  };
  const cache = new Map<number, InstallationToken>();
  /** Requests in progress. `id` tells a flight apart from a newer one started after invalidate(). */
  const inflight = new Map<number, { readonly id: object; readonly request: Promise<Result<InstallationToken, ForgeError>> }>();

  function fetchToken(installationId: number): Promise<Result<InstallationToken, ForgeError>> {
    const url = `${root}/app/installations/${installationId}/access_tokens`;
    const where = describeTarget({ method: 'POST', url });
    return retry(async () => {
      const jwt = createAppJwt(jwtOptions);
      if (!jwt.ok) return jwt;
      const sent = await options.http.request({
        method: 'POST',
        url,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${jwt.value.token}`,
          'user-agent': options.userAgent ?? 'forge-core',
          'x-github-api-version': API_VERSION,
        },
      });
      if (!sent.ok) return sent;
      const { status } = sent.value;
      if (status < 200 || status >= 300) return err(errorFromResponse(sent.value, where, clock.now()));
      return readToken(sent.value, where, clock.now());
    }, retryOptions);
  }

  function store(installationId: number, token: InstallationToken): void {
    const now = clock.now();
    for (const [id, cached] of cache) if (cached.expiresAt <= now) cache.delete(id);
    cache.set(installationId, token);
  }

  function get(installationId: number): Promise<Result<InstallationToken, ForgeError>> {
    if (!Number.isSafeInteger(installationId) || installationId < 1) {
      return Promise.resolve(err(new ForgeError('INVALID_INPUT', `expected a positive integer installation id, got ${installationId}`)));
    }
    const cached = cache.get(installationId);
    if (cached !== undefined && clock.now() < cached.expiresAt - refreshBeforeMs) return Promise.resolve(ok(cached));
    const pending = inflight.get(installationId);
    if (pending !== undefined) return pending.request;

    const id = {};
    const request = (async () => {
      try {
        const result = await fetchToken(installationId);
        // An invalidate() during the request drops or replaces this flight; then the result is not cached.
        if (inflight.get(installationId)?.id !== id) return result;
        if (result.ok) {
          store(installationId, result.value);
          return result;
        }
        // A refresh that failed for a passing reason keeps a token that has not expired yet in use.
        const current = cache.get(installationId);
        if (result.error.retryable && current !== undefined && clock.now() < current.expiresAt) return ok(current);
        return result;
      } finally {
        if (inflight.get(installationId)?.id === id) inflight.delete(installationId);
      }
    })();
    inflight.set(installationId, { id, request });
    return request;
  }

  return ok({
    get,
    tokenSource: (installationId) => async () => {
      const result = await get(installationId);
      if (!result.ok) throw result.error;
      return result.value.token;
    },
    invalidate(installationId) {
      cache.delete(installationId);
      inflight.delete(installationId);
    },
  });
}

function readToken(response: HttpResponse, where: string, nowMs: number): Result<InstallationToken, ForgeError> {
  let json: unknown;
  try {
    json = JSON.parse(response.body);
  } catch (cause) {
    return err(new ForgeError('UPSTREAM', `${where}: response is not JSON`, { cause }));
  }
  const parsed = parse(tokenResponse, json, { maxIssues: 5 });
  if (!parsed.ok) {
    return err(new ForgeError('UPSTREAM', `${where}: unexpected response shape`, { details: { issues: parsed.error } }));
  }
  const { token, expires_at: expiry } = parsed.value;
  if (!TOKEN.test(token)) return err(new ForgeError('UPSTREAM', `${where}: the token is empty or has invalid characters`));
  const expiresAt = ISO_TIME.test(expiry) ? Date.parse(expiry) : Number.NaN;
  if (!Number.isFinite(expiresAt)) return err(new ForgeError('UPSTREAM', `${where}: expires_at is not an ISO 8601 time`));
  if (expiresAt <= nowMs) return err(new ForgeError('UPSTREAM', `${where}: the token has already expired`));
  return ok({ token, expiresAt });
}
