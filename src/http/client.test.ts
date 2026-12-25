import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFetchClient, describeTarget } from './client.ts';
import { FakeHttpClient, jsonResponse } from './fake.ts';
import { ForgeError } from '../util/errors.ts';

type FetchArgs = { url: string; init: RequestInit };

function fakeFetch(respond: (args: FetchArgs) => Response | Promise<Response>): { fetch: typeof fetch; calls: FetchArgs[] } {
  const calls: FetchArgs[] = [];
  const fn = async (input: string | URL | Request, init: RequestInit = {}) => {
    const args = { url: String(input), init };
    calls.push(args);
    return respond(args);
  };
  return { fetch: fn as typeof fetch, calls };
}

describe('createFetchClient', () => {
  it('returns any status as a response with lower-case headers', async () => {
    const { fetch, calls } = fakeFetch(() => new Response('{"message":"Not Found"}', { status: 404, headers: { 'X-GitHub-Request-Id': 'abc' } }));
    const client = createFetchClient({ fetch });
    const result = await client.request({ method: 'POST', url: 'https://api.example/x', headers: { a: '1' }, body: '{}' });
    assert.ok(result.ok);
    assert.equal(result.value.status, 404);
    assert.equal(result.value.headers['x-github-request-id'], 'abc');
    assert.equal(result.value.body, '{"message":"Not Found"}');
    assert.equal(calls[0]?.init.method, 'POST');
    assert.equal(calls[0]?.init.body, '{}');
    assert.equal(calls[0]?.init.redirect, 'manual');
  });

  it('maps a network failure to UPSTREAM without the query string', async () => {
    const { fetch } = fakeFetch(() => {
      throw new TypeError('fetch failed');
    });
    const result = await createFetchClient({ fetch }).request({ method: 'GET', url: 'https://api.example/x?token=secret' });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(result.error.message, 'GET https://api.example/x: request failed');
  });

  it('maps a timeout to TIMEOUT', async () => {
    const { fetch } = fakeFetch(
      ({ init }) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const result = await createFetchClient({ fetch, timeoutMs: 10 }).request({ method: 'GET', url: 'https://api.example/slow' });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'TIMEOUT');
  });

  it('rejects a body over maxResponseBytes, declared or streamed', async () => {
    const declared = fakeFetch(() => new Response('x'.repeat(20), { headers: { 'content-length': '20' } }));
    const streamed = fakeFetch(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 5; i++) controller.enqueue(new Uint8Array(8));
          controller.close();
        },
      });
      return new Response(body);
    });
    for (const { fetch } of [declared, streamed]) {
      const result = await createFetchClient({ fetch, maxResponseBytes: 16 }).request({ method: 'GET', url: 'https://api.example/big' });
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'UPSTREAM');
      assert.match(result.error.message, /over 16 bytes/);
    }
  });

  it('reads a body exactly at the cap and decodes UTF-8 split across chunks', async () => {
    const bytes = new TextEncoder().encode('héllo');
    const { fetch } = fakeFetch(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 2));
          controller.enqueue(bytes.slice(2));
          controller.close();
        },
      });
      return new Response(body);
    });
    const result = await createFetchClient({ fetch, maxResponseBytes: bytes.byteLength }).request({ method: 'GET', url: 'https://api.example/' });
    assert.ok(result.ok);
    assert.equal(result.value.body, 'héllo');
  });

  it('throws for invalid options', () => {
    assert.throws(() => createFetchClient({ timeoutMs: 0 }), RangeError);
    assert.throws(() => createFetchClient({ maxResponseBytes: 1.5 }), RangeError);
  });

  it('returns the raw body as bytes when asked, under a per-request cap', async () => {
    const raw = new Uint8Array([0x50, 0x4b, 0xff, 0x00, 0xc3]);
    const { fetch } = fakeFetch(() => new Response(raw, { status: 200 }));
    const client = createFetchClient({ fetch, maxResponseBytes: 1 });
    const result = await client.request({ method: 'GET', url: 'https://blob.example/a.zip', responseType: 'bytes', maxResponseBytes: 5 });
    assert.ok(result.ok);
    assert.equal(result.value.body, '');
    assert.deepEqual(result.value.bytes, raw);
    assert.equal(result.value.bytes?.buffer.byteLength, 5);
  });

  it('refuses a bytes body over the per-request cap', async () => {
    const { fetch } = fakeFetch(() => new Response(new Uint8Array(10), { status: 200 }));
    const result = await createFetchClient({ fetch }).request({ method: 'GET', url: 'https://blob.example/a.zip?sig=secret', responseType: 'bytes', maxResponseBytes: 4 });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(result.error.message, 'GET https://blob.example/a.zip: response body over 4 bytes');
    assert.equal(result.error.details['limit'], 'maxResponseBytes');
  });

  it('refuses an invalid per-request cap before sending', async () => {
    const { fetch, calls } = fakeFetch(() => new Response(''));
    const result = await createFetchClient({ fetch }).request({ method: 'GET', url: 'https://blob.example/a', maxResponseBytes: 0 });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_INPUT');
    assert.equal(calls.length, 0);
  });
});

describe('describeTarget', () => {
  it('drops the query and copes with a bad URL', () => {
    assert.equal(describeTarget({ method: 'GET', url: 'https://h.example/a/b?x=1#f' }), 'GET https://h.example/a/b');
    assert.equal(describeTarget({ method: 'GET', url: 'not a url' }), 'GET <invalid url>');
  });
});

describe('FakeHttpClient', () => {
  it('replays queued replies in order and records requests', async () => {
    const fake = new FakeHttpClient([jsonResponse(200, { a: 1 }, { 'X-Test': 'y' }), new ForgeError('TIMEOUT', 'slow')]);
    const first = await fake.request({ method: 'GET', url: 'https://h.example/1' });
    const second = await fake.request({ method: 'GET', url: 'https://h.example/2' });
    assert.ok(first.ok);
    assert.equal(first.value.body, '{"a":1}');
    assert.equal(first.value.headers['x-test'], 'y');
    assert.ok(!second.ok);
    assert.equal(second.error.code, 'TIMEOUT');
    assert.deepEqual(fake.requests.map((r) => r.url), ['https://h.example/1', 'https://h.example/2']);
    await assert.rejects(fake.request({ method: 'GET', url: 'https://h.example/3' }), /no reply queued/);
  });

  it('accepts a handler', async () => {
    const fake = new FakeHttpClient((request, index) => jsonResponse(200, { url: request.url, index }));
    const result = await fake.request({ method: 'GET', url: 'https://h.example/' });
    assert.ok(result.ok);
    assert.deepEqual(JSON.parse(result.value.body), { url: 'https://h.example/', index: 0 });
  });
});
