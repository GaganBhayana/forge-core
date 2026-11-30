import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import type { HttpClient, HttpRequest, HttpResponse } from './client.ts';

/** What a fake returns for one request: a response, or a transport error. */
export type FakeReply = HttpResponse | ForgeError;

/** Decides the reply for a request. */
export type FakeHandler = (request: HttpRequest, index: number) => FakeReply | Promise<FakeReply>;

/** Builds a JSON response for tests. Header names are lower-cased. */
export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...lower },
    body: body === undefined ? '' : JSON.stringify(body),
  };
}

/**
 * An in-memory {@link HttpClient} for tests. Give it a list of replies, used in
 * order, or a handler function. Every request is recorded in `requests`.
 * Running out of queued replies throws, because the test expected fewer calls.
 */
export class FakeHttpClient implements HttpClient {
  readonly requests: HttpRequest[] = [];
  readonly #handler: FakeHandler;

  constructor(replies: readonly FakeReply[] | FakeHandler) {
    if (typeof replies === 'function') {
      this.#handler = replies;
    } else {
      const queue = [...replies];
      this.#handler = (request) => {
        const next = queue.shift();
        if (next === undefined) throw new Error(`FakeHttpClient: no reply queued for ${request.method} ${request.url}`);
        return next;
      };
    }
  }

  async request(request: HttpRequest): Promise<Result<HttpResponse, ForgeError>> {
    const index = this.requests.length;
    this.requests.push(request);
    const reply = await this.#handler(request, index);
    return reply instanceof ForgeError ? err(reply) : ok(reply);
  }
}
