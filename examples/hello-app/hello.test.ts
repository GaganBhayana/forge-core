import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLogger } from 'forge-core';
import { createApp, createInstallationTokenCache, signBody, type WebhookJob } from 'forge-core/github';
import { FakeHttpClient, jsonResponse, type FakeReply, type HttpRequest } from 'forge-core/http';
import { HELLO_BODY, HELLO_MARKER, helloHandlers } from './hello.ts';

const SECRET = 'hello-app-test-secret';
const BOT = 'hello-app[bot]';
const API = 'https://api.github.com';
const COMMENTS = `${API}/repos/octo-org/hello-world/issues/42/comments`;
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const fixture = (name: string): Promise<string> =>
  readFile(new URL(`../../test/fixtures/webhooks/${name}.json`, import.meta.url), 'utf8');

const comment = (id: number, login: string, body: string) => ({
  id,
  body,
  html_url: `https://github.com/octo-org/hello-world/pull/42#issuecomment-${id}`,
  user: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' },
});

/** Fakes the GitHub API: an installation token, the PR's comments, and creating or updating one. */
function fakeGitHub(existing: ReturnType<typeof comment>[]): FakeHttpClient {
  return new FakeHttpClient((request: HttpRequest): FakeReply => {
    if (request.method === 'POST' && request.url === `${API}/app/installations/12345678/access_tokens`) {
      return jsonResponse(201, { token: 'ghs_test', expires_at: '2099-01-01T00:00:00Z' });
    }
    if (request.method === 'GET' && request.url.startsWith(COMMENTS)) return jsonResponse(200, existing);
    if (request.method === 'POST' && request.url === COMMENTS) {
      const sent = JSON.parse(request.body ?? '{}') as { body: string };
      return jsonResponse(201, comment(900, BOT, sent.body));
    }
    return jsonResponse(404, { message: 'Not Found' });
  });
}

/** Serves the hello app's handlers with `createApp`, keeping each job so the test can run it. */
async function serveHello(t: { after(fn: () => unknown): void }, http: FakeHttpClient) {
  const jobs: WebhookJob[] = [];
  const tokens = createInstallationTokenCache({ http, appId: 1, privateKey });
  assert.ok(tokens.ok);
  const app = createApp({
    secret: SECRET,
    handlers: helloHandlers(BOT),
    github: { http, tokens: tokens.value },
    schedule: (job) => void jobs.push(job),
    log: createLogger({ sink: () => undefined }),
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  let deliveries = 0;
  const post = (event: string, body: string, options: { secret?: string; deliveryId?: string } = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': options.deliveryId ?? `hello-app-${(deliveries += 1)}`,
        'x-hub-signature-256': signBody(options.secret ?? SECRET, body),
      },
    });
  return { jobs, post };
}

test('hello app comments hello once on a newly opened pull request', async (t) => {
  const http = fakeGitHub([comment(1, 'octocat', `${HELLO_MARKER}\nnot the app's comment`)]);
  const { jobs, post } = await serveHello(t, http);

  assert.equal((await post('pull_request', await fixture('pull_request.opened'))).status, 202);
  assert.equal(jobs.length, 1);
  assert.deepEqual(await jobs[0]?.run(), { ok: true, value: undefined });

  const created = http.requests.filter((request) => request.method === 'POST' && request.url === COMMENTS);
  assert.equal(created.length, 1, "a marker in someone else's comment is not the app's comment");
  assert.equal(JSON.parse(created[0]?.body ?? '{}').body, `${HELLO_MARKER}\n${HELLO_BODY}`);
  const auth = created[0]?.headers?.['authorization'];
  assert.equal(auth, 'Bearer ghs_test', 'the comment is posted as the installation');
});

test('hello app leaves its existing hello alone when it runs again', async (t) => {
  const http = fakeGitHub([comment(7, BOT, `${HELLO_MARKER}\n${HELLO_BODY}`)]);
  const { jobs, post } = await serveHello(t, http);
  assert.equal((await post('pull_request', await fixture('pull_request.opened'))).status, 202);
  assert.deepEqual(await jobs[0]?.run(), { ok: true, value: undefined });
  assert.deepEqual(
    http.requests.map((request) => request.method),
    ['POST', 'GET'],
    'only the token and the comment list: nothing is posted or edited',
  );
});

test('hello app answers a redelivery with the same ID as a duplicate and runs nothing', async (t) => {
  const http = fakeGitHub([]);
  const { jobs, post } = await serveHello(t, http);
  const body = await fixture('pull_request.opened');
  assert.equal((await post('pull_request', body, { deliveryId: 'redelivered-1' })).status, 202);
  assert.deepEqual(await jobs[0]?.run(), { ok: true, value: undefined });
  const again = await post('pull_request', body, { deliveryId: 'redelivered-1' });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { status: 'duplicate' });
  assert.equal(jobs.length, 1);
  assert.equal(http.requests.filter((request) => request.method === 'POST' && request.url === COMMENTS).length, 1);
});

test('hello app fails a delivery with no installation without calling GitHub', async (t) => {
  const http = fakeGitHub([]);
  const { jobs, post } = await serveHello(t, http);
  const { installation: _installation, ...payload } = JSON.parse(await fixture('pull_request.opened')) as Record<string, unknown>;
  assert.equal((await post('pull_request', JSON.stringify(payload))).status, 202);
  const run = await jobs[0]?.run();
  assert.equal(run?.ok, false);
  assert.equal(!run?.ok && (run?.error.cause as { code?: string } | undefined)?.code, 'INVALID_INPUT');
  assert.equal(http.requests.length, 0);
});

test('hello app reports a GitHub failure so the delivery can be retried', async (t) => {
  const http = new FakeHttpClient((request) =>
    request.url.endsWith('/access_tokens')
      ? jsonResponse(201, { token: 'ghs_test', expires_at: '2099-01-01T00:00:00Z' })
      : jsonResponse(403, { message: 'Resource not accessible by integration' }),
  );
  const { jobs, post } = await serveHello(t, http);
  assert.equal((await post('pull_request', await fixture('pull_request.opened'))).status, 202);
  const run = await jobs[0]?.run();
  assert.equal(run?.ok, false);
  assert.equal(!run?.ok && (run?.error.cause as { code?: string } | undefined)?.code, 'UNAUTHORIZED');
});

test('hello app ignores other events and refuses unsigned deliveries', async (t) => {
  const http = fakeGitHub([]);
  const { jobs, post } = await serveHello(t, http);
  assert.equal((await post('push', await fixture('push'))).status, 200, 'no handler for push');
  assert.equal((await post('pull_request', await fixture('pull_request.opened'), { secret: 'wrong-secret' })).status, 401);
  assert.equal(jobs.length, 0);
  assert.equal(http.requests.length, 0);
});
