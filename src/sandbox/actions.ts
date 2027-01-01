import { randomUUID } from 'node:crypto';
import { DEFAULT_ARTIFACT_MAX_BYTES, type GitHubRest, type RepoRef, type WorkflowId, type WorkflowJob, type WorkflowRun } from '../github/rest.ts';
import { systemClock, type Clock } from '../util/clock.ts';
import { ForgeError, type ErrorCode } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import { DEFAULT_ZIP_LIMITS, readZip } from './zip.ts';

/** Name of the input that carries the run's correlation id. The workflow must declare it. */
export const CORRELATION_INPUT = 'correlation_id';

/**
 * Start of the title the workflow gives its run: `run-name: sandbox ${{ inputs.correlation_id }}`.
 * The runner finds its run by the exact title `sandbox <correlation id>`.
 */
export const ACTIONS_RUN_NAME_PREFIX = 'sandbox ';

/** How long a run may take, from dispatch to completion, when `timeoutMs` is left out: 30 minutes. */
export const DEFAULT_ACTIONS_TIMEOUT_MS = 30 * 60_000;

/** Wait between polls when `pollMs` is left out. */
export const DEFAULT_ACTIONS_POLL_MS = 10_000;

/** Longest wait between polls after `RATE_LIMITED` when `maxPollMs` is left out (unless `pollMs` is longer). */
export const DEFAULT_ACTIONS_MAX_POLL_MS = 120_000;

/**
 * Runs are looked up from this long before the dispatch, so a host clock that runs ahead
 * of GitHub's cannot hide the run. Older runs with other titles are ignored.
 */
const CLOCK_SKEW_MS = 5 * 60_000;

/** What a correlation id may look like, so it is safe in a run title and a log line. */
const CORRELATION_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * The REST calls the runner makes; a {@link GitHubRest} has them. `listRunArtifacts` and
 * `downloadArtifact` are only needed by runs that set `collect`.
 */
export type ActionsGitHub = Pick<GitHubRest, 'dispatchWorkflow' | 'listWorkflowRuns' | 'getWorkflowRun' | 'listRunJobs'> &
  Partial<Pick<GitHubRest, 'listRunArtifacts' | 'downloadArtifact'>>;

/** Options for {@link createActionsDispatchRunner}. */
export interface ActionsDispatchRunnerOptions {
  /** Client with a token that may dispatch workflows (`actions: write`) and read runs. */
  readonly github: ActionsGitHub;
  /** Repository whose workflow runs the job. */
  readonly repo: RepoRef;
  /** Workflow file in `.github/workflows` (such as `sandbox.yml`) or its numeric id. */
  readonly workflowFile: WorkflowId;
  /**
   * Branch or tag to dispatch on. The workflow file is read from it, so it must be a ref
   * the repository's maintainers control (the default branch), never a PR's head branch.
   * Commits to test go in an input, such as `sha`, for the workflow to check out.
   */
  readonly ref: string;
  /** Time source for polling and timeouts. Defaults to the system clock. */
  readonly clock?: Clock;
  /** Milliseconds between polls. Defaults to {@link DEFAULT_ACTIONS_POLL_MS}. */
  readonly pollMs?: number;
  /** Longest wait between polls after `RATE_LIMITED`. Defaults to {@link DEFAULT_ACTIONS_MAX_POLL_MS}. */
  readonly maxPollMs?: number;
  /** Makes a fresh correlation id per run (8–64 of `A-Z a-z 0-9 _ -`). Defaults to `randomUUID`. */
  readonly correlationId?: () => string;
}

/** Options for one {@link ActionsDispatchRunner.run} call. */
export interface ActionsRunOptions {
  /**
   * Workflow inputs, passed as data: the workflow reads them from `inputs` and should hand
   * them to shell steps through `env:`, never by writing `${{ inputs.x }}` in a `run:` line.
   * At most 24 (GitHub allows 25 and the runner adds `correlation_id`), all strings.
   */
  readonly inputs?: Readonly<Record<string, string>>;
  /** Stop waiting after this many milliseconds from the dispatch. Defaults to {@link DEFAULT_ACTIONS_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /**
   * Bring back the files of the artifacts the run uploaded (see {@link ActionsRunOutput.artifacts}).
   * Needs a token with `actions: read`. Bad options throw.
   */
  readonly collect?: ActionsCollectOptions;
}

/** Caps for {@link ActionsRunOptions.collect}, as for the local and Docker runners' `collect`. */
export interface ActionsCollectOptions {
  /** Most files to return, over all artifacts. A non-negative integer. */
  readonly maxFiles: number;
  /** Most extracted bytes to return, over all artifacts. A non-negative integer. */
  readonly maxBytes: number;
  /** Most bytes of one artifact's zip to download. A positive integer; defaults to {@link DEFAULT_ARTIFACT_MAX_BYTES}. */
  readonly maxArchiveBytes?: number;
}

/** One file from an artifact of the run. */
export interface ActionsArtifactFile {
  /** The artifact's name. Untrusted text from the workflow. */
  readonly artifact: string;
  /** The file's path in the artifact, `/`-separated and checked by `readZip`. Untrusted text. */
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** Why an artifact's files were not returned. */
export type ActionsArtifactSkipReason =
  /** GitHub no longer keeps it. */
  | 'expired'
  /** Its zip is larger than `maxArchiveBytes`, or has more entries than `readZip` allows. */
  | 'too-large'
  /** The download failed; `code` says how. */
  | 'download-failed'
  /** `readZip` refused the archive; `code` says how. */
  | 'bad-zip';

/** An artifact whose files were not returned. */
export interface ActionsArtifactSkip {
  readonly artifact: string;
  readonly reason: ActionsArtifactSkipReason;
  readonly code?: ErrorCode;
}

/** How artifact collection went. Problems are reported here, never as an error, since the run already happened. */
export interface ActionsArtifactReport {
  /** False when the artifacts could not be listed; `listError` says why and nothing was collected. */
  readonly listed: boolean;
  readonly listError?: ErrorCode;
  /** Artifacts the run has, expired ones included. */
  readonly artifactsFound: number;
  /** Bytes returned, summed over the files. */
  readonly totalBytes: number;
  readonly skipped: readonly ActionsArtifactSkip[];
  /**
   * The cap that stopped collection, or `null`. An artifact whose files would pass `maxBytes`
   * is not returned at all and stops collection; `maxFiles` stops it mid-artifact.
   */
  readonly limit: 'maxFiles' | 'maxBytes' | null;
}

/** One step of a job. Names come from the workflow file and are untrusted text. */
export interface ActionsStepOutcome {
  readonly number: number;
  readonly name: string;
  readonly status: string;
  /** `success`, `failure`, `skipped`, `cancelled` and so on; `null` if the step did not finish. */
  readonly conclusion: string | null;
}

/** One job of the run with its steps. */
export interface ActionsJobOutcome {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly url: string | null;
  readonly steps: readonly ActionsStepOutcome[];
}

/** A completed workflow run. A failed run is still a successful result; read `conclusion`. */
export interface ActionsRunOutput {
  /** The id sent in the `correlation_id` input and found in the run's title. */
  readonly correlationId: string;
  readonly runId: number;
  /** The run's page on GitHub. */
  readonly url: string;
  /** The run's conclusion: `success`, `failure`, `cancelled`, `timed_out` and so on. */
  readonly conclusion: string | null;
  /** Commit of `ref` the workflow file was read from. */
  readonly headSha: string;
  /** Jobs of the run's latest attempt, with their steps. */
  readonly jobs: readonly ActionsJobOutcome[];
  /** Milliseconds from the dispatch to reading the jobs. */
  readonly durationMs: number;
  /** Files of the run's artifacts, artifact by artifact in GitHub's order; only when the run set `collect`. */
  readonly artifacts?: readonly ActionsArtifactFile[];
  /** What artifact collection found and skipped; only when the run set `collect`. */
  readonly artifactReport?: ActionsArtifactReport;
}

/** Runs one job per call in a repository's own GitHub Actions workflow. */
export interface ActionsDispatchRunner {
  /** Dispatches the workflow once, waits for its run to finish and returns the run's jobs (and artifacts when `collect` is set). */
  run(options?: ActionsRunOptions): Promise<Result<ActionsRunOutput, ForgeError>>;
}

/**
 * Creates a runner that runs jobs in the repository's own Actions workflow (see
 * `docs/actions-runner.md` for the workflow and the trust model). Each `run` call:
 *
 * 1. dispatches `workflowFile` on `ref` with the given inputs plus a fresh `correlation_id`;
 * 2. lists the workflow's `workflow_dispatch` runs every `pollMs` until one is titled exactly
 *    `sandbox <correlation id>`; runs of other ids are ignored;
 * 3. reads that run every `pollMs` until its status is `completed`;
 * 4. returns its conclusion, URL and jobs with their steps.
 *
 * When `timeoutMs` passes first, the result is a `TIMEOUT` error naming the correlation id
 * (and the run id and URL once the run was found). The run is not cancelled: give the
 * workflow its own `timeout-minutes`. A poll that is `RATE_LIMITED` does not end the run:
 * the next wait doubles, up to `maxPollMs`, and is at least the error's `retryAfterMs`; a
 * successful poll goes back to `pollMs`. Every wait is cut to the time left, and the run is
 * checked once more at the deadline; a timeout after a rate-limited last poll says so in
 * its message and in `details.lastError`. The jobs of a completed run are read the same
 * way, with at least `maxPollMs` allowed past the deadline; if that read is still
 * `RATE_LIMITED`, that is the error, with the run's `conclusion` in `details`. Other errors
 * end the call; their `details` gain the
 * `correlationId` (and `runId` and `url` once known), since after a failed dispatch
 * (`UPSTREAM`, `TIMEOUT`) the run may still have started.
 *
 * Inputs that name `correlation_id` are `INVALID_INPUT` before anything is sent; other
 * input, workflow and ref checks are the REST client's (`INVALID_INPUT` with
 * `details.field`). Invalid options and a `timeoutMs` that is not a positive finite number
 * throw. This is not a `Runner`: the command and its output stay in the workflow, and
 * the result reports outcomes only.
 */
export function createActionsDispatchRunner(options: ActionsDispatchRunnerOptions): ActionsDispatchRunner {
  const { github, repo, workflowFile, ref } = options;
  for (const method of ['dispatchWorkflow', 'listWorkflowRuns', 'getWorkflowRun', 'listRunJobs'] as const) {
    if (typeof github?.[method] !== 'function') throw new TypeError(`createActionsDispatchRunner: github must have ${method}`);
  }
  if (typeof repo !== 'object' || repo === null) throw new TypeError('createActionsDispatchRunner: repo must be { owner, repo }');
  if (typeof ref !== 'string' || ref === '') throw new TypeError('createActionsDispatchRunner: ref must be a non-empty string');
  const clock = options.clock ?? systemClock;
  if (typeof clock.now !== 'function' || typeof clock.sleep !== 'function') {
    throw new TypeError('createActionsDispatchRunner: clock must have now and sleep');
  }
  const pollMs = checkPositive('pollMs', options.pollMs ?? DEFAULT_ACTIONS_POLL_MS);
  const maxPollMs = checkPositive('maxPollMs', options.maxPollMs ?? Math.max(pollMs, DEFAULT_ACTIONS_MAX_POLL_MS));
  if (maxPollMs < pollMs) throw new RangeError(`createActionsDispatchRunner: maxPollMs (${maxPollMs}) must be at least pollMs (${pollMs})`);
  const makeId = options.correlationId ?? randomUUID;
  if (typeof makeId !== 'function') throw new TypeError('createActionsDispatchRunner: correlationId must be a function');

  return {
    async run(runOptions = {}) {
      const timeoutMs = checkPositive('timeoutMs', runOptions.timeoutMs ?? DEFAULT_ACTIONS_TIMEOUT_MS);
      const collect = runOptions.collect === undefined ? undefined : checkCollect(runOptions.collect, github);
      const inputs = runOptions.inputs ?? {};
      if (Object.hasOwn(inputs, CORRELATION_INPUT)) {
        return err(
          new ForgeError('INVALID_INPUT', `input ${CORRELATION_INPUT} is set by the runner`, {
            details: { field: `inputs.${CORRELATION_INPUT}` },
          }),
        );
      }
      const correlationId = makeId();
      if (typeof correlationId !== 'string' || !CORRELATION_ID.test(correlationId)) {
        throw new TypeError('createActionsDispatchRunner: correlationId() must return 8-64 of A-Z a-z 0-9 _ -');
      }
      const startedAt = clock.now();
      const poll = { clock, deadline: startedAt + timeoutMs, pollMs, maxPollMs };
      const context: Record<string, unknown> = { correlationId };

      const dispatched = await github.dispatchWorkflow(repo, workflowFile, ref, { ...inputs, [CORRELATION_INPUT]: correlationId });
      if (!dispatched.ok) return err(withContext(dispatched.error, 'dispatch', context));

      const title = ACTIONS_RUN_NAME_PREFIX + correlationId;
      const createdAfter = Math.max(0, startedAt - CLOCK_SKEW_MS);
      const found = await pollUntil(poll, async () => {
        const runs = await github.listWorkflowRuns(repo, workflowFile, { event: 'workflow_dispatch', createdAfter });
        return runs.ok ? ok(runs.value.find((run) => run.display_title === title && run.event === 'workflow_dispatch')) : runs;
      });
      if (isTimedOut(found)) {
        return err(
          new ForgeError(
            'TIMEOUT',
            `no workflow run titled "${title}" appeared within ${timeoutMs} ms (correlation id ${correlationId})${lastPollNote(found)}`,
            { details: { ...context, stage: 'find', timeoutMs, ...lastErrorDetails(found) } },
          ),
        );
      }
      if (!found.ok) return err(withContext(found.error, 'find', context));

      let run = found.value;
      context['runId'] = run.id;
      context['url'] = run.html_url;
      if (run.status !== 'completed') {
        const done = await pollUntil(poll, async () => {
          const latest = await github.getWorkflowRun(repo, run.id);
          if (!latest.ok) return latest;
          run = latest.value;
          return ok(run.status === 'completed' ? run : undefined);
        });
        if (isTimedOut(done)) {
          return err(
            new ForgeError(
              'TIMEOUT',
              `workflow run ${run.id} (correlation id ${correlationId}) did not complete within ${timeoutMs} ms${lastPollNote(done)}`,
              { details: { ...context, stage: 'wait', status: run.status, timeoutMs, ...lastErrorDetails(done) } },
            ),
          );
        }
        if (!done.ok) return err(withContext(done.error, 'wait', context));
        run = done.value;
      }

      // The run has finished, so a rate limit here gets at least one backed-off retry even
      // when the deadline is close, rather than losing the outcome.
      const completed = run;
      const jobsPoll = { ...poll, deadline: Math.max(poll.deadline, clock.now() + maxPollMs) };
      const jobs = await pollUntil(jobsPoll, async () => {
        const listed = await github.listRunJobs(repo, completed.id);
        return listed.ok ? ok(listed.value) : listed;
      });
      const jobsContext = { ...context, conclusion: completed.conclusion };
      if (isTimedOut(jobs)) {
        // Only RATE_LIMITED keeps pollUntil going, so the last error is always set here.
        const last = jobs.lastError ?? new ForgeError('TIMEOUT', `jobs of workflow run ${completed.id} could not be read in time`);
        return err(withContext(last, 'jobs', jobsContext));
      }
      if (!jobs.ok) return err(withContext(jobs.error, 'jobs', jobsContext));
      const result = output(correlationId, completed, jobs.value, clock.now() - startedAt);
      if (collect === undefined) return ok(result);
      return ok({ ...result, ...(await collectRunArtifacts(collect.github, repo, completed.id, collect.options)) });
    },
  };
}

interface CheckedCollect {
  readonly options: Required<ActionsCollectOptions>;
  readonly github: Required<Pick<GitHubRest, 'listRunArtifacts' | 'downloadArtifact'>>;
}

function checkCollect(collect: ActionsCollectOptions, github: ActionsGitHub): CheckedCollect {
  if (typeof collect !== 'object' || collect === null) throw new TypeError('collect must be { maxFiles, maxBytes, maxArchiveBytes? }');
  const { listRunArtifacts, downloadArtifact } = github;
  if (typeof listRunArtifacts !== 'function' || typeof downloadArtifact !== 'function') {
    throw new TypeError('collect needs a github client with listRunArtifacts and downloadArtifact');
  }
  const maxArchiveBytes = collect.maxArchiveBytes ?? DEFAULT_ARTIFACT_MAX_BYTES;
  for (const [name, value, min] of [['maxFiles', collect.maxFiles, 0], ['maxBytes', collect.maxBytes, 0], ['maxArchiveBytes', maxArchiveBytes, 1]] as const) {
    if (!Number.isSafeInteger(value) || value < min) {
      throw new RangeError(`collect.${name} must be ${min === 0 ? 'a non-negative' : 'a positive'} integer, got ${String(value)}`);
    }
  }
  return {
    options: { maxFiles: collect.maxFiles, maxBytes: collect.maxBytes, maxArchiveBytes },
    github: { listRunArtifacts: listRunArtifacts.bind(github), downloadArtifact: downloadArtifact.bind(github) },
  };
}

/**
 * Downloads each unexpired artifact of a finished run and reads its zip with `readZip`
 * (FC-032), returning regular files under the caps. Directory entries are dropped.
 */
async function collectRunArtifacts(
  github: CheckedCollect['github'],
  repo: RepoRef,
  runId: number,
  options: Required<ActionsCollectOptions>,
): Promise<{ artifacts: ActionsArtifactFile[]; artifactReport: ActionsArtifactReport }> {
  const files: ActionsArtifactFile[] = [];
  const skipped: ActionsArtifactSkip[] = [];
  let totalBytes = 0;
  let limit: ActionsArtifactReport['limit'] = null;
  const listed = await github.listRunArtifacts(repo, runId);
  if (!listed.ok) {
    return {
      artifacts: files,
      artifactReport: { listed: false, listError: listed.error.code, artifactsFound: 0, totalBytes, skipped, limit },
    };
  }
  for (const artifact of listed.value) {
    const name = artifact.name;
    if (artifact.expired) {
      skipped.push({ artifact: name, reason: 'expired' });
      continue;
    }
    if (files.length >= options.maxFiles) {
      limit = 'maxFiles';
      break;
    }
    if (artifact.size_in_bytes > options.maxArchiveBytes) {
      skipped.push({ artifact: name, reason: 'too-large' });
      continue;
    }
    const zip = await github.downloadArtifact(repo, artifact.id, { maxBytes: options.maxArchiveBytes });
    if (!zip.ok) {
      const tooLarge = zip.error.details['limit'] === 'maxResponseBytes';
      skipped.push({ artifact: name, reason: tooLarge ? 'too-large' : 'download-failed', code: zip.error.code });
      continue;
    }
    const remaining = options.maxBytes - totalBytes;
    const archive = readZip(zip.value, { maxEntries: DEFAULT_ZIP_LIMITS.maxEntries, maxEntryBytes: remaining, maxTotalBytes: remaining });
    if (!archive.ok) {
      const cap = archive.error.code === 'BUDGET_EXCEEDED' ? archive.error.details['limit'] : undefined;
      if (cap === 'maxTotalBytes' || cap === 'maxEntryBytes') {
        limit = 'maxBytes';
        break;
      }
      skipped.push({ artifact: name, reason: cap === 'maxEntries' ? 'too-large' : 'bad-zip', code: archive.error.code });
      continue;
    }
    for (const entry of archive.value.entries) {
      if (entry.directory) continue;
      if (files.length >= options.maxFiles) {
        limit = 'maxFiles';
        break;
      }
      files.push({ artifact: name, path: entry.name, bytes: entry.bytes });
      totalBytes += entry.size;
    }
    if (limit !== null) break;
  }
  return { artifacts: files, artifactReport: { listed: true, artifactsFound: listed.value.length, totalBytes, skipped, limit } };
}

/** What {@link pollUntil} gives when the deadline passes: the last attempt's error, if it failed. */
interface TimedOut {
  readonly timedOut: true;
  readonly lastError: ForgeError | undefined;
}

function isTimedOut(value: unknown): value is TimedOut {
  return typeof value === 'object' && value !== null && (value as Partial<TimedOut>).timedOut === true;
}

/** `lastError` for a timeout's `details` when the last poll failed (always `RATE_LIMITED`). */
function lastErrorDetails(timedOut: TimedOut): Record<string, unknown> {
  return timedOut.lastError === undefined ? {} : { lastError: timedOut.lastError.code };
}

function lastPollNote(timedOut: TimedOut): string {
  return timedOut.lastError === undefined ? '' : `; the last poll was ${timedOut.lastError.code}`;
}

interface PollSettings {
  readonly clock: Clock;
  readonly deadline: number;
  readonly pollMs: number;
  readonly maxPollMs: number;
}

/**
 * Calls `attempt` until it gives a value, fails with an error other than `RATE_LIMITED`,
 * or the deadline passes. `RATE_LIMITED` doubles the wait (up to `maxPollMs`, and at least
 * the error's `retryAfterMs`); a successful attempt resets it. Waits are cut to the time left.
 * At the deadline the result says whether the last attempt was rate limited.
 */
async function pollUntil<T>(
  settings: PollSettings,
  attempt: () => Promise<Result<T | undefined, ForgeError>>,
): Promise<Result<T, ForgeError> | TimedOut> {
  const { clock, deadline, pollMs, maxPollMs } = settings;
  let wait = pollMs;
  for (;;) {
    const result = await attempt();
    let lastError: ForgeError | undefined;
    if (result.ok) {
      if (result.value !== undefined) return ok(result.value);
      wait = pollMs;
    } else if (result.error.code === 'RATE_LIMITED') {
      lastError = result.error;
      wait = Math.max(Math.min(wait * 2, maxPollMs), result.error.retryAfterMs ?? 0);
    } else {
      return result;
    }
    const left = deadline - clock.now();
    if (!(left > 0)) return { timedOut: true, lastError };
    await clock.sleep(Math.min(wait, left));
  }
}

function output(correlationId: string, run: WorkflowRun, jobs: readonly WorkflowJob[], durationMs: number): ActionsRunOutput {
  return {
    correlationId,
    runId: run.id,
    url: run.html_url,
    conclusion: run.conclusion,
    headSha: run.head_sha,
    jobs: jobs.map((job) => ({
      id: job.id,
      name: job.name,
      status: job.status,
      conclusion: job.conclusion,
      url: job.html_url,
      steps: (job.steps ?? []).map((step) => ({
        number: step.number,
        name: step.name,
        status: step.status,
        conclusion: step.conclusion,
      })),
    })),
    durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0,
  };
}

/** The same failure with the stage in the message and the run's ids in `details`. */
function withContext(error: ForgeError, stage: string, context: Readonly<Record<string, unknown>>): ForgeError {
  return new ForgeError(error.code, `actions run ${stage} failed: ${error.message}`, {
    cause: error,
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
    details: { ...error.details, ...context, stage },
  });
}

function checkPositive(name: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number, got ${String(value)}`);
  }
  return value;
}
