import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { FakeHttpClient, jsonResponse, type FakeHandler, type FakeReply } from '../http/fake.ts';
import { FakeClock } from '../util/clock.ts';
import { ForgeError, isForgeError } from '../util/errors.ts';
import type { Result } from '../util/result.ts';
import {
  createInstallationTokenCache,
  INSTALLATION_TOKEN_REFRESH_MS,
  type InstallationToken,
  type InstallationTokenCache,
  type InstallationTokenCacheOptions,
} from './installation-token.ts';
import { createGitHubRest } from './rest.ts';

// Generated per run so no private key, even a test one, is committed.
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const START = Date.parse('2026-12-06T04:00:00Z');
const HOUR = 60 * 60 * 1000;
const API = 'https://api.github.com';

function tokenBody(token: string, expiresAt: number = START + HOUR): Record<string, unknown> {
  return { token, expires_at: new Date(expiresAt).toISOString().replace('.000', ''), permissions: { contents: 'read' } };
}

function setup(replies: readonly FakeReply[] | FakeHandler, overrides: Partial<InstallationTokenCacheOptions> = {}) {
  const http = new FakeHttpClient(replies);
  const clock = new FakeClock({ start: START, autoAdvance: true });
  const created = createInstallationTokenCache({ http, appId: 42, privateKey: PEM, clock, random: () => 0, ...overrides });
  if (!created.ok) assert.fail(created.error.message);
  return { http, clock, cache: created.value };
}

function value(result: Result<InstallationToken, ForgeError>): InstallationToken {
  if (!result.ok) assert.fail(`expected ok, got ${result.error.code}: ${result.error.message}`);
  return result.value;
}

function failure(result: Result<unknown, ForgeError>): ForgeError {
  if (result.ok) assert.fail('expected a failure');
  return result.error;
}

/** A reply the test releases by hand, to hold a request in flight. */
function deferred(): { promise: Promise<FakeReply>; resolve: (reply: FakeReply) => void } {
  let resolve: (reply: FakeReply) => void = () => {};
  const promise = new Promise<FakeReply>((r) => (resolve = r));
  return { promise, resolve };
}

describe('createInstallationTokenCache requests', () => {
  it('exchanges a signed App JWT for an installation token', async () => {
    const { http, cache } = setup([jsonResponse(201, tokenBody('ghs_one'))]);
    assert.deepEqual(value(await cache.get(7)), { token: 'ghs_one', expiresAt: START + HOUR });

    const request = http.requests[0];
    assert.equal(request?.method, 'POST');
    assert.equal(request?.url, `${API}/app/installations/7/access_tokens`);
    assert.equal(request?.body, undefined);
    assert.equal(request?.headers?.['accept'], 'application/vnd.github+json');
    assert.equal(request?.headers?.['x-github-api-version'], '2022-11-28');
    assert.equal(request?.headers?.['user-agent'], 'forge-core');
    const jwt = request?.headers?.['authorization']?.replace(/^Bearer /, '') ?? '';
    const [header = '', payload = '', signature = ''] = jwt.split('.');
    assert.equal(verify('sha256', Buffer.from(`${header}.${payload}`), rsa.publicKey, Buffer.from(signature, 'base64url')), true);
    assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), {
      iat: START / 1000 - 60,
      exp: START / 1000 + 540,
      iss: 42,
    });
  });

  it('uses the base URL and user agent it is given', async () => {
    const { http, cache } = setup([jsonResponse(201, tokenBody('ghs_ghe'))], {
      baseUrl: 'https://ghe.example/api/v3/',
      userAgent: 'proof-app',
    });
    value(await cache.get(3));
    assert.equal(http.requests[0]?.url, 'https://ghe.example/api/v3/app/installations/3/access_tokens');
    assert.equal(http.requests[0]?.headers?.['user-agent'], 'proof-app');
  });
});

describe('createInstallationTokenCache caching', () => {
  it('reuses a token until 5 minutes before it expires', async () => {
    const { http, clock, cache } = setup([
      jsonResponse(201, tokenBody('ghs_one')),
      jsonResponse(201, tokenBody('ghs_two', START + 2 * HOUR)),
    ]);
    assert.equal(value(await cache.get(7)).token, 'ghs_one');
    clock.advance(HOUR - INSTALLATION_TOKEN_REFRESH_MS - 1);
    assert.equal(value(await cache.get(7)).token, 'ghs_one');
    assert.equal(http.requests.length, 1);

    clock.advance(1);
    assert.equal(value(await cache.get(7)).token, 'ghs_two');
    assert.equal(value(await cache.get(7)).token, 'ghs_two');
    assert.equal(http.requests.length, 2);
  });

  it('keeps tokens per installation', async () => {
    const { http, cache } = setup((request) => {
      const id = /installations\/(\d+)\//.exec(request.url)?.[1] ?? '?';
      return jsonResponse(201, tokenBody(`ghs_for_${id}`));
    });
    assert.equal(value(await cache.get(1)).token, 'ghs_for_1');
    assert.equal(value(await cache.get(2)).token, 'ghs_for_2');
    assert.equal(value(await cache.get(1)).token, 'ghs_for_1');
    assert.equal(http.requests.length, 2);
  });

  it('honours a custom refresh window', async () => {
    const { http, clock, cache } = setup(
      [jsonResponse(201, tokenBody('ghs_one')), jsonResponse(201, tokenBody('ghs_two', START + 2 * HOUR))],
      { refreshBeforeMs: 0 },
    );
    value(await cache.get(7));
    clock.advance(HOUR - 1);
    assert.equal(value(await cache.get(7)).token, 'ghs_one');
    clock.advance(1);
    assert.equal(value(await cache.get(7)).token, 'ghs_two');
    assert.equal(http.requests.length, 2);
  });

  it('returns a token that is already inside the refresh window but fetches again next time', async () => {
    const { http, cache } = setup([
      jsonResponse(201, tokenBody('ghs_short', START + 60_000)),
      jsonResponse(201, tokenBody('ghs_long')),
    ]);
    assert.equal(value(await cache.get(7)).token, 'ghs_short');
    assert.equal(value(await cache.get(7)).token, 'ghs_long');
    assert.equal(http.requests.length, 2);
  });

  it('refetches after invalidate', async () => {
    const { http, cache } = setup([jsonResponse(201, tokenBody('ghs_one')), jsonResponse(201, tokenBody('ghs_two'))]);
    value(await cache.get(7));
    cache.invalidate(7);
    assert.equal(value(await cache.get(7)).token, 'ghs_two');
    assert.equal(http.requests.length, 2);
  });
});

describe('createInstallationTokenCache refresh failures', () => {
  const REFRESH_AT = START + HOUR - INSTALLATION_TOKEN_REFRESH_MS;

  it('keeps using a token that has not expired when the refresh keeps failing with a 5xx', async () => {
    const { http, clock, cache } = setup([
      jsonResponse(201, tokenBody('ghs_old')),
      jsonResponse(502, {}),
      jsonResponse(502, {}),
      jsonResponse(502, {}),
      jsonResponse(201, tokenBody('ghs_new', START + 2 * HOUR)),
    ]);
    assert.equal(value(await cache.get(7)).token, 'ghs_old');
    clock.advance(REFRESH_AT - clock.now());
    assert.equal(value(await cache.get(7)).token, 'ghs_old');
    assert.equal(http.requests.length, 4);
    // The next call tries again rather than trusting the old token for its remaining minutes.
    assert.equal(value(await cache.get(7)).token, 'ghs_new');
    assert.equal(http.requests.length, 5);
  });

  it('returns the failure once the cached token has expired', async () => {
    const { clock, cache } = setup([jsonResponse(201, tokenBody('ghs_old')), jsonResponse(503, {})], { maxAttempts: 1 });
    assert.equal(value(await cache.get(7)).token, 'ghs_old');
    clock.advance(START + HOUR - clock.now());
    assert.equal(failure(await cache.get(7)).code, 'UPSTREAM');
  });

  it('returns a non-retryable failure even while the cached token is valid', async () => {
    const { clock, cache } = setup([jsonResponse(201, tokenBody('ghs_old')), jsonResponse(404, { message: 'Not Found' })]);
    assert.equal(value(await cache.get(7)).token, 'ghs_old');
    clock.advance(REFRESH_AT - clock.now());
    assert.equal(failure(await cache.get(7)).code, 'NOT_FOUND');
  });

  it('does not fall back to a token dropped by invalidate', async () => {
    const { clock, cache } = setup([jsonResponse(201, tokenBody('ghs_old')), jsonResponse(500, {})], { maxAttempts: 1 });
    assert.equal(value(await cache.get(7)).token, 'ghs_old');
    clock.advance(REFRESH_AT - clock.now());
    cache.invalidate(7);
    assert.equal(failure(await cache.get(7)).code, 'UPSTREAM');
  });
});

describe('createInstallationTokenCache single flight', () => {
  it('shares one request between concurrent callers', async () => {
    const reply = deferred();
    const { http, cache } = setup(() => reply.promise);
    const calls = [cache.get(7), cache.get(7), cache.get(7)];
    await Promise.resolve();
    reply.resolve(jsonResponse(201, tokenBody('ghs_shared')));
    const results = await Promise.all(calls);
    assert.deepEqual(results.map((r) => value(r).token), ['ghs_shared', 'ghs_shared', 'ghs_shared']);
    assert.equal(http.requests.length, 1);
  });

  it('gives every waiter the failure and does not cache it', async () => {
    const reply = deferred();
    let count = 0;
    const { http, cache } = setup(() => (++count === 1 ? reply.promise : jsonResponse(201, tokenBody('ghs_later'))));
    const calls = [cache.get(7), cache.get(7)];
    reply.resolve(jsonResponse(404, { message: 'Not Found' }));
    for (const result of await Promise.all(calls)) assert.equal(failure(result).code, 'NOT_FOUND');
    assert.equal(value(await cache.get(7)).token, 'ghs_later');
    assert.equal(http.requests.length, 2);
  });

  it('does not cache a token from a request started before invalidate', async () => {
    const first = deferred();
    let count = 0;
    const { cache } = setup(() => (++count === 1 ? first.promise : jsonResponse(201, tokenBody('ghs_new'))));
    const stale = cache.get(7);
    cache.invalidate(7);
    assert.equal(value(await cache.get(7)).token, 'ghs_new');
    first.resolve(jsonResponse(201, tokenBody('ghs_old')));
    assert.equal(value(await stale).token, 'ghs_old');
    assert.equal(value(await cache.get(7)).token, 'ghs_new');
  });

  it('starts a new request after the previous one threw', async () => {
    const { http, cache } = setup([]);
    await assert.rejects(cache.get(7), /no reply queued/);
    await assert.rejects(cache.get(7), /no reply queued/);
    assert.equal(http.requests.length, 2);
  });
});

describe('createInstallationTokenCache failures', () => {
  it('rejects an installation id that is not a positive integer without a request', async () => {
    const { http, cache } = setup([]);
    for (const id of [0, -1, 1.5, Number.NaN, 2 ** 60]) {
      assert.ok(isForgeError(failure(await cache.get(id)), 'INVALID_INPUT'), String(id));
    }
    assert.equal(http.requests.length, 0);
  });

  it('maps a rejected JWT to UNAUTHORIZED without retrying', async () => {
    const { http, cache } = setup([jsonResponse(401, { message: 'A JSON web token could not be decoded' })]);
    const error = failure(await cache.get(7));
    assert.equal(error.code, 'UNAUTHORIZED');
    assert.equal(error.details['status'], 401);
    assert.equal(http.requests.length, 1);
  });

  it('retries server errors and transport failures with a fresh JWT', async () => {
    const { http, clock, cache } = setup([
      jsonResponse(502, { message: 'Bad Gateway' }),
      new ForgeError('TIMEOUT', 'no response'),
      jsonResponse(201, tokenBody('ghs_third_time')),
    ]);
    assert.equal(value(await cache.get(7)).token, 'ghs_third_time');
    assert.equal(http.requests.length, 3);
    assert.deepEqual(clock.sleeps, [0, 0]);
  });

  it('gives up after maxAttempts', async () => {
    const { http, cache } = setup([jsonResponse(500, {}), jsonResponse(500, {})], { maxAttempts: 2 });
    assert.equal(failure(await cache.get(7)).code, 'UPSTREAM');
    assert.equal(http.requests.length, 2);
  });

  it('treats malformed and expired tokens as UPSTREAM without echoing them', async () => {
    const bodies: [string, string | Record<string, unknown>][] = [
      ['not JSON', 'ghs_secret{'],
      ['missing token', { expires_at: '2026-12-06T05:00:00Z' }],
      ['empty token', tokenBody('')],
      ['token with a line break', tokenBody('ghs_secret\r\nx-evil: 1')],
      ['token with a space', tokenBody('ghs secret')],
      ['bad expiry', { token: 'ghs_secret', expires_at: 'tomorrow' }],
      ['date-only expiry', { token: 'ghs_secret', expires_at: '2026-12-07' }],
      ['expired', tokenBody('ghs_secret', START - 1000)],
      ['expires now', tokenBody('ghs_secret', START)],
    ];
    for (const [name, body] of bodies) {
      const reply = typeof body === 'string' ? { status: 201, headers: {}, body } : jsonResponse(201, body);
      const { cache } = setup([reply], { maxAttempts: 1 });
      const error = failure(await cache.get(7));
      assert.equal(error.code, 'UPSTREAM', name);
      assert.doesNotMatch(JSON.stringify(error.toJSON()), /secret/, name);
    }
  });

  it('accepts fractional seconds and offsets in expires_at', async () => {
    const { cache } = setup([jsonResponse(201, { token: 'ghs_ok', expires_at: '2026-12-06T10:30:00.250+05:30' })]);
    assert.equal(value(await cache.get(7)).expiresAt, START + HOUR + 250);
  });
});

describe('createInstallationTokenCache setup', () => {
  it('returns the key or App ID error instead of a cache', () => {
    const http = new FakeHttpClient([]);
    const badKey = createInstallationTokenCache({ http, appId: 42, privateKey: 'not a key' });
    assert.equal(badKey.ok ? undefined : badKey.error.details['reason'], 'key-format');
    const badId = createInstallationTokenCache({ http, appId: 0, privateKey: PEM });
    assert.equal(badId.ok ? undefined : badId.error.details['reason'], 'app-id');
    assert.equal(http.requests.length, 0);
  });

  it('throws for a negative refresh window', () => {
    const http = new FakeHttpClient([]);
    assert.throws(() => createInstallationTokenCache({ http, appId: 42, privateKey: PEM, refreshBeforeMs: -1 }), RangeError);
  });
});

describe('InstallationTokenCache.tokenSource', () => {
  function restWith(cache: InstallationTokenCache, http: FakeHttpClient) {
    return createGitHubRest({ http, token: cache.tokenSource(7), clock: new FakeClock({ autoAdvance: true }), maxAttempts: 1 });
  }

  it('feeds cached installation tokens to the REST client', async () => {
    const { cache } = setup([jsonResponse(201, tokenBody('ghs_rest'))]);
    const api = new FakeHttpClient([jsonResponse(200, []), jsonResponse(200, [])]);
    const rest = restWith(cache, api);
    assert.ok((await rest.listIssueComments({ owner: 'octo', repo: 'demo' }, 1)).ok);
    assert.ok((await rest.listIssueComments({ owner: 'octo', repo: 'demo' }, 1)).ok);
    assert.deepEqual(api.requests.map((r) => r.headers?.['authorization']), ['Bearer ghs_rest', 'Bearer ghs_rest']);
  });

  it('does not multiply token requests by the REST client retries', async () => {
    const { http, cache } = setup(() => jsonResponse(502, {}));
    const rest = createGitHubRest({ http: new FakeHttpClient([]), token: cache.tokenSource(7), clock: new FakeClock({ autoAdvance: true }) });
    assert.equal(failure(await rest.getPullRequest({ owner: 'octo', repo: 'demo' }, 1)).code, 'UPSTREAM');
    assert.equal(http.requests.length, 3);

    const limited = setup(() => jsonResponse(429, { message: 'slow down' }, { 'retry-after': '50' }));
    const clock = new FakeClock({ autoAdvance: true });
    const poster = createGitHubRest({ http: new FakeHttpClient([]), token: limited.cache.tokenSource(7), clock });
    assert.equal(failure(await poster.createIssueComment({ owner: 'octo', repo: 'demo' }, 1, 'hi')).code, 'RATE_LIMITED');
    assert.equal(limited.http.requests.length, 3);
    assert.deepEqual(limited.clock.sleeps, [50_000, 50_000]);
    assert.deepEqual(clock.sleeps, []);
  });

  it('turns a token failure into the REST call result', async () => {
    const { cache } = setup([jsonResponse(404, { message: 'Not Found' })]);
    const api = new FakeHttpClient([]);
    const result = await restWith(cache, api).listIssueComments({ owner: 'octo', repo: 'demo' }, 1);
    assert.equal(failure(result).code, 'NOT_FOUND');
    assert.equal(api.requests.length, 0);
  });
});
