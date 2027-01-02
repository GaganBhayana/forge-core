# forge-core/http

The HTTP boundary: a one-method `HttpClient` interface, a client over `fetch` with safe defaults, and `FakeHttpClient` for tests. The GitHub REST client and the model adapters take an `HttpClient`, so tests can answer their calls without a network.

```ts
import { createFetchClient, FakeHttpClient, jsonResponse, type HttpClient } from 'forge-core/http';
```

## Main calls

| Call | What it does |
| --- | --- |
| `HttpClient.request({ method, url, headers?, body?, responseType?, maxResponseBytes? })` | Sends one request and returns `Result<HttpResponse, ForgeError>` |
| `createFetchClient({ fetch?, timeoutMs?, maxResponseBytes? })` | The real client, over the global `fetch` unless another is passed |
| `new FakeHttpClient(replies \| handler)` | A test client that answers from a list of replies, in order, or from a function; it records every request in `requests` |
| `jsonResponse(status, body, headers?)` | A JSON `HttpResponse` for tests |
| `bytesResponse(status, bytes, headers?)` | A binary `HttpResponse` for tests, as the client returns it for `responseType: 'bytes'` |
| `describeTarget({ method, url })` | `METHOD origin/path` without the query string, for error messages |

`HttpResponse` is `{ status, headers, body }` with header names in lower case. With `responseType: 'bytes'` the body comes back in `bytes` as a `Uint8Array` and `body` is empty.

## Errors

**Any HTTP status is a success.** A 404 or a 500 comes back as `{ ok: true, value: { status: 404, ... } }`, so each caller decides what a status means. Only transport problems are errors:

| Code | When |
| --- | --- |
| `TIMEOUT` | No complete response, body included, within `timeoutMs` (30 seconds by default) |
| `UPSTREAM` | The request failed (DNS, connection, TLS), or the body was larger than the cap (`details.limit: 'maxResponseBytes'`) |
| `INVALID_INPUT` | A request's own `maxResponseBytes` is not a positive integer |

Invalid client options (`timeoutMs` or `maxResponseBytes` that is not a positive integer) throw a `RangeError` when the client is created.

`FakeHttpClient` returns a queued `ForgeError` as a failed result, which is how a test simulates a timeout. Running out of queued replies throws, because the test made more calls than it expected.

## Security notes

- **Redirects are never followed** (`redirect: 'manual'`). A 3xx comes back as a response, so an `authorization` header can never be carried to another host.
- **Bodies are capped.** The default cap is 10 MiB (10,485,760 bytes); a request can set its own `maxResponseBytes`. A `content-length` over the cap is refused before the body is read, and a body that grows past it while streaming is cut off.
- **Error messages leave out the query string and headers**: they name only the method, origin and path, so tokens in a URL or header do not reach logs.
- Response bodies are untrusted text. Parse them defensively, for example with a [schema](schema.md).

## Example

This example reads the version the npm registry tags `latest` for a package. The test answers with `FakeHttpClient` and checks the status mapping, a transport error passing through and that a bad name sends nothing:

```ts
// examples/http.ts
import { ForgeError, err, ok, type Result } from 'forge-core';
import type { HttpClient } from 'forge-core/http';
import { object, parse, string } from 'forge-core/schema';

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** The part of the registry's answer this example reads; other keys are dropped. */
const latestManifest = object({
  version: string({ min: 5, max: 256, pattern: /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?/ }),
});

/**
 * Reads the version the npm registry tags `latest` for a package. The client returns any
 * HTTP status as a success, so this function decides what a 404 means; transport
 * failures (network, timeout, an oversized body) arrive as errors and pass through.
 * The body is untrusted, so its `version` is checked with a schema before it is returned.
 */
export async function latestVersion(http: HttpClient, name: string): Promise<Result<string, ForgeError>> {
  if (name.length > 214 || !PACKAGE_NAME.test(name)) return err(new ForgeError('INVALID_INPUT', 'not a valid npm package name'));
  const path = name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
  const response = await http.request({
    method: 'GET',
    url: `https://registry.npmjs.org/${path}/latest`,
    headers: { accept: 'application/json' },
    maxResponseBytes: 1_000_000,
  });
  if (!response.ok) return response;
  const { status, body } = response.value;
  if (status === 404) return err(new ForgeError('NOT_FOUND', `no package ${name} on npm`));
  if (status !== 200) return err(new ForgeError('UPSTREAM', `npm registry answered ${status}`));
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return err(new ForgeError('UPSTREAM', 'npm registry sent something other than JSON'));
  }
  const manifest = parse(latestManifest, json);
  return manifest.ok ? ok(manifest.value.version) : err(new ForgeError('UPSTREAM', 'npm registry sent an unexpected answer'));
}
```

For GitHub, use the REST client in `forge-core/github` (`createGitHubRest`) instead of raw requests: it maps statuses to error codes, reads rate-limit headers and paginates.
