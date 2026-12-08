import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { FakeHttpClient, jsonResponse } from '../http/fake.ts';
import { ForgeError } from '../util/errors.ts';
import { createLogger } from '../util/log.ts';
import { err, type Result } from '../util/result.ts';
import { createApp, type AppOptions, type WebhookContext, type WebhookJob } from './app.ts';
import { signBody } from './webhook.ts';

const SECRET = 'app-test-secret-value';
const fixture = (name: string): string => readFileSync(new URL(`../../test/fixtures/webhooks/${name}.json`, import.meta.url), 'utf8');
const PR_OPENED = fixture('pull_request.opened');
const PING = fixture('ping');
const PUSH = fixture('push');

interface Sent {
  readonly status: number;
  readonly headers: Headers;
  readonly json: Record<string, unknown>;
}

/** Starts a real server on a free port; `post` signs the body unless told otherwise. */
async function serve(options: Partial<AppOptions> & Pick<AppOptions, 'handlers'>) {
  const lines: string[] = [];
  const log = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
  const server = createServer(createApp({ secret: SECRET, log, ...options }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  let delivery = 0;

  async function send(init: { path?: string; method?: string; headers?: Record<string, string>; body?: string }): Promise<Sent> {
    const response = await fetch(base + (init.path ?? '/'), {
      method: init.method ?? 'POST',
      headers: init.headers ?? {},
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, json: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
  }

  function post(event: string, body: string, extra: { id?: string; headers?: Record<string, string> } = {}): Promise<Sent> {
    delivery += 1;
    return send({
      body,
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': extra.id ?? `delivery-${delivery}`,
        'x-hub-signature-256': signBody(SECRET, body),
        ...extra.headers,
      },
    });
  }

  async function close(): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  return { port, lines, send, post, close };
}

/** A scheduler that runs jobs on the next turn and keeps their results. */
function tracked() {
  const jobs: WebhookJob[] = [];
  const results: Promise<Result<void, ForgeError>>[] = [];
  return {
    jobs,
    schedule: (job: WebhookJob) => {
      jobs.push(job);
      setImmediate(() => results.push(job.run()));
    },
    /** Waits for every job scheduled so far to finish. */
    settled: async () => {
      await nextTurn();
      return Promise.all(results);
    },
  };
}

describe('createApp delivery handling', () => {
  it('runs the handler once for a signed delivery and not again for a redelivery', async (t) => {
    const calls: WebhookContext[] = [];
    let ran: () => void = () => {};
    const handled = new Promise<void>((resolve) => (ran = resolve));
    const app = await serve({
      handlers: {
        'pull_request.opened': (context) => {
          calls.push(context);
          ran();
        },
      },
    });
    t.after(app.close);

    const first = await app.post('pull_request', PR_OPENED, { id: 'abc-123' });
    assert.equal(first.status, 202);
    assert.deepEqual(first.json, { status: 'accepted' });
    await handled;

    const again = await app.post('pull_request', PR_OPENED, { id: 'abc-123' });
    assert.equal(again.status, 200);
    assert.deepEqual(again.json, { status: 'duplicate' });
    await nextTurn();
    await nextTurn();

    assert.equal(calls.length, 1);
    const event = calls[0]?.event;
    assert.equal(event?.type, 'pull_request');
    assert.equal(event?.deliveryId, 'abc-123');
    assert.equal(event?.type === 'pull_request' && event.payload.number, 42);
    assert.equal(calls[0]?.installationId, 12345678);
  });

  it('responds 202 before the handler finishes', async (t) => {
    let release: () => void = () => {};
    let finished = false;
    const app = await serve({
      handlers: {
        pull_request: async () => {
          await new Promise<void>((resolve) => (release = resolve));
          finished = true;
        },
      },
    });
    t.after(app.close);

    const sent = await app.post('pull_request', PR_OPENED);
    assert.equal(sent.status, 202);
    assert.equal(finished, false);
    release();
    await nextTurn();
    assert.equal(finished, true);
  });

  it('runs the name.action handler, then the name handler, and skips other actions', async (t) => {
    const order: string[] = [];
    const scheduler = tracked();
    const app = await serve({
      schedule: scheduler.schedule,
      handlers: {
        pull_request: () => void order.push('pull_request'),
        'pull_request.opened': () => void order.push('pull_request.opened'),
        'pull_request.closed': () => void order.push('pull_request.closed'),
      },
    });
    t.after(app.close);

    assert.equal((await app.post('pull_request', PR_OPENED)).status, 202);
    await scheduler.settled();
    assert.deepEqual(order, ['pull_request.opened', 'pull_request']);
    assert.deepEqual(scheduler.jobs[0]?.keys, ['pull_request.opened', 'pull_request']);
    assert.equal(scheduler.jobs[0]?.eventName, 'pull_request');
  });

  it('acknowledges events without a handler with 200 and runs nothing', async (t) => {
    const scheduler = tracked();
    const app = await serve({ schedule: scheduler.schedule, handlers: { 'pull_request.closed': () => assert.fail('not routed') } });
    t.after(app.close);

    assert.deepEqual((await app.post('push', PUSH)).json, { status: 'ignored' });
    const sent = await app.post('pull_request', PR_OPENED);
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.json, { status: 'ignored' });
    assert.equal(scheduler.jobs.length, 0);
  });

  it('answers ping with pong, or routes it to a ping handler without a client', async (t) => {
    const plain = await serve({ handlers: {} });
    t.after(plain.close);
    const pong = await plain.post('ping', PING);
    assert.equal(pong.status, 200);
    assert.deepEqual(pong.json, { status: 'pong' });

    const contexts: WebhookContext[] = [];
    const scheduler = tracked();
    const tokens = { tokenSource: () => () => Promise.resolve('ghs_unused') };
    const routed = await serve({
      schedule: scheduler.schedule,
      github: { http: new FakeHttpClient([]), tokens },
      handlers: { ping: (context) => void contexts.push(context) },
    });
    t.after(routed.close);
    assert.equal((await routed.post('ping', PING)).status, 202);
    await scheduler.settled();
    assert.equal(contexts[0]?.event.type, 'unknown');
    assert.equal(contexts[0]?.installationId, undefined);
    assert.equal(contexts[0]?.github, undefined);
  });
});

describe('createApp request checks', () => {
  it('rejects a missing or wrong signature with 401 and never logs or echoes it', async (t) => {
    const scheduler = tracked();
    const app = await serve({ schedule: scheduler.schedule, handlers: { pull_request: () => {} } });
    t.after(app.close);

    const forged = signBody('another-secret', PR_OPENED);
    const wrong = await app.post('pull_request', PR_OPENED, { id: 'same-id', headers: { 'x-hub-signature-256': forged } });
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.json, { error: 'invalid signature' });
    const missing = await app.send({
      body: PR_OPENED,
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'other-id' },
    });
    assert.equal(missing.status, 401);
    const tampered = await app.post('pull_request', PR_OPENED.replace('Fix the greeting', 'Fix the greetinG'), {
      headers: { 'x-hub-signature-256': signBody(SECRET, PR_OPENED) },
    });
    assert.equal(tampered.status, 401);
    assert.equal(scheduler.jobs.length, 0);

    // A forged delivery does not mark its ID as seen.
    assert.equal((await app.post('pull_request', PR_OPENED, { id: 'same-id' })).status, 202);
    const logged = app.lines.join('\n');
    assert.doesNotMatch(logged, new RegExp(SECRET));
    assert.doesNotMatch(logged, /sha256=/);
    assert.match(logged, /"reason":"mismatch"/);
    assert.match(logged, /"reason":"missing"/);
  });

  it('serves only POST on the configured path', async (t) => {
    const scheduler = tracked();
    const app = await serve({ path: '/api/github/webhooks', schedule: scheduler.schedule, handlers: { pull_request: () => {} } });
    t.after(app.close);

    const get = await app.send({ path: '/api/github/webhooks', method: 'GET' });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');
    assert.equal((await app.send({ path: '/', body: PR_OPENED })).status, 404);
    assert.equal((await app.send({ path: '/api/github/webhooks/', body: PR_OPENED })).status, 404);
    assert.equal((await app.send({ path: '//api/github/webhooks', body: PR_OPENED })).status, 404);

    const body = PR_OPENED;
    const sent = await app.send({
      path: '/api/github/webhooks?source=smee',
      body,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'query-ok',
        'x-hub-signature-256': signBody(SECRET, body),
      },
    });
    assert.equal(sent.status, 202);
  });

  it('answers 413 for a body over the limit, by declared length or while streaming', async (t) => {
    const scheduler = tracked();
    const app = await serve({ maxBodyBytes: 1024, schedule: scheduler.schedule, handlers: { push: () => {} } });
    t.after(app.close);

    const big = JSON.stringify({ filler: 'x'.repeat(4096) });
    const declared = await app.post('push', big);
    assert.equal(declared.status, 413);
    assert.deepEqual(declared.json, { error: 'payload too large' });

    const streamed = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ port: app.port, host: '127.0.0.1', method: 'POST', path: '/', headers: { 'content-type': 'application/json' } });
      req.on('response', (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      req.on('error', reject);
      req.write('x'.repeat(800));
      req.write('x'.repeat(800));
      req.end();
    });
    assert.equal(streamed, 413);
    assert.equal(scheduler.jobs.length, 0);
  });

  it('drops a request whose client disconnects mid-body and keeps serving', async (t) => {
    const scheduler = tracked();
    const app = await serve({ schedule: scheduler.schedule, handlers: { pull_request: () => {} } });
    t.after(app.close);

    const outcome = await new Promise<string>((resolve) => {
      const req = httpRequest({
        port: app.port,
        host: '127.0.0.1',
        method: 'POST',
        path: '/',
        headers: { 'content-type': 'application/json', 'content-length': String(PR_OPENED.length) },
      });
      req.on('response', (response) => resolve(`response ${response.statusCode}`));
      req.on('error', () => resolve('no response'));
      req.write(PR_OPENED.slice(0, 100), () => setTimeout(() => req.destroy(), 20));
    });
    assert.equal(outcome, 'no response');
    await nextTurn();

    assert.equal(scheduler.jobs.length, 0);
    const levels = app.lines.map((line) => (JSON.parse(line) as Record<string, unknown>)['level']);
    assert.ok(!levels.includes('warn') && !levels.includes('error'), 'an aborted request is not logged as a problem');
    assert.equal((await app.post('pull_request', PR_OPENED)).status, 202);
  });

  it('answers 400 for malformed JSON or missing headers, and 415 for form-encoded bodies', async (t) => {
    const scheduler = tracked();
    const app = await serve({ schedule: scheduler.schedule, handlers: { pull_request: () => {} } });
    t.after(app.close);

    const malformed = await app.post('pull_request', '{"action": "opened",');
    assert.equal(malformed.status, 400);
    assert.deepEqual(malformed.json, { error: 'invalid delivery' });

    const noDelivery = await app.send({
      body: PR_OPENED,
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': signBody(SECRET, PR_OPENED) },
    });
    assert.equal(noDelivery.status, 400);

    const form = `payload=${encodeURIComponent(PR_OPENED)}`;
    const formSent = await app.post('pull_request', form, { headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(formSent.status, 415);
    assert.equal(scheduler.jobs.length, 0);
    assert.doesNotMatch(app.lines.join('\n'), /Fix the greeting/);
  });

  it('rejects a payload of the wrong shape only when a handler wants the event', async (t) => {
    const app = await serve({ handlers: { pull_request: () => {} } });
    t.after(app.close);

    const odd = JSON.stringify({ action: 'opened', number: 'not a number' });
    assert.equal((await app.post('pull_request', odd)).status, 400);
    const unrouted = await app.post('push', JSON.stringify({ ref: 7 }));
    assert.equal(unrouted.status, 200);
    assert.deepEqual(unrouted.json, { status: 'ignored' });
  });
});

describe('createApp handler failures and scheduling', () => {
  it('logs a throwing handler with secrets redacted, keeps serving and lets a redelivery run again', async (t) => {
    const scheduler = tracked();
    let second = 0;
    const app = await serve({
      schedule: scheduler.schedule,
      handlers: {
        'pull_request.opened': () => {
          throw new Error('boom with ghs_abcdefghijklmnopqrstuvwxyz0123');
        },
        pull_request: () => {
          second += 1;
        },
      },
    });
    t.after(app.close);

    assert.equal((await app.post('pull_request', PR_OPENED, { id: 'fails' })).status, 202);
    const [result] = await scheduler.settled();
    assert.equal(result?.ok, false);
    assert.equal(!result?.ok && result?.error.code, 'UPSTREAM');
    assert.deepEqual(!result?.ok && result?.error.details, { deliveryId: 'fails', handlers: ['pull_request.opened'] });
    assert.equal(second, 1, 'a failing handler does not stop the next one');

    const failure = app.lines.map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => line['msg'] === 'webhook handler failed');
    assert.equal(failure?.['level'], 'error');
    assert.equal(failure?.['handler'], 'pull_request.opened');
    assert.equal(failure?.['deliveryId'], 'fails');
    assert.doesNotMatch(JSON.stringify(failure), /ghs_/);

    assert.equal((await app.post('pull_request', PR_OPENED, { id: 'fails' })).status, 202);
    await scheduler.settled();
    assert.equal(second, 2);
  });

  it('treats a rejected promise or a failed Result as a failure', async (t) => {
    const scheduler = tracked();
    const app = await serve({
      schedule: scheduler.schedule,
      handlers: {
        'pull_request.opened': () => Promise.resolve(err(new ForgeError('NOT_FOUND', 'no such PR'))),
        pull_request: () => Promise.reject(new Error('later')),
      },
    });
    t.after(app.close);

    await app.post('pull_request', PR_OPENED, { id: 'both-fail' });
    const [result] = await scheduler.settled();
    assert.equal(!result?.ok && result?.error.message, 'webhook handler failed: pull_request.opened, pull_request');
    assert.equal(!result?.ok && (result?.error.cause as ForgeError).code, 'NOT_FOUND');
  });

  it('hands jobs to a custom scheduler without running them', async (t) => {
    const jobs: WebhookJob[] = [];
    let runs = 0;
    const app = await serve({ schedule: (job) => void jobs.push(job), handlers: { pull_request: () => void (runs += 1) } });
    t.after(app.close);

    assert.equal((await app.post('pull_request', PR_OPENED, { id: 'queued' })).status, 202);
    await nextTurn();
    assert.equal(runs, 0);
    assert.equal(jobs[0]?.deliveryId, 'queued');
    assert.deepEqual(await jobs[0]?.run(), { ok: true, value: undefined });
    assert.equal(runs, 1);
  });

  it('answers 503 when the scheduler throws and accepts the redelivery', async (t) => {
    let full = true;
    const jobs: WebhookJob[] = [];
    const app = await serve({
      schedule: (job) => {
        if (full) throw new Error('queue full');
        jobs.push(job);
      },
      handlers: { pull_request: () => {} },
    });
    t.after(app.close);

    const refused = await app.post('pull_request', PR_OPENED, { id: 'retry-me' });
    assert.equal(refused.status, 503);
    full = false;
    assert.equal((await app.post('pull_request', PR_OPENED, { id: 'retry-me' })).status, 202);
    assert.equal(jobs.length, 1);
  });
});

describe('createApp dedup stores', () => {
  it('awaits an asynchronous shared store', async (t) => {
    const seen = new Set<string>();
    const store = {
      add: (id: string) => nextTurn().then(() => (seen.has(id) ? false : (seen.add(id), true))),
      delete: (id: string) => nextTurn().then(() => seen.delete(id)),
    };
    const jobs: WebhookJob[] = [];
    const app = await serve({
      schedule: (job) => void jobs.push(job),
      dedup: store,
      handlers: {
        pull_request: () => {
          throw new Error('first try fails');
        },
      },
    });
    t.after(app.close);

    assert.equal((await app.post('pull_request', PR_OPENED, { id: 'shared' })).status, 202);
    assert.deepEqual((await app.post('pull_request', PR_OPENED, { id: 'shared' })).json, { status: 'duplicate' });
    assert.equal(jobs.length, 1);
    assert.equal((await jobs[0]?.run())?.ok, false);
    assert.equal(seen.has('shared'), false, 'the failed delivery is forgotten');
    assert.equal((await app.post('pull_request', PR_OPENED, { id: 'shared' })).status, 202);
  });

  it('answers 500 when the store rejects on add, and logs a failed delete without changing the result', async (t) => {
    const scheduler = tracked();
    const broken = {
      add: (id: string) => (id === 'down' ? Promise.reject(new Error('store down')) : Promise.resolve(true)),
      delete: () => Promise.reject(new Error('store down')),
    };
    const app = await serve({
      schedule: scheduler.schedule,
      dedup: broken,
      handlers: { pull_request: () => Promise.reject(new Error('handler failed')) },
    });
    t.after(app.close);

    const down = await app.post('pull_request', PR_OPENED, { id: 'down' });
    assert.equal(down.status, 500);
    assert.deepEqual(down.json, { error: 'internal error' });
    assert.equal(scheduler.jobs.length, 0);

    assert.equal((await app.post('pull_request', PR_OPENED, { id: 'up' })).status, 202);
    const [result] = await scheduler.settled();
    assert.equal(!result?.ok && result?.error.message, 'webhook handler failed: pull_request');
    assert.match(app.lines.join('\n'), /"msg":"webhook delivery ID could not be forgotten"/);
  });
});

describe('createApp installation clients', () => {
  it('gives handlers a client authenticated as the payload installation', async (t) => {
    const http = new FakeHttpClient([
      jsonResponse(201, { id: 9, body: 'hello', html_url: 'https://github.com/c/9', user: { login: 'app[bot]', type: 'Bot' } }),
    ]);
    const asked: number[] = [];
    const tokens = {
      tokenSource: (installationId: number) => () => {
        asked.push(installationId);
        return Promise.resolve(`ghs_installation${installationId}token0000`);
      },
    };
    const scheduler = tracked();
    const app = await serve({
      schedule: scheduler.schedule,
      github: { http, tokens },
      handlers: {
        'pull_request.opened': async ({ event, github }) => {
          assert.ok(github, 'expected an installation client');
          if (event.type !== 'pull_request') return;
          const ref = { owner: event.payload.repository.owner.login, repo: event.payload.repository.name };
          return github.createIssueComment(ref, event.payload.number, 'hello');
        },
      },
    });
    t.after(app.close);

    assert.equal((await app.post('pull_request', PR_OPENED)).status, 202);
    const [result] = await scheduler.settled();
    assert.deepEqual(result, { ok: true, value: undefined });
    assert.deepEqual(asked, [12345678]);
    assert.equal(http.requests[0]?.url, 'https://api.github.com/repos/octo-org/hello-world/issues/42/comments');
    assert.equal(http.requests[0]?.headers?.['authorization'], 'Bearer ghs_installation12345678token0000');
  });

  it('fails the job, runs no handler and forgets the ID when the token source throws synchronously', async (t) => {
    const scheduler = tracked();
    let runs = 0;
    const app = await serve({
      schedule: scheduler.schedule,
      github: {
        http: new FakeHttpClient([]),
        tokens: {
          tokenSource: () => {
            throw new Error('no key for this installation');
          },
        },
      },
      handlers: { pull_request: () => void (runs += 1) },
    });
    t.after(app.close);

    assert.equal((await app.post('pull_request', PR_OPENED, { id: 'no-client' })).status, 202);
    const [result] = await scheduler.settled();
    assert.equal(result?.ok, false);
    assert.equal(!result?.ok && result?.error.code, 'UPSTREAM');
    assert.equal(!result?.ok && (result?.error.cause as Error).message, 'no key for this installation');
    assert.deepEqual(!result?.ok && result?.error.details, { deliveryId: 'no-client', handlers: [] });
    assert.equal(runs, 0);
    assert.match(app.lines.join('\n'), /"msg":"webhook installation client failed"/);

    assert.equal((await app.post('pull_request', PR_OPENED, { id: 'no-client' })).status, 202, 'the redelivery is accepted');
  });

  it('gives no client without github options or without an installation', async (t) => {
    const contexts: WebhookContext[] = [];
    const scheduler = tracked();
    const app = await serve({ schedule: scheduler.schedule, handlers: { pull_request: (context) => void contexts.push(context) } });
    t.after(app.close);
    await app.post('pull_request', PR_OPENED);

    const withClients = await serve({
      schedule: scheduler.schedule,
      github: { http: new FakeHttpClient([]), tokens: { tokenSource: () => () => Promise.resolve('ghs_unused') } },
      handlers: { push: (context) => void contexts.push(context) },
    });
    t.after(withClients.close);
    const noInstallation = JSON.parse(PUSH) as Record<string, unknown>;
    delete noInstallation['installation'];
    await withClients.post('push', JSON.stringify(noInstallation));
    await scheduler.settled();

    assert.equal(contexts[0]?.installationId, 12345678);
    assert.equal(contexts[0]?.github, undefined);
    assert.equal(contexts[1]?.installationId, undefined);
    assert.equal(contexts[1]?.github, undefined);
  });
});

describe('createApp options', () => {
  it('throws for setup mistakes', () => {
    const handlers = { push: () => {} };
    assert.throws(() => createApp({ secret: '', handlers }), TypeError);
    assert.throws(() => createApp({ secret: new Uint8Array(), handlers }), TypeError);
    assert.throws(() => createApp({ secret: SECRET, handlers: { 'Pull_Request': () => {} } }), TypeError);
    assert.throws(() => createApp({ secret: SECRET, handlers: { 'pull_request.opened.extra': () => {} } }), TypeError);
    assert.throws(() => createApp({ secret: SECRET, handlers: { push: 'nope' as never } }), TypeError);
    assert.throws(() => createApp({ secret: SECRET, handlers, path: 'hooks' }), TypeError);
    assert.throws(() => createApp({ secret: SECRET, handlers, path: '/hooks?x=1' }), TypeError);
    assert.throws(() => createApp({ secret: SECRET, handlers, maxBodyBytes: 0 }), RangeError);
    assert.throws(
      () => createApp({ secret: SECRET, handlers, github: { http: new FakeHttpClient([]), tokens: { tokenSource: () => () => Promise.resolve('') }, maxPages: 0 } }),
      RangeError,
    );
  });
});
