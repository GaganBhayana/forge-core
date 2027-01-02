# forge-core

**Used by [proof](https://github.com/GaganBhayana/proof), [bumpfix](https://github.com/GaganBhayana/bumpfix), [flakehound](https://github.com/GaganBhayana/flakehound), [tooltrust](https://github.com/GaganBhayana/tooltrust) and [harnessci](https://github.com/GaganBhayana/harnessci).**

Shared engine for trustworthy AI-era developer tools: GitHub App kit, sandbox runner, LLM layer and evidence reports, with zero runtime dependencies.

> Status: pre-alpha, built in public. Follow progress in [docs/TASKS.md](docs/TASKS.md); the full plan is in [docs/PLAN.md](docs/PLAN.md).

## Install

forge-core is not on npm yet. Products depend on a Git tag; npm runs the `prepare` script, which builds `dist/`:

```sh
npm install github:GaganBhayana/forge-core#v0.3.0
```

The package is at 0.4.0 (see [CHANGELOG.md](CHANGELOG.md)); install `#v0.4.0` once that tag exists.

## Entry points

| Import | What it holds |
| --- | --- |
| `forge-core` | The utilities below at the top level, and every module as a namespace (`github`, `evidence`, `llm`, ...) |
| `forge-core/util` | `Result` (`ok`, `err`, `map`, ...), `ForgeError`, secret redaction, `createLogger`, `Clock`, `retry` with backoff |
| `forge-core/schema` | A tiny runtime validator with static type inference (`object`, `string`, `array`, `parse`, `Infer`) |
| `forge-core/github` | Webhook signature check, typed event parsing, delivery dedup, a minimal REST client (pull requests and their files, `listPullRequests`, `getIssue`, `createIssue`, `getContent` for one file with path checks and a size cap, comments, reviews, labels with `addLabels` and `removeLabel`, and branches, commits and pull requests with `getRef`, `createRef`, `createCommit` (a non-forced update that is `CONFLICT` when the branch moved, refusing the default branch unless allowed) and `createPullRequest`), sticky PR comments, check runs with any number of annotations (`createCheckRun`, `updateCheckRun`), workflow dispatch and run lookups (`dispatchWorkflow`, `listWorkflowRuns`, `getWorkflowRun`, `listRunJobs`), GitHub App JWTs (`createAppJwt`), a cached, single-flight installation token source (`createInstallationTokenCache`) and `createApp`, a `node:http` webhook handler that verifies, dedups and routes deliveries to handlers with an installation-scoped client |
| `forge-core/http` | The `HttpClient` interface over `fetch`, and `FakeHttpClient` for tests |
| `forge-core/evidence` | The finding and report model, Markdown and SARIF 2.1.0 renderers |
| `forge-core/llm` | The `LlmProvider` interface, the Anthropic Messages adapter (`createAnthropicProvider`), an OpenAI-compatible chat completions adapter (`createOpenAiCompatibleProvider`, for OpenAI and servers such as vLLM, Ollama or a gateway), a dated model price table (`priceFor`) with caller overrides, `completeJson` (JSON answers validated with a schema, with repair turns), `withCache` (repeated requests answered from memory, with LRU eviction and a TTL), `createProvider` (a provider with cache and budget from a config value), a budget ledger, the prompt-injection guard and `FakeLlmProvider` |
| `forge-core/sandbox` | The `Runner` interface, a local process runner with timeouts, output caps and an empty environment, `withRunLimits`, which caps the runs, time and output of one job and keeps its ledger, `dockerRunArgs`, the locked-down `docker run` argument list for a sandbox policy, `createDockerRunner`, which runs each command in a fresh container with those arguments, `collect` for the files a run wrote, `createActionsDispatchRunner`, which runs a job in the repository's own Actions workflow and returns its conclusion, job and step outcomes and, with `collect`, the files of the artifacts it uploaded (workflow and trust model in [docs/actions-runner.md](docs/actions-runner.md)), and `readZip`, which lists and extracts a zip held in memory with entry and size caps, refusing unsafe names, symlinks, encryption and inconsistent or overlapping headers |
| `forge-core/queue` | `createMemoryQueue`, an in-process job queue with a concurrency limit, retries with backoff, a dead-letter list and idempotency keys |
| `forge-core/config` | `parseYaml`, a safe parser for the YAML subset config files use (no anchors, tags, multiple documents or multi-line plain or quoted values; depth, line and size limits; errors with line and column that never quote the file), and `loadConfig`, which parses and validates with a schema |

Expected failures come back as a `Result` (`{ ok: true, value }` or `{ ok: false, error }`, where `error` is a `ForgeError` with a `code`); functions throw only for programmer errors.

Module pages, each with the main calls, errors, security notes and a runnable example: [util](docs/modules/util.md), [schema](docs/modules/schema.md), [config](docs/modules/config.md), [http](docs/modules/http.md), [evidence](docs/modules/evidence.md) and [queue](docs/modules/queue.md) (index in [docs/modules/](docs/modules/README.md)). Pages for `github`, `llm`, `sandbox` and the root entry point are planned (FC-041b); this README covers them until then.

## Examples

These are some of the files in [`examples/`](examples/); a test runs each one and checks that this README and the module pages show it unchanged. The module pages show the rest (`util.ts`, `http.ts` and `schema.ts`).

For a complete GitHub App, see [`examples/hello-app/`](examples/hello-app/), which says hello on new pull requests with a sticky comment; [docs/hello-app.md](docs/hello-app.md) shows how to run it locally through a webhook proxy.

Verify and parse a webhook delivery:

```ts
// examples/webhook.ts
import { err, ok, type ForgeError, type Result } from 'forge-core';
import { SIGNATURE_HEADER, parseWebhookEvent, verifySignature, type WebhookHeaders } from 'forge-core/github';

/** Verifies a webhook delivery, parses it and describes what happened. */
export function handleDelivery(secret: string, headers: WebhookHeaders, rawBody: string): Result<string, ForgeError> {
  const verified = verifySignature(secret, rawBody, headers[SIGNATURE_HEADER]);
  if (!verified.ok) return err(verified.error);
  const parsed = parseWebhookEvent(headers, rawBody);
  if (!parsed.ok) return err(parsed.error);
  const event = parsed.value;
  switch (event.type) {
    case 'pull_request':
      return ok(`PR #${event.payload.number} ${event.payload.action} in ${event.payload.repository.full_name}`);
    case 'unknown':
      return ok(`ignored ${event.name}`);
    default:
      return ok(`${event.type} received`);
  }
}
```

Render findings as a PR comment and as SARIF for code scanning:

```ts
// examples/evidence.ts
import { renderMarkdown, renderSarif, type Report } from 'forge-core/evidence';

/** Builds a one-finding report and renders it for a PR comment and for code scanning. */
export function renderExampleReport(generatedAt: string): { markdown: string; sarif: string } {
  const report: Report = {
    tool: 'proof',
    version: '0.1.0',
    subject: { kind: 'pull_request', name: 'octo/repo#12' },
    summary: 'One test file changed without a matching source change.',
    generatedAt,
    findings: [
      {
        id: 'tests-only-1',
        ruleId: 'tests-only',
        title: 'Only tests changed',
        severity: 'low',
        confidence: 0.8,
        message: 'The PR edits a test but no code under src/.',
        evidence: [{ file: 'src/add.test.ts', startLine: 3, endLine: 5 }],
        links: [],
      },
    ],
  };
  return { markdown: renderMarkdown(report), sarif: renderSarif(report) };
}
```

Send untrusted text to a model inside a fenced data block, with a hard budget:

```ts
// examples/llm.ts
import { err, ok, type ForgeError, type Result } from 'forge-core';
import { BudgetLedger, UNTRUSTED_DATA_SYSTEM_NOTE, asUntrustedData, withBudget, type LlmProvider } from 'forge-core/llm';

/** Asks a model to summarise an untrusted PR body, within a hard budget for the run. */
export async function summarise(provider: LlmProvider, prBody: string): Promise<Result<string, ForgeError>> {
  const ledger = new BudgetLedger({ maxUsd: 0.25, maxTokens: 20_000 });
  const model = withBudget(provider, ledger);
  const reply = await model.complete({
    system: `Summarise pull requests in one sentence. ${UNTRUSTED_DATA_SYSTEM_NOTE}`,
    messages: [{ role: 'user', content: asUntrustedData('pull request body', prBody) }],
    maxTokens: 200,
  });
  return reply.ok ? ok(reply.value.text) : err(reply.error);
}
```

Build the provider from a config file, with a response cache and a hard budget (see [Model providers](#model-providers)):

```ts
// examples/provider.ts
import { ForgeError, err, type Result } from 'forge-core';
import { formatYamlError, parseYaml } from 'forge-core/config';
import { createFetchClient, type HttpClient } from 'forge-core/http';
import { createProvider, type ProviderSetup } from 'forge-core/llm';

/**
 * Builds the model provider from a config file such as:
 *
 *   provider: anthropic
 *   model: claude-sonnet-5-5
 *   apiKeyEnv: ANTHROPIC_API_KEY
 *   budget: { maxUsd: 0.5, maxTokens: 200000 }
 *   cache: { maxEntries: 500, ttlMs: 3600000 }
 */
export function providerFromYaml(
  text: string,
  http: HttpClient = createFetchClient(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Result<ProviderSetup, ForgeError> {
  const parsed = parseYaml(text);
  if (!parsed.ok) return err(new ForgeError('INVALID_INPUT', formatYamlError(parsed.error, '.forge-llm.yml')));
  return createProvider(parsed.value, { http, env });
}
```

Run a command without a shell or inherited secrets:

```ts
// examples/sandbox.ts
import { err, ok, type ForgeError, type Result } from 'forge-core';
import { createLocalRunner } from 'forge-core/sandbox';

/** Runs a command with no shell, an empty environment, a timeout and capped output. */
export async function runNodeVersion(cwd: string): Promise<Result<string, ForgeError>> {
  const runner = createLocalRunner();
  const run = await runner.run(process.execPath, ['--version'], { cwd, timeoutMs: 10_000 });
  if (!run.ok) return err(run.error);
  return ok(run.value.stdout.trim());
}
```

`dockerRunArgs({ image, command, args, cwd, env, policy })` builds the `docker run` arguments for the same kind of run inside a container, with no I/O: no network, a read-only root with a capped `/tmp`, all capabilities dropped, `no-new-privileges`, process, memory and CPU caps, a non-root user and the work directory mounted read-only at `/work` (each loosened only by an explicit `policy` field). The image must be pinned by `sha256` digest unless `policy.allowTags` is set. Environment values never appear in the arguments: each name is passed as `--env=NAME`, and the result's `env` is meant for the `docker` process's own environment. `HOME` is always `/tmp`, the only writable place outside `/work`; callers cannot set it, because the `docker` CLI reads its own config directory from `HOME`.

`createDockerRunner({ image, policy, docker?, local? })` is a `Runner` that does this for you: each run starts `docker run` with those arguments through a local runner (by default one that passes only `PATH` to the CLI), so the timeout, output caps and empty environment still apply, and env values reach the container through the CLI's environment only. Images are never pulled; a missing image is `NOT_FOUND` naming it. At `timeoutMs` the container is stopped with `docker kill <name>`, since killing the CLI leaves it running; if that kill fails the run is an `UPSTREAM` error naming the container. Docker's own failures (exit 125, 126 or 127 with nothing on stdout and a line of stderr starting with Docker's `docker: ` error) are start errors; the same codes from the command itself, such as `git bisect run`'s 125, stay exit codes. `RunOptions.network` asks for `'none'` or `'default'`: the Docker runner uses the policy's network when it is left out and refuses `'default'` unless `policy.network` allows it, and the local runner refuses `'none'` with `INVALID_INPUT`, because it cannot take the network away.

`RunOptions.collect: { dir, maxFiles, maxBytes }` brings back files the command wrote. After the run ends (also after a timeout), the local and Docker runners read the regular files under `cwd/<dir>` into `artifacts: { path, bytes }[]`, in a fixed order, up to `maxFiles` files and `maxBytes` bytes. Symlinks are never followed, FIFOs and devices are skipped, and a collect directory that resolves anywhere but `cwd/<dir>` (for example one the command replaced with a symlink to `..`) is skipped whole; `artifactReport` lists what was skipped and which cap, if any, stopped collection. In a Docker run the command can write there only with `policy.writable`. Paths and contents are untrusted.

`withRunLimits(runner, { maxRuns, maxTotalMs, maxOutputBytes })` wraps any runner with caps for one job, such as one fix attempt or one repro. A run past a cap is refused with `BUDGET_EXCEEDED` before the command starts, and each run's `timeoutMs` is cut to the time left. Time is the sum of run durations, not time since the job began, and a run in flight holds its timeout, so concurrent runs cannot pass `maxTotalMs` together. Output bytes (truncated output included) are known only when a run ends, so that cap refuses later runs. `usage()` returns the runs, time and output bytes spent, to report next to model spend.

### Choosing a runner

The local and Docker runners implement `Runner` (a command and its arguments, no shell, a timeout, capped output); the Actions runner dispatches a workflow run instead. Pick by whose code runs and where it may run.

| Runner | Use it for | What it isolates | What it does not |
| --- | --- | --- | --- |
| `createLocalRunner` | Trusted tooling on the host: `git`, your own scripts, a linter you installed | An empty environment (only `inheritEnv` names and the run's `env`), stdin from `/dev/null`, capped stdout and stderr, and a timeout that kills the command's process group | Files, network and other processes: the command runs as your service's user with its file access and network. A process that leaves the group (`setsid`, a daemon) survives the timeout. It refuses `network: 'none'` rather than pretend |
| `createDockerRunner` | Untrusted code (a PR head, a repro command, an upgrade fix) on a service you host | Each run is a fresh container: no network unless the policy allows it, read-only root with a capped `/tmp`, all capabilities dropped, `no-new-privileges`, process, memory and CPU caps, a non-root user, `cwd` mounted read-only at `/work` unless `policy.writable`; the container is killed at the timeout | The kernel is shared with the host, so a kernel or Docker bug can break out; the image is what you trust it to be (pin it by digest); with `policy.writable` the command can change files under `cwd` on the host; whoever can reach the Docker daemon controls the host |
| `createActionsDispatchRunner` | Running something in the repository's own CI, such as a repro on a PR's base and head commits | A fresh GitHub-hosted machine per job, with none of your service's keys; the workflow comes from a `ref` you control, not from the commit under test; in the documented workflow, inputs reach the shell through `env:` only | The command has network access, can read what the job can (its read-only `GITHUB_TOKEN`, the checkout) and can write the Actions cache of `ref`; a run past `timeoutMs` is reported as `TIMEOUT` but not cancelled. See [docs/actions-runner.md](docs/actions-runner.md#trust-model) |

Wrap the local or Docker runner in `withRunLimits` to give one job a budget. This example reruns a test suite in locked-down containers until it passes, within 3 runs and 10 minutes of run time; its test passes a fake runner as `local`, so no Docker is needed:

```ts
// examples/sandbox-limits.ts
import { err, ok, type ForgeError, type Result } from 'forge-core';
import { createDockerRunner, withRunLimits, type Runner, type RunUsage } from 'forge-core/sandbox';

/** Where the PR head is checked out, the image to run it in and, in tests, the runner that starts the `docker` CLI. */
export interface RetryTestsOptions {
  readonly cwd: string;
  readonly image: string;
  readonly local?: Runner;
}

/**
 * Runs `npm test` in fresh, network-less containers until it passes, within one job's
 * budget: at most 3 runs and 10 minutes of run time. Returns whether a run passed and
 * what the job spent, to report next to model spend.
 */
export async function retryTests(options: RetryTestsOptions): Promise<Result<{ passed: boolean; usage: RunUsage }, ForgeError>> {
  const docker = createDockerRunner({ image: options.image, ...(options.local === undefined ? {} : { local: options.local }) });
  const job = withRunLimits(docker, { maxRuns: 3, maxTotalMs: 10 * 60_000 });
  for (;;) {
    const run = await job.run('npm', ['test'], { cwd: options.cwd, timeoutMs: 5 * 60_000 });
    if (!run.ok) return run.error.code === 'BUDGET_EXCEEDED' ? ok({ passed: false, usage: job.usage() }) : err(run.error);
    if (run.value.exitCode === 0 && !run.value.timedOut) return ok({ passed: true, usage: job.usage() });
  }
}
```

Run webhook handlers on a queue with retries and a dead-letter list:

```ts
// examples/queue.ts
import { err } from 'forge-core';
import { createApp, type AppOptions, type AppRequestHandler, type WebhookJob } from 'forge-core/github';
import { createMemoryQueue, type MemoryQueue } from 'forge-core/queue';

/**
 * A webhook server whose handler work runs on an in-memory queue: two jobs at a
 * time, three attempts with backoff, then the dead-letter list. A full or closed
 * queue answers 503 so GitHub can redeliver; the delivery ID as the job key keeps
 * a redelivery from running alongside a job that is still retrying.
 *
 * `job.run()` wraps any handler failure in a retryable `UPSTREAM` error, so the
 * queue is handed the first handler's own error instead: a permanent failure
 * such as `INVALID_INPUT` is dead-lettered at once and a rate limit's
 * `retryAfterMs` is waited on. A retry reruns every handler for the delivery,
 * so handlers should be idempotent.
 */
export function createQueuedApp(options: Omit<AppOptions, 'schedule'>): { app: AppRequestHandler; queue: MemoryQueue<WebhookJob> } {
  const queue = createMemoryQueue<WebhookJob>({
    handler: async (job) => {
      const result = await job.run();
      return result.ok ? result : err(result.error.cause ?? result.error);
    },
    concurrency: 2,
    maxAttempts: 3,
  });
  const app = createApp({
    ...options,
    schedule: (job) => {
      const queued = queue.enqueue(job, { key: job.deliveryId });
      if (!queued.ok) throw queued.error;
    },
  });
  return { app, queue };
}
```

Read a repo config file and validate it with a schema:

```ts
// examples/config.ts
import { err, ok, type Result } from 'forge-core';
import { formatYamlError, loadConfig } from 'forge-core/config';
import { array, boolean, number, object, optional, string, type Infer } from 'forge-core/schema';

const settings = object(
  {
    enabled: boolean(),
    threshold: number({ min: 0, max: 100 }),
    labels: optional(array(string({ min: 1, max: 50 }), { max: 20 })),
  },
  { unknownKeys: 'reject' },
);

/** The settings a repository can put in `.example.yml`. */
export type Settings = Infer<typeof settings>;

/** Reads `.example.yml` and returns its settings, or one readable line per problem. */
export function readSettings(text: string): Result<Settings, string[]> {
  const loaded = loadConfig(text, settings);
  if (loaded.ok) return ok(loaded.value);
  if (loaded.error.kind === 'yaml') return err([formatYamlError(loaded.error.error, '.example.yml')]);
  return err(loaded.error.issues.map((issue) => `.example.yml: ${issue.path || '(root)'}: ${issue.message}`));
}
```

## Model providers

`createProvider(config, { http, clock?, env? })` in `forge-core/llm` turns a config value (usually a block of a product's YAML file) into a ready `LlmProvider`, so products do not wire adapters by hand.

| Key | Required | Meaning |
| --- | --- | --- |
| `provider` | yes | `anthropic` for the Anthropic Messages API, or `openai-compatible` for OpenAI and servers that speak its chat completions API (vLLM, Ollama, LiteLLM and other gateways) |
| `model` | yes | Model ID as the API expects it, for example `claude-sonnet-5-5` or `gpt-4.1-mini` |
| `apiKeyEnv` | yes | Name of the environment variable holding the API key, upper case (`[A-Z_][A-Z0-9_]*`, for example `ANTHROPIC_API_KEY`). The key never goes in the file; errors name the variable, never its value, and a key pasted here fails the check without being quoted |
| `baseUrl` | for `openai-compatible` | API root, for example `https://api.openai.com/v1` or `http://localhost:8000/v1`. Must be https (http only on localhost). Optional for `anthropic` |
| `pricing` | for unlisted models | `{ inputPerMTokUsd, outputPerMTokUsd }`. Wins over the built-in price table; 0 is fine for a self-hosted model. A model with neither a table row nor a price is refused (`NOT_FOUND`, asking for `pricing`) before anything is sent |
| `budget` | no | `{ maxUsd, maxTokens }`: hard caps for every call through this provider, checked with the model's price before each call |
| `cache` | no | `{ maxEntries, ttlMs }`: answer identical requests from memory |

The layers are composed in one order: the adapter, then the cache, then the budget on the outside (`withBudget(withCache(adapter))`). A cache hit costs nothing and is never charged to the budget, and a call the budget refuses never reaches the cache or the network. The result also returns the `ledger` (for `snapshot()`), the `cache` (for `stats()` and `clear()`; it sits under the budget, so make calls through `provider`) and the `price` in use. Because the budget is outside, a run that has spent its budget is refused even for a request the cache could answer. Unknown keys are rejected so a typo is reported rather than ignored, and every expected failure comes back as an `INVALID_INPUT` or `NOT_FOUND` result.

Which to choose: use `anthropic` for Claude models. Use `openai-compatible` for OpenAI models, or to point at a self-hosted or gateway endpoint; give such models a `pricing` entry. Ask for JSON answers with `completeJson` on top of either.

## Development

Requires Node 22.18 or newer. No build step is needed for development: Node runs the TypeScript sources directly.

```sh
npm install
npm run check   # type-check + tests
npm run build   # emit dist/ (JavaScript and type declarations) for publishing
```

Inside this repo, `forge-core` and its subpaths resolve to `src/` through the `forge-core-source` export condition: the tests run with `node --conditions=forge-core-source` and `tsconfig.json` sets it in `customConditions`. Consumers without that condition get `dist/`.

Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## How this project is built

Work is planned in [docs/TASKS.md](docs/TASKS.md) and delivered in small, reviewed pull requests by an autonomous Claude pipeline that the owner supervises. See [oss-autopilot](https://github.com/GaganBhayana/oss-autopilot). AI involvement is disclosed on every commit.

## License

Apache-2.0
