# Changelog

All notable changes to forge-core are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/) (before 1.0, minor versions may break the API).

## [Unreleased]

### Added

- `llm`: `createOpenAiCompatibleProvider({ http, apiKey, model, baseUrl, pricing?, maxTokensField?, clock? })` is an `LlmProvider` for OpenAI-style chat completions (`POST {baseUrl}/chat/completions`) over any `HttpClient`, for OpenAI and compatible servers such as vLLM, Ollama or a gateway. It sends a bearer token, the system prompt as the first message and, when `json` is set, `response_format: { type: 'json_object' }` plus a JSON-only system line. The output limit goes in `max_completion_tokens` on `api.openai.com` and in `max_tokens` elsewhere, unless `maxTokensField` says otherwise. A refusal or an empty `choices` array returns empty `text` with usage and cost still counted (`stopReason` is `refusal` or the `finish_reason`). Cost comes from `pricing` or the `openai` price rows, and an unpriced model is refused before anything is sent. `content` may be a string or an array of content parts, whose `text` parts are joined. Errors map as in the Anthropic adapter, except that a 429 with `insufficient_quota` (out of credit) is `UNAUTHORIZED` rather than a retryable `RATE_LIMITED`, with the error type and code, the `x-request-id` and a clipped, cleaned API message in `details` and the `retry-after-ms` (fractions rounded up) or `retry-after` hint on 429 and 5xx. The API key never appears in an error. `baseUrl` is required and must be https (http only on loopback).

## [0.2.0] - 2026-12-13

The M2 GitHub App kit (FC-014 to FC-020): everything a product needs to run as a GitHub App. It also ships the first two M3 model-layer pieces, the price table (FC-021) and the Anthropic adapter (FC-022), merged before the tag.

### Added

- `github`: `createAppJwt` signs RS256 GitHub App JWTs with `node:crypto` (`iat` 60 s back, `exp` 9 minutes ahead, `iss` the App ID or Client ID), and `loadAppPrivateKey` parses a PKCS#1 or PKCS#8 PEM once and rejects encrypted, non-RSA and sub-2048-bit keys.
- `github`: `createInstallationTokenCache` exchanges App JWTs for installation tokens, reuses each token until 5 minutes before it expires, shares one request between concurrent callers, and plugs into `createGitHubRest` through `tokenSource(installationId)`. A refresh that keeps failing with a 5xx, timeout or rate limit falls back to the cached token while it has not expired.
- `github`: `createCheckRun` and `updateCheckRun` on the REST client set a check run's status, conclusion and output (title, summary, text, annotations). Inputs are checked against GitHub's rules and limits first (text limits counted in UTF-8 bytes), and annotations go 50 per request: the first batch with the run, the rest as follow-up updates that are not retried after a 5xx or timeout, since GitHub appends annotations.
- `github`: `createApp({ secret, handlers })` returns a `node:http` request handler for App webhooks. It serves only `POST` on one path, caps the body (25 MB by default, 413 above), verifies the signature over the raw bytes (401), parses the delivery (400, or 415 for a form-encoded body), drops repeated delivery IDs (200, through a pluggable store that may answer asynchronously) and answers events without a handler and `ping` with 200. Handlers are keyed by `event` or `event.action` and get the parsed event, a bound logger and, with `github` options, a REST client authenticated as the payload's installation. The 202 goes out before any handler runs; jobs go to a pluggable `schedule` hook (by default `setImmediate`), and a handler that throws or returns a failed `Result` is logged and its delivery ID forgotten so a redelivery runs every matching handler again.
- `queue`: new `forge-core/queue` entry point with `createMemoryQueue`, an in-process job queue. Jobs run first in, first out, at most `concurrency` at a time; a failed job (a throw, a rejection or a failed `Result`) is retried with exponential backoff and full jitter, waiting at least its `retryAfterMs` hint and without holding a slot, then goes to a bounded dead-letter list (with an `onDeadLetter` hook) when attempts run out, `shouldRetry` says no or the hint is longer than `maxRetryAfterMs`. Idempotency keys drop a job whose key is queued, running, waiting to retry or completed within `keyTtlMs`; a dead-lettered key may be enqueued again. `maxPending` caps waiting jobs (`RATE_LIMITED`), and `close()` refuses new jobs and waits for accepted ones. It plugs into `createApp` as the `schedule` hook (see `examples/queue.ts`).
- `config`: new `forge-core/config` entry point. `parseYaml` turns the YAML subset used by repo config files into JSON: block mappings and lists, single-line flow `[...]` and `{...}`, plain and quoted scalars resolved with the YAML 1.2 core schema (`yes` and `no` stay strings), `|` and `>` block scalars, comments and one optional `---`. Plain and quoted values must fit on one line (use a block scalar for long text). Anchors, aliases, tags, directives, merge keys, complex keys, multiple documents, duplicate keys, tab indentation and plain values starting with an indicator such as `]` are rejected with a code, line and column, and messages never quote the input. Depth (32), line length (16,384) and size (1 MiB) are capped, `__proto__` is an ordinary key, and parsing is linear in the input. `loadConfig(text, schema)` parses and then validates with a `forge-core/schema` schema.
- `llm`: `PRICE_TABLE` lists standard per-million-token prices for current Anthropic and some OpenAI models, each with the day it was read and the pricing page, and `priceFor(provider, model, overrides?)` returns a model's price: caller overrides first (so a stale or missing row never blocks a run, and 0 is allowed for a self-hosted model), then the table. Dated snapshot IDs the APIs report, such as `claude-haiku-4-5-20251001`, resolve to their model; models priced by prompt length are left out and need an override. Unknown models return `NOT_FOUND` and invalid overrides `INVALID_INPUT`.
- `llm`: `createAnthropicProvider({ http, apiKey, model, baseUrl?, pricing?, clock? })` is an `LlmProvider` for the Anthropic Messages API over any `HttpClient`. It sends `system`, `messages` and `max_tokens` with the `x-api-key` and `anthropic-version: 2023-06-01` headers, asks for JSON only through the system prompt when `json` is set, joins the answer's text blocks and fills usage (cache tokens count as input) and cost from `pricing` or `priceFor`; a model with no price is refused before anything is sent. Errors: 400 and other 4xx `INVALID_INPUT`, 404 `NOT_FOUND`, 401/403 `UNAUTHORIZED`, 429 `RATE_LIMITED` with the `retry-after` hint, 529 and 5xx `UPSTREAM`, with the status, request ID, error type and a clipped, cleaned API message in `details`. The API key never appears in an error. `baseUrl` must be https (http only on loopback).
- `llm`: `Completion` has an optional `stopReason`. An Anthropic answer with no text block returns empty `text` with its stop reason (for example `refusal`) rather than an error, so a budget still records what the call cost.
- `examples/hello-app/`: a complete GitHub App that comments hello on newly opened pull requests through `createApp`, an installation token cache and `upsertStickyComment`, with a test that sends signed deliveries to it; [docs/hello-app.md](docs/hello-app.md) explains creating the App and running it locally through a smee.io webhook proxy.

### Changed

- `github`: `createGitHubRest` no longer retries when the token source rejects with a `ForgeError`, since the source has its own retry policy; other exceptions from a token source are still retried.

## [0.1.0] - 2026-12-06

First release: the M1 foundations shared by proof, bumpfix, flakehound, tooltrust and harnessci. Tagged at the merge of #13.

### Added

- `util`: `Result` type and helpers, `ForgeError` with machine-readable codes, secret redaction, a structured JSON logger that redacts, a `Clock` abstraction with a fake, and `retry` with exponential backoff, jitter and `Retry-After` hints.
- `schema`: a minimal runtime validator (object, string, number, boolean, enum, literal, array, optional, nullable) with static type inference.
- `evidence`: the finding and report model, a Markdown renderer for PR comments and a SARIF 2.1.0 renderer.
- `github`: HMAC SHA-256 webhook signature verification in constant time, typed parsing of `pull_request`, `issue_comment`, `check_suite`, `push` and `installation` deliveries, delivery dedup, a minimal REST client with pagination and rate-limit handling, and sticky PR comment upserts.
- `http`: an `HttpClient` interface over `fetch` and an in-memory fake.
- `llm`: the `LlmProvider` interface, a budget ledger with token and dollar caps, a prompt-injection guard that fences untrusted text, and a fake provider.
- `sandbox`: the `Runner` interface and a local process runner with no shell, an empty environment by default, timeouts that kill the process group, and output caps.
- Package entry points `forge-core`, `forge-core/util`, `/schema`, `/evidence`, `/github`, `/http`, `/llm` and `/sandbox`, built to `dist/` with type declarations by `npm run build` (run on `prepare`).
- Runnable README examples in `examples/`, checked by a test.

[Unreleased]: https://github.com/GaganBhayana/forge-core/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/GaganBhayana/forge-core/releases/tag/v0.2.0
[0.1.0]: https://github.com/GaganBhayana/forge-core/releases/tag/v0.1.0
