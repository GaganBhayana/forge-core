import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';

/** HTTP methods the clients in forge-core use. */
export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** One outgoing request. The body is already serialised. */
export interface HttpRequest {
  readonly method: HttpMethod;
  /** Absolute URL. */
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** A response with its body read as text. Header names are lower case. */
export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/**
 * Sends HTTP requests. Any status code is a successful `Result`; only transport
 * failures (network error, timeout, oversized body) are errors, so callers decide
 * what a 404 means.
 */
export interface HttpClient {
  request(request: HttpRequest): Promise<Result<HttpResponse, ForgeError>>;
}

/** Options for {@link createFetchClient}. */
export interface FetchClientOptions {
  /** The `fetch` to use. Defaults to the global one. */
  readonly fetch?: typeof fetch;
  /** Abort a request, including reading its body, after this many milliseconds. Defaults to 30 000. */
  readonly timeoutMs?: number;
  /** Fail when a response body is larger than this many bytes. Defaults to 10 MB. */
  readonly maxResponseBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
}

/**
 * An {@link HttpClient} over `fetch`. Redirects are not followed, so a redirect
 * can never carry the `authorization` header to another host. Timeouts become
 * `TIMEOUT` errors; network failures and oversized bodies become `UPSTREAM` errors.
 * The error message never includes the URL's query or headers.
 */
export function createFetchClient(options: FetchClientOptions = {}): HttpClient {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  assertPositiveInteger('timeoutMs', timeoutMs);
  assertPositiveInteger('maxResponseBytes', maxResponseBytes);

  return {
    async request(request) {
      const where = describeTarget(request);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = controller.signal;
      try {
        const response = await fetchFn(request.url, {
          method: request.method,
          headers: request.headers ?? {},
          redirect: 'manual',
          signal,
          ...(request.body === undefined ? {} : { body: request.body }),
        });
        const body = await readCapped(response, maxResponseBytes);
        if (body === undefined) {
          return err(new ForgeError('UPSTREAM', `${where}: response body over ${maxResponseBytes} bytes`));
        }
        return ok({ status: response.status, headers: Object.fromEntries(response.headers), body });
      } catch (error) {
        if (signal.aborted) {
          return err(new ForgeError('TIMEOUT', `${where}: no response within ${timeoutMs} ms`, { cause: error }));
        }
        return err(new ForgeError('UPSTREAM', `${where}: request failed`, { cause: error }));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** `METHOD origin/path` without the query string, for error messages. */
export function describeTarget(request: Pick<HttpRequest, 'method' | 'url'>): string {
  try {
    const url = new URL(request.url);
    return `${request.method} ${url.origin}${url.pathname}`;
  } catch {
    return `${request.method} <invalid url>`;
  }
}

async function readCapped(response: Response, maxBytes: number): Promise<string | undefined> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    return undefined;
  }
  if (response.body === null) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    // Leaving the loop early cancels the stream.
    if (total > maxBytes) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
