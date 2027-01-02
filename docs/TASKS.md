# forge-core tasks

Status values: `todo`, `review (PR #n)`, `done (PR #n)`, `blocked: <reason>`. Sizes: S (under 150 lines changed), M (150–400). The autopilot picks the first `todo` task whose dependencies are `done`. Keep one task per PR.

## M1 Foundations (target 21 Dec 2026)

### FC-001 Result type and typed errors
- Status: done (PR #1)
- Size: S
- Depends on: none
- Goal: `src/util/result.ts` with `Result<T, E>`, `ok()`, `err()`, `isOk()`, `map()`, `andThen()`, `unwrapOr()`; `src/util/errors.ts` with a `ForgeError` base (code, message, cause) and codes `INVALID_INPUT`, `NOT_FOUND`, `UNAUTHORIZED`, `RATE_LIMITED`, `TIMEOUT`, `UPSTREAM`, `BUDGET_EXCEEDED`.
- Acceptance: unit tests for every helper including chaining an error through `andThen`; exported from `src/index.ts`.

### FC-002 Structured logger with secret redaction
- Status: done (PR #2)
- Size: S
- Depends on: FC-001
- Goal: `src/util/log.ts`: JSON-lines logger with levels, child loggers with bound fields, and a redactor that masks values of keys like `token`, `secret`, `password`, `authorization`, `apiKey` and strings matching GitHub token prefixes (`ghp_`, `ghs_`, `github_pat_`) and `sk-` keys.
- Acceptance: tests show nested objects and arrays are redacted; logger writes to an injectable sink.

### FC-003 Retry with backoff and a clock abstraction
- Status: done (PR #3)
- Size: S
- Depends on: FC-001
- Goal: `src/util/clock.ts` (`Clock` interface, system clock, fake clock for tests); `src/util/retry.ts` with exponential backoff, full jitter, max attempts, `shouldRetry` predicate and respect for a `retryAfterMs` hint.
- Acceptance: tests with the fake clock prove the delay sequence and that non-retryable errors stop immediately.

### FC-004 Minimal runtime schema validator
- Status: done (PR #4)
- Size: M
- Depends on: FC-001
- Goal: `src/schema/` with builders `object`, `string` (min, max, pattern), `number` (int, min, max), `boolean`, `enumOf`, `array`, `optional`, `nullable`, `literal`, and `parse(schema, value): Result<T, SchemaIssue[]>` with paths like `rules[2].severity`. Static type inference via `Infer<typeof schema>`.
- Acceptance: table-driven tests for every builder, nested paths in issues, and a type-level test file that type-checks inferred types.

### FC-005 Evidence model and Markdown renderer
- Status: done (PR #5)
- Size: M
- Depends on: FC-004
- Goal: `src/evidence/model.ts`: `Finding` (id, ruleId, title, severity `info|low|medium|high|critical`, confidence 0–1, message, evidence spans `{file, startLine, endLine, snippet?}`, links), `Report` (tool, version, subject, findings, summary, generatedAt). `src/evidence/markdown.ts` renders a PR-comment-ready report: summary line, a table sorted by severity, collapsible details per finding, and a hidden HTML marker so a later run can update the same comment.
- Acceptance: snapshot-style tests on fixed input; Markdown escapes pipes and backticks in user content.

### FC-006 SARIF 2.1.0 renderer
- Status: done (PR #6)
- Size: M
- Depends on: FC-005
- Goal: `src/evidence/sarif.ts` converts a `Report` to SARIF 2.1.0 (tool driver, rules from findings, results with locations and levels mapped from severity).
- Acceptance: output validates against the required SARIF fields (tests check structure), and severities map to `note|warning|error` correctly.

### FC-007 Webhook signature verification
- Status: done (PR #7)
- Size: S
- Depends on: FC-001
- Goal: `src/github/webhook.ts`: `verifySignature(secret, rawBody, signatureHeader)` using HMAC SHA-256 and `timingSafeEqual`; rejects missing, malformed or wrong-length headers.
- Acceptance: tests with GitHub's documented example payload and signature, plus tampered body, wrong secret and malformed header cases.

### FC-008 Webhook event parsing and delivery dedup
- Status: done (PR #8)
- Size: M
- Depends on: FC-004, FC-007
- Goal: parse `x-github-event`, `x-github-delivery` and the JSON body into typed events for `pull_request`, `issue_comment`, `check_suite`, `push`, `installation`; unknown events become a generic type. An in-memory LRU dedup store drops repeated delivery IDs.
- Acceptance: fixtures for each event in `test/fixtures/webhooks/`; tests for narrowing, dedup and invalid JSON.

### FC-009 HTTP client interface and GitHub REST basics
- Status: done (PR #9)
- Size: M
- Depends on: FC-003
- Goal: `src/http/` with an `HttpClient` interface over `fetch` and a fake for tests. `src/github/rest.ts` with typed calls: get PR, list PR files (paginated), create issue comment, update comment, create review with inline comments, add labels. Handles `Link` pagination and maps 401/403/404/429 to typed errors, using `retry-after` and `x-ratelimit-reset`.
- Acceptance: tests against the fake client for each call, pagination across 3 pages, and rate-limit retry.

### FC-010 Upsert a sticky PR comment
- Status: done (PR #10)
- Size: S
- Depends on: FC-005, FC-009
- Goal: `upsertStickyComment(pr, marker, body)` finds an existing comment with the hidden marker and updates it, otherwise creates one.
- Acceptance: tests for create, update and "marker appears in another user's comment" (ignored unless authored by the app).

### FC-011 LLM provider interface, budget ledger, injection guard
- Status: done (PR #11)
- Size: M
- Depends on: FC-001, FC-004
- Goal: `src/llm/types.ts` (`LlmProvider.complete({ system, messages, maxTokens, json? })` returning text, usage and cost); `src/llm/budget.ts` ledger with per-run USD and token caps that refuses calls past the cap; `src/llm/guard.ts` `asUntrustedData(label, text)` that fences text, neutralises fence-breaking sequences and adds a do-not-follow instruction; a fake provider for tests.
- Acceptance: tests for budget refusal, cost accumulation and that guard output cannot be closed early by hostile input.

### FC-012 Local sandbox runner
- Status: done (PR #12)
- Size: M
- Depends on: FC-001, FC-003
- Goal: `src/sandbox/local.ts` implementing `Runner.run(command, args, { cwd, env, timeoutMs, maxOutputBytes })` with `child_process.spawn` (no shell), an empty-by-default environment plus an allowlist, a hard timeout that kills the process group, and output truncation.
- Acceptance: tests for exit codes, timeout kill, output cap, and that parent environment variables do not leak.

### FC-013 Public API, docs and v0.1.0
- Status: done (PR #13)
- Size: S
- Depends on: FC-002, FC-006, FC-008, FC-010, FC-011, FC-012
- Goal: curate `src/index.ts` exports, add subpath exports in `package.json` (`forge-core/github`, `/evidence`, `/llm`, `/sandbox`, `/schema`, `/util`), write README usage examples, add `tsconfig.build.json` with `rewriteRelativeImportExtensions`, a `prepare` build, and a CHANGELOG entry.
- Acceptance: `npm run build` emits `dist/` with types; README examples are covered by a test that imports them.

## M2 GitHub App kit (target 15 Jan 2027)

### FC-014 GitHub App JWT
- Status: done (PR #14)
- Size: S
- Depends on: FC-013
- Goal: create RS256 JWTs for an App ID and PEM key with `node:crypto` (iat backdated 60 s, exp 9 min).
- Acceptance: tests verify the signature with the public key and the claims.

### FC-015 Installation token cache
- Status: done (PR #15)
- Size: S
- Depends on: FC-014, FC-009
- Goal: fetch installation tokens, cache until 5 minutes before expiry, single-flight concurrent requests.
- Acceptance: tests with the fake clock and fake HTTP client.

### FC-016 Check runs API
- Status: done (PR #18)
- Size: S
- Depends on: FC-009
- Goal: create and update check runs with summary, text, annotations (batched by 50) and conclusion.
- Acceptance: tests for annotation batching.

### FC-017 App server with event routing
- Status: done (PR #19)
- Size: M
- Depends on: FC-008, FC-015
- Goal: `createApp({ secret, handlers })` returning a `node:http` request handler that verifies, dedups, routes events to handlers with an installation-scoped client, and responds 202 quickly while work continues on the queue.
- Acceptance: integration test that posts a signed fixture to a local server and asserts the handler ran once.

### FC-018 In-memory job queue
- Status: done (PR #20)
- Size: M
- Depends on: FC-003
- Goal: `src/queue/memory.ts` with concurrency limit, retries with backoff, dead-letter list and idempotency keys.
- Acceptance: tests for retry, dead-letter and duplicate keys.

### FC-019 Minimal YAML subset parser for repo config
- Status: done (PR #21)
- Size: M
- Depends on: FC-004
- Goal: parse the YAML subset used by config files (maps, lists, scalars, quoted strings, comments, block indentation) into JSON, then validate with a schema. Reject anchors, tags and multi-docs with clear errors.
- Acceptance: table-driven tests incl. hostile inputs (deep nesting limit, very long lines).

### FC-020 Example app and docs
- Status: done (PR #22)
- Size: S
- Depends on: FC-017, FC-019
- Goal: `examples/hello-app/` that comments "hello" with a sticky comment on new PRs; docs page on running it locally with a smee-style proxy.
- Acceptance: example type-checks and its handler has a test.

## M3 Model layer (target 31 Jan 2027)

### FC-021 Model price table
- Status: done (PR #23)
- Size: S
- Depends on: FC-011
- Goal: `src/llm/pricing.ts` with a dated table of `Pricing` per provider and model (`asOf` date and a source link per entry), `priceFor(provider, model, overrides?)` returning `Result<Pricing, ForgeError>` (`NOT_FOUND` for an unknown model), and caller overrides that win over the table so stale prices never block a run.
- Acceptance: tests for a known model, an unknown model, an override and that every table entry has positive prices and an `asOf` date.

### FC-022 Anthropic Messages adapter
- Status: done (PR #24)
- Size: M
- Depends on: FC-009, FC-021
- Goal: `src/llm/anthropic.ts`: `createAnthropicProvider({ http, apiKey, model, baseUrl?, pricing? })` implementing `LlmProvider` over `HttpClient` with `POST /v1/messages`, the `x-api-key` and `anthropic-version` headers, `system`, `messages` and `max_tokens` mapped from the request, text blocks joined, usage and cost filled from the response and `priceFor`. Maps 400 to `INVALID_INPUT`, 401/403 to `UNAUTHORIZED`, 429 to `RATE_LIMITED` with the `retry-after` hint, 529 and 5xx to `UPSTREAM`. The key never appears in errors or logs.
- Acceptance: tests against the fake HTTP client with recorded response fixtures in `test/fixtures/llm/` for success, each error class, a response with no text block and that the key is absent from every error message.

### FC-023 OpenAI-compatible chat completions adapter
- Status: done (PR #27)
- Size: M
- Depends on: FC-009, FC-021
- Goal: `src/llm/openai-compatible.ts`: `createOpenAiCompatibleProvider({ http, apiKey, model, baseUrl, pricing? })` over `POST {baseUrl}/chat/completions` with a bearer token, the system prompt sent as the first message, `response_format: { type: 'json_object' }` when `json` is set, usage and cost from the response, and the same error mapping as FC-022. `baseUrl` must be `https:` (or `http://localhost` for tests).
- Acceptance: fixture tests for success, JSON mode, an empty `choices` array, each error class, a rejected non-https base URL and that the key is absent from every error message.

### FC-024 Structured JSON output with validation and repair
- Status: done (PR #28)
- Size: M
- Depends on: FC-004, FC-011
- Goal: `src/llm/json.ts`: `completeJson(provider, request, schema, { maxRepairs = 1 })` sets `json`, extracts the JSON value (a bare value or one fenced code block), parses it and validates it with `parse(schema, …)`. On failure it sends a repair turn quoting the schema issues and the bad output through `asUntrustedData`, up to `maxRepairs` times, and returns `INVALID_INPUT` with the last issues if it never validates. Usage and cost of every attempt are summed in the result.
- Acceptance: tests with the fake provider for valid first try, fenced output, a repair that succeeds, repairs exhausted, non-JSON output and that the repair turn wraps the model's text as untrusted data.

### FC-025 Response cache keyed by request hash
- Status: done (PR #29)
- Size: S
- Depends on: FC-003, FC-011
- Goal: `src/llm/cache.ts`: `withCache(provider, { maxEntries, ttlMs, clock })` wrapping an `LlmProvider`. The key is a SHA-256 of a canonical JSON of the provider name, system, messages, `maxTokens` and `json`. LRU eviction, TTL from the `Clock`, errors never cached, and a cache hit reports `costUsd: 0` so it does not count against a budget when the cache sits inside `withBudget`.
- Acceptance: tests for hit, miss, TTL expiry with the fake clock, LRU eviction, errors not cached and that key order in the request does not change the hash.

### FC-026 Provider setup from config, docs and v0.3.0 notes
- Status: done (PR #30)
- Size: S
- Depends on: FC-022, FC-023, FC-024, FC-025
- Goal: `createProvider(config, { http, clock })` that validates `{ provider: 'anthropic' | 'openai-compatible', model, apiKeyEnv, baseUrl?, budget?, cache? }` with the schema module, reads the key from the named environment variable, and composes adapter, cache and budget in the documented order. README section on choosing and wiring a provider; CHANGELOG entries for M3.
- Acceptance: tests for each provider, a missing key variable (error names the variable, never a value) and an invalid config; README example is run by the examples test.

## M4 Sandboxes (target 28 Feb 2027)

Untrusted code (PR heads, repro commands, upgrade fixes) runs here. Every runner keeps the M1 rules: no shell, an empty environment by default, timeouts, output caps.

### FC-027 Docker run arguments from a sandbox policy
- Status: done (PR #32)
- Size: S
- Depends on: FC-012
- Goal: `src/sandbox/docker-args.ts`: `dockerRunArgs(spec)` turns `{ image, command, args, cwd, env, policy }` into the `docker run` argument list with no I/O. Defaults: `--rm`, `--network none`, `--read-only`, `--tmpfs /tmp` (size-capped), `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit`, `--memory` and `--memory-swap` equal, `--cpus`, a non-root `--user`, the work directory mounted at `/work` (read-only unless `writable: true`) and `--workdir /work`, a unique `--name`, and each env entry as `--env NAME` with the value passed through the child's environment, never on the command line. Never emits `--privileged`, `--pid host`, `--ipc host`, a Docker socket mount or a host network. The image must be pinned by digest (`name@sha256:<64 hex>`) unless `allowTags: true`.
- Acceptance: table-driven tests for the default policy, each override, rejected images (tag without `allowTags`, bad digest, option-looking names like `--privileged`), env names that are not `[A-Z_][A-Z0-9_]*`, a relative `cwd`, and that no env value ever appears in the argument list.

### FC-028 Docker runner
- Status: done (PR #34)
- Size: M
- Depends on: FC-027
- Goal: `src/sandbox/docker.ts`: `createDockerRunner({ image, policy, docker?, local? })` implements `Runner` by starting `docker run` with the FC-027 arguments through the local runner (FC-012), so output caps and the scrubbed environment carry over. The run's `timeoutMs` stops the container with `docker kill <name>` (the CLI process dying does not stop the container), a pull is never implicit (`--pull never`; a missing image is `NOT_FOUND` naming the image), and Docker's own exit codes 125–127 are reported as start failures, not command exits. `RunOptions` gains `network?: 'none' | 'default'` (default `'none'`; the local runner refuses `'none'` with `INVALID_INPUT` since it cannot enforce it).
- Acceptance: tests with a fake `Runner` that records the docker calls: a normal run, a timeout followed by `docker kill`, a missing image, exit 125, env values absent from the arguments, and the local runner refusing `network: 'none'`. An integration test that runs `alpine` by digest is skipped with a reason when `docker` is not on `PATH`.

### FC-029 Run limits across a job
- Status: done (PR #33)
- Size: S
- Depends on: FC-012
- Goal: `src/sandbox/limits.ts`: `withRunLimits(runner, { maxRuns, maxTotalMs, maxOutputBytes, clock })` wraps any `Runner` and keeps a ledger for one job (runs started, wall time, output bytes from `stdoutBytes` + `stderrBytes`). A run that would start past `maxRuns` or after `maxTotalMs` is spent is refused with `BUDGET_EXCEEDED` before the command starts, and each run's `timeoutMs` is cut to the time left. `usage()` returns the ledger, so products can show what a fix or repro cost next to model spend.
- Acceptance: tests with a fake runner and the fake clock for runs under the limits, the run limit, the time limit cutting a later run's timeout, output bytes counted including truncated output, and concurrent runs that together pass a limit.

### FC-030 Workflow dispatch and run lookups in the REST client
- Status: done (PR #35)
- Size: S
- Depends on: FC-009
- Goal: `dispatchWorkflow(ref, workflowFile, gitRef, inputs)` (`POST .../actions/workflows/{file}/dispatches`, never retried except on `RATE_LIMITED`, since a retry could start two runs), `listWorkflowRuns(ref, workflowFile, { event, createdAfter })`, `getWorkflowRun(ref, runId)` and `listRunJobs(ref, runId)` on `GitHubRest`, with schemas for the fields the dispatch runner needs (id, status, conclusion, `display_title`, `html_url`, created time, job steps). Input values must be strings of at most 65,535 characters and at most 25 inputs, GitHub's limits.
- Acceptance: tests against the fake HTTP client for each call, pagination of runs, the input limits, and a 5xx on dispatch that is not retried.

### FC-031 Actions dispatch runner
- Status: done (PR #37)
- Size: M
- Depends on: FC-029, FC-030
- Goal: `src/sandbox/actions.ts`: `createActionsDispatchRunner({ github, repo, workflowFile, ref, clock, pollMs })` runs a job in the repository's own Actions workflow. It dispatches with a fresh correlation id input, finds the run whose `display_title` carries that id (the workflow sets `run-name: sandbox ${{ inputs.correlation_id }}`), polls until it completes or `timeoutMs` passes, and returns the conclusion, per-job and per-step outcomes and the run URL. Inputs are passed as data for the workflow to read from `inputs`, never interpolated into a `run:` line. `docs/actions-runner.md` gives the reusable workflow (no secrets, `permissions: contents: read`, `persist-credentials: false` on checkout) and explains the trust model.
- Acceptance: tests with the fake HTTP client and fake clock for success, a failed step, a run that never appears (timeout naming the correlation id), a run belonging to another correlation id ignored, and polling backing off on `RATE_LIMITED`; a test checks the documented workflow passes inputs through `env:` only.

### FC-032 Safe zip reader
- Status: done (PR #36)
- Size: M
- Depends on: FC-001
- Goal: `src/sandbox/zip.ts`: `readZip(bytes, { maxEntries, maxEntryBytes, maxTotalBytes })` lists and extracts entries from a zip held in memory using the central directory and `node:zlib` `inflateRawSync` with `maxOutputLength`. Supports stored and deflate; rejects encrypted entries, ZIP64 past the limits, entries whose names are absolute, contain `..`, backslashes or NUL, duplicate names, symlinks (from the Unix mode bits), a local header that disagrees with the central directory, and a CRC mismatch. Never writes to disk.
- Acceptance: table-driven tests with small zips built in the test for each accepted and rejected case, a zip bomb (high ratio) stopped by `maxTotalBytes`, and a truncated archive.

### FC-033 Run artifacts from the local and Docker runners
- Status: done (PR #39)
- Size: M
- Depends on: FC-028, FC-031, FC-032
- Goal: runners can return files a command wrote. `RunOptions` gains `collect?: { dir, maxFiles, maxBytes }` (a directory under `cwd`); the local and Docker runners read regular files from it after the run, skipping symlinks and anything resolving outside it, and return them as `artifacts: { path, bytes }[]`. Split on 2026-12-25: the Actions part is FC-033b.
- Acceptance: tests for collected files, caps, a symlink and a `../` escape skipped, and an empty directory.

### FC-033b Actions run artifacts
- Status: done (PR #41)
- Size: M
- Depends on: FC-031, FC-032, FC-033
- Goal: the Actions runner can return the artifacts its workflow uploaded. The REST client gains `listRunArtifacts(ref, runId)` and `downloadArtifact(ref, artifactId)`: the download answers 302 with a signed URL on another origin, which is fetched without the GitHub token (and without following further redirects), with a byte cap; the HTTP client needs a way to return a body as bytes. The runner reads each zip with `readZip` (FC-032) and returns files as `{ artifact, path, bytes }`, under the same `maxFiles`/`maxBytes` caps as `collect`.
- Acceptance: an Actions artifact downloaded through the fake HTTP client without the `authorization` header on the redirect, a redirect to a non-https URL refused, an expired artifact, caps, and a zip that `readZip` refuses.

### FC-034 Sandbox docs and v0.4.0 notes
- Status: done (PR #44)
- Size: S
- Depends on: FC-028, FC-029, FC-031, FC-033, FC-033b
- Goal: README section on choosing a runner (local for trusted tooling, Docker for untrusted code on a self-hosted service, Actions dispatch when the repository's own CI should run it), what each one isolates and what it does not, and an example that composes `withRunLimits` with the Docker runner; CHANGELOG entries for M4 and the version bump for v0.4.0.
- Acceptance: the README example is run by the examples test (with a fake runner in place of Docker); CHANGELOG has a dated `[0.4.0]` section.

## M5 Hardening (Mar 2027 onward)

First the GitHub calls the products are waiting for (PLAN, Modules), then PLAN's M5 list: fuzz tests for parsers, docs, examples, npm publish and v1.0.

### FC-035 List pull requests, read an issue and read file contents
- Status: done (PR #42)
- Size: M
- Depends on: FC-009
- Goal: `listPullRequests(ref, { state, base?, sort?, direction?, limit })`, `getIssue(ref, number)` and `getContent(ref, path, { gitRef })` on `GitHubRest`, keeping the fields products read (`merged_at`, `author_association`, `labels` and `base` repo on pull requests; title, body, state and whether it is a pull request on issues; size, encoding and content on files). Paths and refs are untrusted: a `..` segment or a leading `/` is `INVALID_INPUT`, and content over a size cap is refused. This is the release HarnessCI's HC-013b waits for.
- Acceptance: tests against the fake HTTP client for each call, pagination stopped at the limit, a missing issue or file (`NOT_FOUND`), a directory where a file was expected, base64 decoding, the size cap and rejected paths.

### FC-036 Remove labels and create issues
- Status: done (PR #43)
- Size: S
- Depends on: FC-009
- Goal: `removeLabel(ref, number, name)` (a label that is already gone is a success) and `createIssue(ref, { title, body, labels? })` on `GitHubRest`. The label name is percent-encoded as one path segment, and `.`, `..` and empty names are `INVALID_INPUT`, so a name can never turn the call into remove-all-labels. Creating an issue is retried only after a rate limit, so it is never created twice.
- Acceptance: tests for each call, names with `/`, `?` and `#`, the `.` and `..` names, a label that is not on the issue, and a 5xx on create that is not retried.

### FC-037 Branches, commits and pull requests
- Status: done (PR #45)
- Size: M
- Depends on: FC-035
- Goal: `getRef`, `createRef`, `createCommit(ref, { branch, message, expectedHeadSha, files })` through the Git data API (blob, tree, commit, then a non-forced ref update) and `createPullRequest(ref, { head, base, title, body })`, for BumpFix BF-017 and FlakeHound FH-016. It never force-updates a ref, refuses to write the repository's default branch unless `allowDefaultBranch` is set, and a head that moved is a conflict result.
- Acceptance: tests with the fake HTTP client for a commit of changed and deleted files, a moved head, the default-branch refusal, rejected file paths and no retry of writes after a 5xx.

### FC-043 Fake clock in the `withRunLimits` sync-throw test
- Status: done (PR #47)
- Size: S
- Depends on: FC-029
- Goal: `withRunLimits programmer errors › handles a runner that throws synchronously` (`src/sandbox/limits.test.ts`) uses the real clock and expects `wallMs: 0`, so it fails whenever the call crosses a millisecond boundary. It turned `main` red on the merge of #45 (Actions run 52093931327) although the same code passed on the PR. Pass a `FakeClock` as the other `withRunLimits` tests do, then look through `src/**/*.test.ts` and `examples/**/*.test.ts` for other exact assertions on durations measured with the real clock and fix them the same way. No test is skipped, retried or loosened to a range.
- Acceptance: the test uses a fake clock and still asserts `wallMs: 0` exactly; the PR lists every other real-clock duration assertion it found and how each was fixed (or says there were none); `npm run check` is green on the PR and on `main` after the merge.

### FC-038 Fuzz harness and YAML parser fuzz tests
- Status: done (PR #48)
- Size: M
- Depends on: FC-019
- Goal: `test/helpers/fuzz.ts`: a seeded mutation fuzzer with no dependencies that runs a target over mutated seeds and prints the seed and input of a failure so it can be replayed. Use it on `parseYaml` and `loadConfig`: they never throw, return within a time limit and never put input text in an error message.
- Acceptance: a fixed number of iterations runs inside `npm run check` in under 10 s; a test shows a planted throwing target is reported with a replayable seed; any bug found is fixed with its input as a table case.

### FC-039 Fuzz the zip reader, webhook parsing and schema
- Status: done (PR #49)
- Size: M
- Depends on: FC-038, FC-032
- Goal: run the FC-038 harness on `readZip`, webhook signature verification and event parsing, `extractJson` and the schema validator: expected failures are results, caps hold, and `__proto__` and deeply nested input are harmless.
- Acceptance: one fuzz test per target inside `npm run check`, and a table case for every bug found.

### FC-044 Fuzz the evidence renderers, Link headers and model responses
- Status: done (PR #50)
- Size: M
- Depends on: FC-038, FC-005, FC-006, FC-022, FC-023
- Goal: run the FC-038 harness on the remaining code that reads untrusted text: `parseReport` followed by `renderMarkdown` and `renderSarif`, `parseLinkHeader`, and the Anthropic and OpenAI-compatible providers fed mutated answers through the fake HTTP client. Invariants: nothing throws; Markdown rendered from any report text adds no raw HTML, links, mentions or table cells (the promise in `renderMarkdown`'s TSDoc); SARIF output always parses with `JSON.parse`; `parseLinkHeader` returns only URLs that appear in the header; a malformed model answer is an `UPSTREAM` result, and its error message never quotes the answer beyond the documented cut or contains the API key.
- Acceptance: one fuzz test per target inside `npm run check`, all of them together still under the FC-038 time budget, and a table case for every bug found.

### FC-040 Public API review and surface snapshot
- Status: done (PR #51)
- Size: S
- Depends on: FC-037
- Goal: before v1.0, review every export for names, consistency (result types, option names) and TSDoc, and add a test that lists each entry point's exported names against a committed snapshot so later changes are deliberate. Record breaking changes made in the CHANGELOG.
- Acceptance: the snapshot test fails on an added or removed export; a test fails on an exported function without a TSDoc comment.

### FC-041 Documentation pages and examples for every module
- Status: review (PR #52)
- Size: M
- Depends on: FC-040
- Goal: `docs/` gets one page per entry point (what it does, the main calls, errors, security notes) linked from the README, with a runnable example for each module that has none. Split on 2027-01-02: this part adds the link checker (`test/helpers/links.ts`, reusable by FC-D1 and FC-D2) and `docs/modules/` pages for `util`, `schema`, `config`, `http`, `evidence` and `queue`, with new examples for `util`, `http` and `schema`; the `github`, `llm`, `sandbox` and root pages are FC-041b.
- Acceptance: examples run by the examples test; a test checks every relative link and anchor in `README.md` and `docs/`.

### FC-041b Module pages for github, llm, sandbox and the root entry point
- Status: todo
- Size: M
- Depends on: FC-041
- Goal: finish FC-041: `docs/modules/github.md` (webhooks, events, dedup, the REST client calls with the permissions each needs, sticky comments, check runs, App JWTs and installation tokens, `createApp`), `llm.md` (providers, `createProvider`, pricing, `completeJson`, cache, budget, the injection guard), `sandbox.md` (the three runners, `withRunLimits`, `collect`, `readZip`; link `docs/actions-runner.md` rather than repeating it) and `index.md` for the root `forge-core` entry point (`VERSION`, the top-level utilities and the module namespaces). Each page follows the FC-041 layout and `test/docs.test.ts` checks it; add an example for any call a page shows that no example covers. Remove the "Planned (FC-041b)" notes from the README and `docs/modules/README.md`, and add a test that every `package.json` entry point has a module page.
- Acceptance: the docs test passes with one page per entry point in `package.json`; every code sample is an example file run by the examples test.

### FC-042 npm publish readiness
- Status: todo
- Size: S
- Depends on: FC-041b
- Goal: make the package ready to publish to npm without publishing it: check the `files` list and `exports` against `npm pack --dry-run`, and add a release workflow that runs only on a published GitHub release with provenance and trusted publishing. Publishing and the npm account setup stay with the owner; document those steps in `docs/releasing.md`.
- Acceptance: a test checks that every `exports` target is covered by `files`; the workflow has no stored token and minimal permissions.

### FC-045 Stability policy and v1.0 notes
- Status: todo
- Size: S
- Depends on: FC-039, FC-040, FC-041b, FC-042, FC-044
- Goal: the last M5 step in PLAN (v1.0). `docs/stability.md` says what 1.x promises: the export snapshot from FC-040 is the public API, which changes are breaking (a removed or renamed export, a changed error code or `details` field, a stricter input check), how deprecations are marked (TSDoc `@deprecated` and a CHANGELOG line, kept for at least one minor release) and which Node versions are supported. The CHANGELOG gets a dated `[1.0.0]` section summarising the API by entry point and every breaking change since 0.4.0, and the version is bumped. Tagging, the GitHub release and the npm publish stay with the owner (FC-042's `docs/releasing.md`).
- Acceptance: a test checks that every export marked `@deprecated` has a CHANGELOG line naming it; `docs/stability.md` is linked from the README and passes the FC-041 link check; `npm pack --dry-run` lists only `files` entries.

## Documentation (owner request, 25 Dec 2026)

These two tasks belong to no milestone and do not hold up a release. The docs describe the code on `main` when the PR opens. Anything that is not built yet is labelled **Planned** with its task id, and is never shown as working. Commands and code samples in the docs must run against today's code. A chart may only show numbers that a command in this repository printed, with that command, the commit and the date under the chart; with no measured data, there is no chart.

### FC-D1 Onboarding docs
- Status: todo
- Size: M
- Depends on: none
- Goal: a README "Quick start" (install from a Git tag, then verify a webhook and render a report in a few lines). The README's install line names `#v0.3.0`, but only `v0.1.0` is tagged so far, so the quick start says which tag works today and that later tags wait on a release. New pages in `docs/`, linked from the README:
  - `getting-started.md`: Node 22.18+, install from a tag, building `dist/`, the `forge-core-source` condition for working on the sources, and a first example.
  - `configuration.md`: the `createProvider` keys, the `parseYaml`/`loadConfig` subset and limits, Docker sandbox policy fields, `withRunLimits` caps and `collect` options.
  - `troubleshooting.md`: each `ForgeError` code, what usually causes it and what to do, plus install problems (no `dist/`, an old Node, a tag that does not exist).
  - `architecture.md`: Mermaid diagrams of the entry points and how they depend on each other, and of the main flow: webhook delivery → `createApp` (verify, dedup) → queue → handler → REST client, check run and sticky comment.
  This is not FC-041, which later adds one page per entry point.
- Acceptance: a test checks every relative link and anchor in `README.md` and `docs/`. Each Mermaid block uses `flowchart`, `sequenceDiagram`, `classDiagram` or `stateDiagram-v2`, and the PR says it rendered with `mmdc`. Every code sample in the new pages is a file in `examples/` run by the examples test. The PR lists the install and check commands it ran and their results.

### FC-D2 Use-case guide
- Status: todo
- Size: M
- Depends on: none
- Goal: `docs/use-cases.md`, linked from the README, on how people build on forge-core:
  - **Individual developer:** a small GitHub App for their own repository, starting from `examples/hello-app`, run locally through a webhook proxy, with a model call under a hard budget.
  - **Enterprise team:** several internal bots sharing one engine. It covers a pinned Git tag, a table of the GitHub App permissions each REST call needs (built from `src/github/`), a self-hosted or gateway model through `openai-compatible` with `pricing` and a budget, the Docker runner policy for untrusted code, and how secrets are handled (redaction, an empty environment, API keys only by variable name).
  Each scenario has rollout steps and security notes. The npm package, FC-033b, FC-035 to FC-037 and v1.0 are labelled Planned. Charts follow the section rule above.
- Acceptance: each scenario's example is a file in `examples/` that the examples test runs with fakes (`FakeHttpClient`, `FakeLlmProvider`, a fake runner). A test checks that each endpoint in the permissions table is one the REST client calls. Links are checked as in FC-D1.
