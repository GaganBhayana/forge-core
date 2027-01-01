import type { HttpClient, HttpMethod, HttpResponse } from '../http/client.ts';
import { describeTarget } from '../http/client.ts';
import {
  array,
  boolean,
  nullable,
  number,
  object,
  optional,
  parse,
  string,
  type Infer,
  type Schema,
} from '../schema/schema.ts';
import { systemClock, type Clock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';
import { err, ok, type Err, type Ok, type Result } from '../util/result.ts';
import { retry, type BackoffOptions } from '../util/retry.ts';
import { checkRunPayloads, type CreateCheckRunInput, type UpdateCheckRunInput } from './check-runs.ts';
import {
  checkCommitFiles,
  encodeRefPath,
  isBranchName,
  isObjectId,
  isPullHead,
  refName,
  type CheckedFile,
  type CommitResult,
  type CreateCommitInput,
  type CreatePullRequestInput,
  type CreateRefInput,
  type GitRef,
} from './git-data.ts';

const int = () => number({ int: true });
const actor = nullable(object({ login: string(), type: string() }));

const pullRequestSchema = object({
  id: int(),
  number: int(),
  title: string(),
  body: nullable(string()),
  state: string(),
  draft: optional(boolean()),
  html_url: string(),
  user: actor,
  head: object({ ref: string(), sha: string(), repo: nullable(object({ full_name: string() })) }),
  base: object({ ref: string(), sha: string() }),
  changed_files: optional(int()),
});
const pullRequestFileSchema = object({
  filename: string(),
  status: string(),
  additions: int(),
  deletions: int(),
  changes: int(),
  patch: optional(string()),
  previous_filename: optional(string()),
});
const pullRequestListItemSchema = object({
  id: int(),
  number: int(),
  title: string(),
  body: nullable(string()),
  state: string(),
  draft: optional(boolean()),
  html_url: string(),
  user: actor,
  author_association: string(),
  labels: array(object({ name: string() })),
  merged_at: nullable(string()),
  created_at: string(),
  closed_at: nullable(string()),
  head: object({ ref: string(), sha: string(), repo: nullable(object({ full_name: string() })) }),
  base: object({ ref: string(), sha: string(), repo: object({ full_name: string() }) }),
});
const issueSchema = object({
  id: int(),
  number: int(),
  title: string(),
  body: optional(nullable(string())),
  state: string(),
  html_url: string(),
  user: actor,
  author_association: optional(string()),
  labels: array(object({ name: string() })),
  pull_request: optional(object({})),
});
const contentSchema = object({
  type: string(),
  path: string(),
  sha: string(),
  size: int(),
  encoding: optional(string()),
  content: optional(string()),
});
const issueCommentSchema = object({ id: int(), body: optional(string()), html_url: string(), user: actor });
const reviewSchema = object({ id: int(), state: string(), html_url: string() });
const labelSchema = object({ name: string() });
const checkRunSchema = object({
  id: int(),
  name: string(),
  head_sha: string(),
  status: string(),
  conclusion: nullable(string()),
  html_url: optional(nullable(string())),
});
const workflowRunSchema = object({
  id: int(),
  name: optional(nullable(string())),
  display_title: string(),
  status: nullable(string()),
  conclusion: nullable(string()),
  event: string(),
  head_branch: nullable(string()),
  head_sha: string(),
  run_attempt: optional(int()),
  html_url: string(),
  created_at: string(),
});
const workflowStepSchema = object({
  name: string(),
  number: int(),
  status: string(),
  conclusion: nullable(string()),
  started_at: optional(nullable(string())),
  completed_at: optional(nullable(string())),
});
const workflowJobSchema = object({
  id: int(),
  run_id: int(),
  name: string(),
  status: string(),
  conclusion: nullable(string()),
  html_url: nullable(string()),
  started_at: optional(nullable(string())),
  completed_at: optional(nullable(string())),
  steps: optional(array(workflowStepSchema)),
});
const artifactSchema = object({
  id: int(),
  name: string(),
  size_in_bytes: int(),
  expired: boolean(),
  created_at: optional(nullable(string())),
  expires_at: optional(nullable(string())),
});
const artifactsPageSchema = object({ artifacts: array(artifactSchema) });
const workflowRunsPageSchema = object({ workflow_runs: array(workflowRunSchema) });
const gitRefSchema = object({ ref: string(), object: object({ sha: string(), type: string() }) });
const repositorySchema = object({ default_branch: string() });
const gitCommitSchema = object({ sha: string(), tree: object({ sha: string() }), html_url: optional(string()) });
const gitObjectSchema = object({ sha: string() });
const gitTreeSchema = object({
  truncated: optional(boolean()),
  tree: array(object({ path: string(), mode: string(), type: string(), sha: string() })),
});
const workflowJobsPageSchema = object({ jobs: array(workflowJobSchema) });

/** A pull request, trimmed to the fields forge-core reads. */
export type PullRequest = Infer<typeof pullRequestSchema>;
/** One changed file in a pull request. `patch` is missing for binary or very large diffs. */
export type PullRequestFile = Infer<typeof pullRequestFileSchema>;
/** A pull request as the list endpoint returns it, trimmed to the fields products read. Text fields are untrusted. */
export type PullRequestListItem = Infer<typeof pullRequestListItemSchema>;

/** An issue, or the issue side of a pull request (`isPullRequest`). Title and body are untrusted text. */
export interface Issue {
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  /** `open` or `closed`. */
  readonly state: string;
  readonly url: string;
  readonly user: { readonly login: string; readonly type: string } | null;
  readonly authorAssociation: string | null;
  readonly labels: readonly string[];
  /** True when the number is a pull request: GitHub serves pull requests as issues too. */
  readonly isPullRequest: boolean;
}

/** A file read by {@link GitHubRest.getContent}. */
export interface FileContent {
  /** The path GitHub reports, `/`-separated: a symlink's target when GitHub followed one. */
  readonly path: string;
  /** The blob SHA. */
  readonly sha: string;
  /** Size in bytes; equal to `bytes.length`. */
  readonly size: number;
  /** The decoded file. */
  readonly bytes: Uint8Array;
  /** The file decoded as UTF-8, invalid bytes as U+FFFD. Untrusted text. */
  readonly text: string;
}

/** Options for {@link GitHubRest.listPullRequests}. */
export interface ListPullRequestsOptions {
  /** Defaults to `open`. */
  readonly state?: 'open' | 'closed' | 'all';
  /** Only pull requests into this branch. */
  readonly base?: string;
  /** Defaults to `created`. */
  readonly sort?: 'created' | 'updated' | 'popularity' | 'long-running';
  /** Defaults to `desc`. */
  readonly direction?: 'asc' | 'desc';
  /** Most pull requests to return; pagination stops once this many are read. A positive integer. */
  readonly limit: number;
}

/** Input for {@link GitHubRest.createIssue}. Text is sent as given. */
export interface CreateIssueInput {
  readonly title: string;
  readonly body: string;
  /** Label names to set on the new issue. */
  readonly labels?: readonly string[];
}

/**
 * What {@link GitHubRest.removeLabel} did: `removed` is false when GitHub said the label was not
 * on the issue. It is a hint: a DELETE retried after a 5xx can report false for a label the
 * first attempt did remove.
 */
export interface RemoveLabelResult {
  readonly removed: boolean;
}

/** Options for {@link GitHubRest.getContent}. */
export interface GetContentOptions {
  /** Branch, tag or commit SHA to read from. Defaults to the default branch. */
  readonly gitRef?: string;
  /** Largest file accepted, in bytes. A positive integer; defaults to {@link DEFAULT_CONTENT_MAX_BYTES}. */
  readonly maxBytes?: number;
}

/** Cap on a file read by {@link GitHubRest.getContent} when `maxBytes` is left out: 1 MiB. */
export const DEFAULT_CONTENT_MAX_BYTES = 1024 * 1024;

/** A comment on an issue or pull request conversation. `user` is null for deleted accounts. */
export type IssueComment = Infer<typeof issueCommentSchema>;
/** A submitted or pending pull request review. */
export type PullRequestReview = Infer<typeof reviewSchema>;
/** A check run, trimmed to the fields forge-core reads. */
export type CheckRun = Infer<typeof checkRunSchema>;
/** A GitHub Actions workflow run, trimmed to the fields forge-core reads. `status` is `queued`, `in_progress`, `completed` and so on. */
export type WorkflowRun = Infer<typeof workflowRunSchema>;
/** One job of a workflow run, with its steps. */
export type WorkflowJob = Infer<typeof workflowJobSchema>;

/** An artifact a workflow run uploaded. `name` is untrusted text from the workflow. */
export type RunArtifactInfo = Infer<typeof artifactSchema>;

/** Options for {@link GitHubRest.downloadArtifact}. */
export interface DownloadArtifactOptions {
  /** Most bytes of the zip to read. A positive integer; defaults to {@link DEFAULT_ARTIFACT_MAX_BYTES}. */
  readonly maxBytes?: number;
}

/** A workflow file name in `.github/workflows` (such as `repro.yml`) or the workflow's numeric id. */
export type WorkflowId = string | number;

/** Filters for {@link GitHubRest.listWorkflowRuns}. */
export interface ListWorkflowRunsOptions {
  /** Only runs started by this event, such as `workflow_dispatch`. */
  readonly event?: string;
  /** Only runs created at or after this time (epoch ms or a `Date`, 1970 to the end of 9999), compared to the second. */
  readonly createdAfter?: number | Date;
}

/** One inline comment in a review. `line` is a line number in the file, not a diff position. */
export interface ReviewComment {
  readonly path: string;
  readonly line: number;
  readonly side?: 'LEFT' | 'RIGHT';
  /** First line of a multi-line comment; must be before `line`. */
  readonly startLine?: number;
  readonly body: string;
}

/** Input for {@link GitHubRest.createReview}. Leave `event` unset to create a pending review. */
export interface CreateReviewInput {
  readonly body?: string;
  readonly event?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
  /** Review this commit instead of the PR head. */
  readonly commitId?: string;
  readonly comments?: readonly ReviewComment[];
}

/** Identifies a repository. */
export interface RepoRef {
  readonly owner: string;
  readonly repo: string;
}

/** Supplies a token per request, so a refreshed installation token is picked up. */
export type TokenSource = () => Promise<string>;

/** Options for {@link createGitHubRest}. */
export interface GitHubRestOptions extends BackoffOptions {
  readonly http: HttpClient;
  /** A token string, or a function returning the current one. */
  readonly token: string | TokenSource;
  /** API root. Defaults to `https://api.github.com`; set it for GitHub Enterprise Server. */
  readonly baseUrl?: string;
  /** Defaults to `forge-core`. GitHub rejects requests without a user agent. */
  readonly userAgent?: string;
  /** Time source for rate-limit resets and retry waits. Defaults to the system clock. */
  readonly clock?: Clock;
  /** Attempts per request, including the first. Defaults to 3. */
  readonly maxAttempts?: number;
  /** Longest rate-limit wait honoured before giving up. Defaults to 60 000 ms. */
  readonly maxRetryAfterMs?: number;
  /** Most pages one list call follows. Defaults to 30 (GitHub stops PR files at 3,000). */
  readonly maxPages?: number;
}

/** The GitHub REST calls the products need. Every call returns a `Result`. */
export interface GitHubRest {
  /** Reads one pull request; a missing one is `NOT_FOUND`. */
  getPullRequest(ref: RepoRef, number: number): Promise<Result<PullRequest, ForgeError>>;
  /** Pull requests of a repository, following `Link` pagination until `limit` are read. */
  listPullRequests(ref: RepoRef, options: ListPullRequestsOptions): Promise<Result<PullRequestListItem[], ForgeError>>;
  /** Reads an issue (or a pull request's issue side); a missing one is `NOT_FOUND`. */
  getIssue(ref: RepoRef, number: number): Promise<Result<Issue, ForgeError>>;
  /**
   * Reads one file. `path` is untrusted: it must be relative, `/`-separated, with no `..`,
   * `.` or empty segment, backslash or control character (`INVALID_INPUT`). A missing file
   * is `NOT_FOUND`; a directory, submodule or symlink GitHub answers as such is `INVALID_INPUT`
   * with `details.type`; a file over `maxBytes` (or one GitHub will not inline) is
   * `BUDGET_EXCEEDED`. GitHub resolves a symlink to a regular file in the same repository and
   * returns that file, so the result's `path` can differ from `path`: compare them when a
   * symlink must not be read.
   */
  getContent(ref: RepoRef, path: string, options?: GetContentOptions): Promise<Result<FileContent, ForgeError>>;
  /** All changed files, following `Link` pagination 100 files at a time. */
  listPullRequestFiles(ref: RepoRef, number: number): Promise<Result<PullRequestFile[], ForgeError>>;
  /** All comments on an issue or PR conversation, oldest first, following `Link` pagination. */
  listIssueComments(ref: RepoRef, issueNumber: number): Promise<Result<IssueComment[], ForgeError>>;
  /** Posts a comment on an issue or PR. */
  createIssueComment(ref: RepoRef, issueNumber: number, body: string): Promise<Result<IssueComment, ForgeError>>;
  /** Replaces the body of an issue or PR comment. */
  updateIssueComment(ref: RepoRef, commentId: number, body: string): Promise<Result<IssueComment, ForgeError>>;
  /** Deletes an issue or PR comment. */
  deleteIssueComment(ref: RepoRef, commentId: number): Promise<Result<void, ForgeError>>;
  /** Creates a pull request review, optionally with inline comments; see {@link CreateReviewInput}. */
  createReview(ref: RepoRef, number: number, input: CreateReviewInput): Promise<Result<PullRequestReview, ForgeError>>;
  /** Adds labels to an issue or PR and returns every label it now has. */
  addLabels(ref: RepoRef, issueNumber: number, labels: readonly string[]): Promise<Result<string[], ForgeError>>;
  /**
   * Removes one label from an issue or PR. The name is percent-encoded as one path segment;
   * an empty, blank, `.` or `..` name is `INVALID_INPUT`, so a name can never turn the call
   * into a request on the labels collection. A label that is not on the issue is a success
   * with `removed: false`; a missing issue is still `NOT_FOUND`.
   */
  removeLabel(ref: RepoRef, issueNumber: number, name: string): Promise<Result<RemoveLabelResult, ForgeError>>;
  /**
   * Creates an issue. Like other `POST`s it is retried only after `RATE_LIMITED`, never after
   * a 5xx or timeout, since the issue may already exist. A blank title or a non-string body
   * is `INVALID_INPUT`.
   */
  createIssue(ref: RepoRef, input: CreateIssueInput): Promise<Result<Issue, ForgeError>>;
  /**
   * Creates a check run. Annotations beyond the first 50 are added by follow-up
   * updates, 50 at a time. If one of those fails, the error's `details` hold
   * the `checkRunId` and how many annotations were `annotationsSent`.
   */
  createCheckRun(ref: RepoRef, input: CreateCheckRunInput): Promise<Result<CheckRun, ForgeError>>;
  /** Updates a check run; annotations are appended to its existing ones, 50 per request, as in `createCheckRun`. */
  updateCheckRun(ref: RepoRef, checkRunId: number, input: UpdateCheckRunInput): Promise<Result<CheckRun, ForgeError>>;
  /**
   * Starts a `workflow_dispatch` run of a workflow on a branch, tag or ref. At most
   * {@link MAX_DISPATCH_INPUTS} inputs, all strings, with the inputs object at most
   * {@link MAX_DISPATCH_INPUTS_CHARS} characters as JSON. Only `RATE_LIMITED` is
   * retried: after a 5xx or timeout the run may have started, and a retry could start two.
   * GitHub does not return the run; find it with {@link GitHubRest.listWorkflowRuns}.
   */
  dispatchWorkflow(
    ref: RepoRef,
    workflow: WorkflowId,
    gitRef: string,
    inputs?: Readonly<Record<string, string>>,
  ): Promise<Result<void, ForgeError>>;
  /**
   * Runs of one workflow, newest first, following `Link` pagination 100 runs at a time.
   * Pass a recent `createdAfter` to find a fresh run: without it, a workflow with more than
   * `maxPages` × 100 runs is `UPSTREAM` (too many pages) rather than a list, and with filters
   * GitHub itself returns at most 1,000 runs per search, leaving older matches out.
   */
  listWorkflowRuns(ref: RepoRef, workflow: WorkflowId, options?: ListWorkflowRunsOptions): Promise<Result<WorkflowRun[], ForgeError>>;
  /** Reads one workflow run by id, whatever workflow it belongs to; an unknown id is `NOT_FOUND`. */
  getWorkflowRun(ref: RepoRef, runId: number): Promise<Result<WorkflowRun, ForgeError>>;
  /** Jobs of a run's latest attempt, with their steps, following `Link` pagination. */
  listRunJobs(ref: RepoRef, runId: number): Promise<Result<WorkflowJob[], ForgeError>>;
  /** Artifacts a workflow run uploaded, following `Link` pagination; expired ones are listed with `expired: true`. */
  listRunArtifacts(ref: RepoRef, runId: number): Promise<Result<RunArtifactInfo[], ForgeError>>;
  /**
   * Downloads an artifact's zip. GitHub answers with a redirect to a signed URL on another
   * origin; that URL must be `https` and is fetched once, without the token, and a further
   * redirect is refused (`UPSTREAM`). A zip over `maxBytes` is `UPSTREAM` with
   * `details.limit`; an expired artifact (410) is `NOT_FOUND`. The signed URL's query is never
   * put in a message.
   */
  downloadArtifact(ref: RepoRef, artifactId: number, options?: DownloadArtifactOptions): Promise<Result<Uint8Array, ForgeError>>;
  /**
   * Reads one reference, named relative to `refs/` (`heads/main`, `tags/v1.0.0`). A missing
   * one is `NOT_FOUND`; GitHub's prefix matching is not used, so only an exact name matches.
   */
  getRef(ref: RepoRef, name: string): Promise<Result<GitRef, ForgeError>>;
  /**
   * Creates a branch or tag reference pointing at `sha`. A reference that already exists is
   * `CONFLICT` (`details.reason: 'exists'`). Retried only after `RATE_LIMITED`.
   */
  createRef(ref: RepoRef, input: CreateRefInput): Promise<Result<GitRef, ForgeError>>;
  /**
   * Writes `files` as one commit on top of `expectedHeadSha` through the Git data API (a blob
   * per written file, a tree on the head's tree, a commit) and moves `branch` to it with a
   * non-forced update. A branch that no longer points at `expectedHeadSha` when it is read, or
   * that gained commits before the update, is `CONFLICT` (`details.reason: 'head-moved'`) and the
   * branch is left as it is. GitHub's REST API has no compare-and-swap for refs, so a branch reset
   * to an ancestor of `expectedHeadSha` between the read and the update is fast-forwarded, not
   * reported. After a timeout or 5xx on the update the branch is read back, and success is
   * reported if it points at the new commit.
   * The repository's default branch is refused (`INVALID_INPUT`, `details.reason:
   * 'default-branch'`) unless `allowDefaultBranch` is set. Paths are untrusted and checked
   * before anything is sent, and each path is looked up in the base tree first: a file written
   * without `mode` keeps the mode it has, a directory, submodule, path under a file or symbolic
   * link (without `mode`) is refused (`INVALID_INPUT`, `details.reason: 'not-a-file'`), and
   * deleting a file that is not there is skipped. No write is retried after a 5xx or timeout, only after
   * `RATE_LIMITED`; a failure names the step in `details.stage`, and objects already made are
   * left unreferenced. When the files already match the head nothing is written.
   */
  createCommit(ref: RepoRef, input: CreateCommitInput): Promise<Result<CommitResult, ForgeError>>;
  /**
   * Opens a pull request from `head` (a branch, or `owner:branch`) into `base`. An open pull
   * request for the same head and base is `CONFLICT` (`details.reason: 'exists'`). Retried
   * only after `RATE_LIMITED`, so it is never opened twice.
   */
  createPullRequest(ref: RepoRef, input: CreatePullRequestInput): Promise<Result<PullRequest, ForgeError>>;
}

/** Cap on an artifact zip's size when {@link DownloadArtifactOptions.maxBytes} is left out: 64 MiB. */
export const DEFAULT_ARTIFACT_MAX_BYTES = 64 * 1024 * 1024;

/** Most inputs a `workflow_dispatch` accepts (GitHub's limit). */
export const MAX_DISPATCH_INPUTS = 25;
/**
 * Longest `workflow_dispatch` inputs payload GitHub accepts: the whole `inputs` object as
 * JSON, in characters, with names, quotes and escapes counted. One value alone is therefore
 * a few characters shorter at most (65,527 for an input named `a`).
 */
export const MAX_DISPATCH_INPUTS_CHARS = 65_535;

const DEFAULT_BASE_URL = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const MAX_GITHUB_MESSAGE = 200;
const SECONDARY_LIMIT_WAIT_MS = 60_000;
const WORKFLOW_FILE = /^[A-Za-z0-9_.-]{1,255}\.ya?ml$/;
const INPUT_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/;
const EVENT_NAME = /^[a-z_]{1,64}$/;
// 9999-12-31T23:59:59.999Z, the last time toISOString() writes with a four-digit year.
const LAST_FOUR_DIGIT_YEAR_MS = 253_402_300_799_999;
// Characters git refuses in ref names, plus whitespace and controls.
const BAD_REF = /[\s\u0000-\u001f\u007f~^:?*[\\]/;

/**
 * Creates a GitHub REST client over an {@link HttpClient}.
 *
 * Failures map to `ForgeError` codes: 401 and 403 to `UNAUTHORIZED`, 404 and
 * 3xx (redirects are not followed; GitHub sends 301 for a renamed repository) to
 * `NOT_FOUND` (as is 410 Gone), 429 and rate-limited 403s to `RATE_LIMITED` (with `retryAfterMs`
 * from `retry-after` or `x-ratelimit-reset`), other 4xx to `INVALID_INPUT`, and
 * 5xx, transport and malformed responses to `UPSTREAM`. A token source that
 * rejects with a `ForgeError` gives that error without a retry (the source has
 * its own retry policy); any other exception is a retryable `UPSTREAM`. Reads and updates retry
 * every retryable error; `POST`s retry only `RATE_LIMITED`, which GitHub rejects
 * before acting, so a comment is never posted twice; a `PATCH` that adds check run
 * annotations is treated the same way, since GitHub appends them. Pagination links that point
 * at another origin are refused so the token cannot leak.
 */
export function createGitHubRest(options: GitHubRestOptions): GitHubRest {
  const base = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
  const root = base.href.replace(/\/+$/, '');
  const clock = options.clock ?? systemClock;
  const maxPages = options.maxPages ?? 30;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new RangeError(`maxPages must be a positive integer, got ${maxPages}`);
  }
  const token = options.token;
  const tokenSource: TokenSource = typeof token === 'string' ? () => Promise.resolve(token) : token;
  const { baseDelayMs, maxDelayMs, random, maxAttempts, maxRetryAfterMs } = options;
  const retryOptions = {
    clock,
    ...(baseDelayMs === undefined ? {} : { baseDelayMs }),
    ...(maxDelayMs === undefined ? {} : { maxDelayMs }),
    ...(random === undefined ? {} : { random }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(maxRetryAfterMs === undefined ? {} : { maxRetryAfterMs }),
  };

  async function send(
    method: HttpMethod,
    url: string,
    body?: unknown,
    idempotent = method !== 'POST',
    acceptRedirect = false,
  ): Promise<Result<HttpResponse, ForgeError>> {
    const where = describeTarget({ method, url });
    // A ForgeError the token source rejected with is final: the source has its own retry
    // policy (the installation-token cache retries), and retrying it here would multiply that.
    let sourceFailure: ForgeError | undefined;
    return retry(
      async () => {
        const token = await readToken(tokenSource, where);
        if (!token.ok) {
          if (token.final === true) sourceFailure = token.error;
          return token;
        }
        const headers: Record<string, string> = {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token.value}`,
          'user-agent': options.userAgent ?? 'forge-core',
          'x-github-api-version': API_VERSION,
        };
        if (body !== undefined) headers['content-type'] = 'application/json';
        const sent = await options.http.request({
          method,
          url,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (!sent.ok) return sent;
        const response = sent.value;
        const success = response.status >= 200 && response.status < 300;
        const redirect = acceptRedirect && (response.status === 302 || response.status === 303 || response.status === 307);
        return success || redirect ? ok(response) : err(errorFromResponse(response, where, clock.now()));
      },
      {
        ...retryOptions,
        shouldRetry: (error) =>
          error !== sourceFailure && (idempotent ? error.retryable : error.code === 'RATE_LIMITED'),
      },
    );
  }

  async function call<T>(
    method: HttpMethod,
    path: string,
    schema: Schema<T>,
    body?: unknown,
    idempotent?: boolean,
  ): Promise<Result<T, ForgeError>> {
    const url = root + path;
    const response = await send(method, url, body, idempotent);
    return response.ok ? decode(response.value, schema, describeTarget({ method, url })) : response;
  }

  /** Follows `Link` pagination; `items` picks the list out of a page (GitHub wraps some lists in an object). */
  async function paginate<P, T>(
    path: string,
    pageSchema: Schema<P>,
    items: (page: P) => readonly T[],
    query = '',
    limit = Number.POSITIVE_INFINITY,
  ): Promise<Result<T[], ForgeError>> {
    const all: T[] = [];
    const perPage = Math.min(100, limit);
    let url: string | undefined = `${root}${path}?per_page=${perPage}${query === '' ? '' : `&${query}`}`;
    for (let page = 1; url !== undefined && all.length < limit; page++) {
      if (page > maxPages) {
        return err(new ForgeError('UPSTREAM', `${describeTarget({ method: 'GET', url })}: more than ${maxPages} pages`));
      }
      const response = await send('GET', url);
      if (!response.ok) return response;
      const decoded = decode(response.value, pageSchema, describeTarget({ method: 'GET', url }));
      if (!decoded.ok) return decoded;
      all.push(...items(decoded.value));
      const link = parseLinkHeader(response.value.headers['link'] ?? '')['next'];
      // RFC 8288 allows a relative target; resolve it against the page it came from.
      const next: string | undefined = link === undefined ? undefined : resolveUrl(link, url);
      if (link !== undefined && (next === undefined || new URL(next).origin !== base.origin)) {
        return err(new ForgeError('UPSTREAM', 'refusing to follow a pagination link to another origin'));
      }
      url = next;
    }
    return ok(all.length > limit ? all.slice(0, limit) : all);
  }

  /** Sends the first check run request, then each further annotation batch as a PATCH that is not blindly retried. */
  async function writeCheckRun(
    ref: RepoRef,
    id: number | undefined,
    input: CreateCheckRunInput | UpdateCheckRunInput,
  ): Promise<Result<CheckRun, ForgeError>> {
    const repo = id === undefined ? repoBase(ref) : repoPath(ref, 'check-runs', id);
    if (!repo.ok) return repo;
    const payloads = checkRunPayloads(input);
    if (!payloads.ok) return payloads;
    const { first, more } = payloads.value;
    const collection = id === undefined ? `${repo.value}/check-runs` : repo.value.replace(/\/\d+$/, '');
    let result =
      id === undefined
        ? await call('POST', collection, checkRunSchema, first)
        : await call('PATCH', repo.value, checkRunSchema, first, annotationCount(first) === 0);
    let sent = annotationCount(first);
    for (const batch of more) {
      if (!result.ok) break;
      const runId: number = result.value.id;
      result = await call('PATCH', `${collection}/${runId}`, checkRunSchema, batch, false);
      if (!result.ok) {
        const { code, message, retryAfterMs } = result.error;
        const details = { ...result.error.details, checkRunId: runId, annotationsSent: sent };
        return err(new ForgeError(code, message, { details, cause: result.error, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }));
      }
      sent += annotationCount(batch);
    }
    return result;
  }

  async function readRef(base: string, name: string): Promise<Result<GitRef, ForgeError>> {
    const found = await call('GET', `${base}/git/ref/${encodeRefPath(name)}`, gitRefSchema);
    if (!found.ok) return found;
    // GET git/ref/<name> answers an exact match only, but check: a prefix match must never stand in.
    if (found.value.ref !== `refs/${name}`) return err(new ForgeError('NOT_FOUND', `no reference refs/${name}`, { details: { ref: name } }));
    return ok({ name, sha: found.value.object.sha, type: found.value.object.type });
  }

  async function commitFiles(ref: RepoRef, input: CreateCommitInput): Promise<Result<CommitResult, ForgeError>> {
    const base = repoBase(ref);
    if (!base.ok) return base;
    if (typeof input !== 'object' || input === null) return invalid('input', 'input must be an object');
    const { branch, message, expectedHeadSha, allowDefaultBranch = false } = input;
    if (!isBranchName(branch)) return invalid('branch', 'branch must be a valid branch name without refs/heads/');
    if (typeof message !== 'string' || message.trim() === '') return invalid('message', 'message must be a non-blank string');
    if (!isObjectId(expectedHeadSha)) return invalid('expectedHeadSha', 'expectedHeadSha must be a full lower-case commit SHA');
    if (typeof allowDefaultBranch !== 'boolean') return invalid('allowDefaultBranch', 'allowDefaultBranch must be a boolean');
    const files = checkCommitFiles(input.files);
    if (!files.ok) return files;

    const repository = await call('GET', base.value, repositorySchema);
    if (!repository.ok) return atStage(repository.error, 'repository');
    if (repository.value.default_branch === branch && !allowDefaultBranch) {
      return invalid('branch', `refusing to write the default branch ${branch} without allowDefaultBranch`, { reason: 'default-branch' });
    }
    const head = await readRef(base.value, `heads/${branch}`);
    if (!head.ok) return atStage(head.error, 'ref');
    if (head.value.sha !== expectedHeadSha) return headMoved(branch, expectedHeadSha, head.value.sha);
    const parent = await call('GET', `${base.value}/git/commits/${expectedHeadSha}`, gitCommitSchema);
    if (!parent.ok) return atStage(parent.error, 'parent');
    const found = await readBaseEntries(base.value, parent.value.tree.sha, files.value.map((file) => file.path));
    if (!found.ok) return found;
    const planned = planEntries(files.value, found.value);
    if (!planned.ok) return planned;
    if (planned.value.length === 0) {
      return ok({ sha: expectedHeadSha, treeSha: parent.value.tree.sha, changed: false, url: parent.value.html_url ?? null });
    }

    const entries: Record<string, unknown>[] = [];
    for (const { file, mode } of planned.value) {
      let sha: string | null = null;
      if (file.base64 !== null) {
        const blob = await call('POST', `${base.value}/git/blobs`, gitObjectSchema, { content: file.base64, encoding: 'base64' });
        if (!blob.ok) return atStage(blob.error, 'blob', { path: file.path });
        sha = blob.value.sha;
      }
      entries.push({ path: file.path, mode, type: 'blob', sha });
    }
    const tree = await call('POST', `${base.value}/git/trees`, gitObjectSchema, { base_tree: parent.value.tree.sha, tree: entries });
    if (!tree.ok) return atStage(tree.error, 'tree');
    if (tree.value.sha === parent.value.tree.sha) {
      return ok({ sha: expectedHeadSha, treeSha: tree.value.sha, changed: false, url: parent.value.html_url ?? null });
    }
    const commit = await call('POST', `${base.value}/git/commits`, gitCommitSchema, { message, tree: tree.value.sha, parents: [expectedHeadSha] });
    if (!commit.ok) return atStage(commit.error, 'commit');
    // force: false makes GitHub refuse anything but a fast-forward, so a branch that moved meanwhile is kept.
    const moved = await call('PATCH', `${base.value}/git/refs/heads/${encodeRefPath(branch)}`, gitRefSchema, { sha: commit.value.sha, force: false }, false);
    if (!moved.ok) {
      if (moved.error.code === 'INVALID_INPUT' && /not a fast.forward/i.test(githubText(moved.error))) {
        return headMoved(branch, expectedHeadSha, undefined, moved.error);
      }
      // A timeout or 5xx may come after GitHub moved the branch; one read tells, without sending the PATCH again.
      const landed = moved.error.retryable && (await readRef(base.value, `heads/${branch}`));
      if (landed === false || !landed.ok || landed.value.sha !== commit.value.sha) {
        return atStage(moved.error, 'update-ref', { commitSha: commit.value.sha });
      }
    }
    return ok({ sha: commit.value.sha, treeSha: tree.value.sha, changed: true, url: commit.value.html_url ?? null });
  }

  /** Looks up each path in the base tree, one directory listing at a time (each listing is read once). */
  async function readBaseEntries(base: string, rootTree: string, paths: readonly string[]): Promise<Result<BaseEntry[], ForgeError>> {
    const listings = new Map<string, TreeListing>();
    const list = async (sha: string): Promise<Result<TreeListing, ForgeError>> => {
      const cached = listings.get(sha);
      if (cached !== undefined) return ok(cached);
      const read = await call('GET', `${base}/git/trees/${sha}`, gitTreeSchema);
      if (!read.ok) return atStage(read.error, 'base-tree');
      const listing = { truncated: read.value.truncated === true, entries: new Map(read.value.tree.map((item) => [item.path, item])) };
      listings.set(sha, listing);
      return ok(listing);
    };
    const found: BaseEntry[] = [];
    for (const path of paths) {
      const names = path.split('/');
      let treeSha = rootTree;
      let entry: BaseEntry = { kind: 'unknown' };
      for (const [depth, name] of names.entries()) {
        const listing = await list(treeSha);
        if (!listing.ok) return listing;
        const item = listing.value.entries.get(name);
        if (item === undefined) {
          entry = { kind: listing.value.truncated ? 'unknown' : 'missing' };
          break;
        }
        const last = depth === names.length - 1;
        if (!last && item.type !== 'tree') entry = { kind: 'blocked' };
        else if (!last && isObjectId(item.sha)) {
          treeSha = item.sha;
          continue;
        } else if (last) entry = baseEntry(item);
        break;
      }
      found.push(entry);
    }
    return ok(found);
  }

  return {
    async getPullRequest(ref, number) {
      const path = repoPath(ref, 'pulls', number);
      return path.ok ? call('GET', path.value, pullRequestSchema) : path;
    },
    async listPullRequests(ref, listOptions) {
      const base = repoBase(ref);
      if (!base.ok) return base;
      const query = pullsQuery(listOptions);
      if (!query.ok) return query;
      return paginate(`${base.value}/pulls`, array(pullRequestListItemSchema), (page) => page, query.value, listOptions.limit);
    },
    async getIssue(ref, number) {
      const path = repoPath(ref, 'issues', number);
      if (!path.ok) return path;
      const issue = await call('GET', path.value, issueSchema);
      return issue.ok ? ok(toIssue(issue.value)) : issue;
    },
    async getContent(ref, filePath, contentOptions = {}) {
      const base = repoBase(ref);
      if (!base.ok) return base;
      const maxBytes = contentOptions.maxBytes ?? DEFAULT_CONTENT_MAX_BYTES;
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return invalid('maxBytes', 'maxBytes must be a positive integer');
      const encoded = contentPath(filePath);
      if (!encoded.ok) return encoded;
      const query = new URLSearchParams();
      if (contentOptions.gitRef !== undefined) {
        if (!isRefName(contentOptions.gitRef)) return invalid('gitRef', 'gitRef must be a branch, tag, ref name or commit SHA');
        query.set('ref', contentOptions.gitRef);
      }
      const url = `${base.value}/contents/${encoded.value}${query.size === 0 ? '' : `?${query.toString()}`}`;
      const where = describeTarget({ method: 'GET', url: root + url });
      const response = await send('GET', root + url);
      if (!response.ok) return response;
      let json: unknown;
      try {
        json = JSON.parse(response.value.body);
      } catch (cause) {
        return err(new ForgeError('UPSTREAM', `${where}: response is not JSON`, { cause }));
      }
      if (Array.isArray(json)) return err(new ForgeError('INVALID_INPUT', `${where}: the path is a directory, not a file`, { details: { type: 'dir' } }));
      const parsed = parse(contentSchema, json, { maxIssues: 5 });
      if (!parsed.ok) return err(new ForgeError('UPSTREAM', `${where}: unexpected response shape`, { details: { issues: parsed.error } }));
      return decodeContent(parsed.value, maxBytes, where);
    },
    async listPullRequestFiles(ref, number) {
      const path = repoPath(ref, 'pulls', number);
      return path.ok ? paginate(`${path.value}/files`, array(pullRequestFileSchema), (page) => page) : path;
    },
    async listIssueComments(ref, issueNumber) {
      const path = repoPath(ref, 'issues', issueNumber);
      return path.ok ? paginate(`${path.value}/comments`, array(issueCommentSchema), (page) => page) : path;
    },
    async createIssueComment(ref, issueNumber, body) {
      const path = repoPath(ref, 'issues', issueNumber);
      return path.ok ? call('POST', `${path.value}/comments`, issueCommentSchema, { body }) : path;
    },
    async updateIssueComment(ref, commentId, body) {
      const path = repoPath(ref, 'issues/comments', commentId);
      return path.ok ? call('PATCH', path.value, issueCommentSchema, { body }) : path;
    },
    async deleteIssueComment(ref, commentId) {
      const path = repoPath(ref, 'issues/comments', commentId);
      if (!path.ok) return path;
      const deleted = await send('DELETE', root + path.value);
      return deleted.ok ? ok(undefined) : deleted;
    },
    async createReview(ref, number, input) {
      const path = repoPath(ref, 'pulls', number);
      if (!path.ok) return path;
      const payload = reviewPayload(input);
      return payload.ok ? call('POST', `${path.value}/reviews`, reviewSchema, payload.value) : payload;
    },
    async addLabels(ref, issueNumber, labels) {
      const path = repoPath(ref, 'issues', issueNumber);
      if (!path.ok) return path;
      if (labels.length === 0 || labels.some((label) => typeof label !== 'string' || label.trim() === '')) {
        return err(new ForgeError('INVALID_INPUT', 'labels must be a non-empty list of non-blank names'));
      }
      const added = await call('POST', `${path.value}/labels`, array(labelSchema), { labels });
      return added.ok ? ok(added.value.map((label) => label.name)) : added;
    },
    async removeLabel(ref, issueNumber, name) {
      const path = repoPath(ref, 'issues', issueNumber);
      if (!path.ok) return path;
      if (typeof name !== 'string' || name.trim() === '' || name === '.' || name === '..' || LONE_SURROGATE.test(name)) {
        return invalid('name', 'label name must be a non-blank, well-formed string other than "." and ".."');
      }
      const removed = await send('DELETE', `${root}${path.value}/labels/${encodeURIComponent(name)}`);
      if (removed.ok) return ok({ removed: true });
      // GitHub answers 404 "Label does not exist" when the label is not on the issue.
      const githubMessage = removed.error.details['githubMessage'];
      if (removed.error.code === 'NOT_FOUND' && typeof githubMessage === 'string' && /^label does not exist/i.test(githubMessage)) {
        return ok({ removed: false });
      }
      return removed;
    },
    async createIssue(ref, input) {
      const base = repoBase(ref);
      if (!base.ok) return base;
      if (typeof input.title !== 'string' || input.title.trim() === '') return invalid('title', 'title must be a non-blank string');
      if (typeof input.body !== 'string') return invalid('body', 'body must be a string');
      const labels = input.labels;
      if (labels !== undefined && (!Array.isArray(labels) || labels.some((label) => typeof label !== 'string' || label.trim() === ''))) {
        return invalid('labels', 'labels must be a list of non-blank names');
      }
      const created = await call('POST', `${base.value}/issues`, issueSchema, {
        title: input.title,
        body: input.body,
        ...(labels === undefined ? {} : { labels: [...labels] }),
      });
      return created.ok ? ok(toIssue(created.value)) : created;
    },
    createCheckRun: (ref, input) => writeCheckRun(ref, undefined, input),
    updateCheckRun: (ref, checkRunId, input) => writeCheckRun(ref, checkRunId, input),
    async dispatchWorkflow(ref, workflow, gitRef, inputs = {}) {
      const path = workflowPath(ref, workflow);
      if (!path.ok) return path;
      const payload = dispatchPayload(gitRef, inputs);
      if (!payload.ok) return payload;
      const sent = await send('POST', `${root}${path.value}/dispatches`, payload.value);
      return sent.ok ? ok(undefined) : sent;
    },
    async listWorkflowRuns(ref, workflow, options = {}) {
      const path = workflowPath(ref, workflow);
      if (!path.ok) return path;
      const query = runsQuery(options);
      if (!query.ok) return query;
      return paginate(`${path.value}/runs`, workflowRunsPageSchema, (page) => page.workflow_runs, query.value);
    },
    async getWorkflowRun(ref, runId) {
      const path = repoPath(ref, 'actions/runs', runId);
      return path.ok ? call('GET', path.value, workflowRunSchema) : path;
    },
    async listRunJobs(ref, runId) {
      const path = repoPath(ref, 'actions/runs', runId);
      return path.ok ? paginate(`${path.value}/jobs`, workflowJobsPageSchema, (page) => page.jobs) : path;
    },
    async listRunArtifacts(ref, runId) {
      const path = repoPath(ref, 'actions/runs', runId);
      return path.ok ? paginate(`${path.value}/artifacts`, artifactsPageSchema, (page) => page.artifacts) : path;
    },
    async downloadArtifact(ref, artifactId, downloadOptions = {}) {
      const maxBytes = downloadOptions.maxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES;
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return invalid('maxBytes', 'maxBytes must be a positive integer');
      const path = repoPath(ref, 'actions/artifacts', artifactId);
      if (!path.ok) return path;
      const url = `${root}${path.value}/zip`;
      const where = describeTarget({ method: 'GET', url });
      const answer = await send('GET', url, undefined, true, true);
      if (!answer.ok) return answer;
      if (answer.value.status >= 200 && answer.value.status < 300) {
        return err(new ForgeError('UPSTREAM', `${where}: expected a redirect to the artifact, got ${answer.value.status}`));
      }
      const target = signedUrl(answer.value.headers['location']);
      if (!target.ok) return err(new ForgeError('UPSTREAM', `${where}: ${target.error}`));
      return fetchSigned(options.http, target.value, maxBytes, options.userAgent ?? 'forge-core');
    },
    async getRef(ref, name) {
      const base = repoBase(ref);
      if (!base.ok) return base;
      const checked = refName(name);
      return checked.ok ? readRef(base.value, checked.value) : checked;
    },
    async createRef(ref, input) {
      const base = repoBase(ref);
      if (!base.ok) return base;
      if (typeof input !== 'object' || input === null) return invalid('input', 'input must be an object');
      const name = refName(input.name);
      if (!name.ok) return name;
      if (!isObjectId(input.sha)) return invalid('sha', 'sha must be a full lower-case object SHA');
      const created = await call('POST', `${base.value}/git/refs`, gitRefSchema, { ref: `refs/${name.value}`, sha: input.sha });
      if (!created.ok) {
        if (created.error.code === 'INVALID_INPUT' && /already exists/i.test(githubText(created.error))) return conflict(created.error, 'exists');
        return created;
      }
      return ok({ name: name.value, sha: created.value.object.sha, type: created.value.object.type });
    },
    createCommit: commitFiles,
    async createPullRequest(ref, input) {
      const base = repoBase(ref);
      if (!base.ok) return base;
      if (typeof input !== 'object' || input === null) return invalid('input', 'input must be an object');
      const { head, title, body, draft, maintainerCanModify } = input;
      if (!isPullHead(head)) return invalid('head', 'head must be a branch name or owner:branch');
      if (!isBranchName(input.base)) return invalid('base', 'base must be a branch name');
      if (typeof title !== 'string' || title.trim() === '') return invalid('title', 'title must be a non-blank string');
      if (typeof body !== 'string') return invalid('body', 'body must be a string');
      if (draft !== undefined && typeof draft !== 'boolean') return invalid('draft', 'draft must be a boolean');
      if (maintainerCanModify !== undefined && typeof maintainerCanModify !== 'boolean') {
        return invalid('maintainerCanModify', 'maintainerCanModify must be a boolean');
      }
      const created = await call('POST', `${base.value}/pulls`, pullRequestSchema, {
        head,
        base: input.base,
        title,
        body,
        ...(draft === undefined ? {} : { draft }),
        ...(maintainerCanModify === undefined ? {} : { maintainer_can_modify: maintainerCanModify }),
      });
      if (!created.ok && created.error.code === 'INVALID_INPUT' && /pull request already exists/i.test(githubText(created.error))) {
        return conflict(created.error, 'exists');
      }
      return created;
    },
  };
}

interface TreeListing {
  readonly truncated: boolean;
  readonly entries: ReadonlyMap<string, { readonly mode: string; readonly type: string; readonly sha: string }>;
}

/**
 * A commit path in the base tree: a regular file and its mode, a symbolic link, absent,
 * `blocked` (a directory or submodule, or under something that is not a directory), or
 * `unknown` when GitHub cut a listing short.
 */
type BaseEntry =
  | { readonly kind: 'file'; readonly mode: '100644' | '100755' }
  | { readonly kind: 'symlink' | 'missing' | 'blocked' | 'unknown' };

function baseEntry(item: { readonly mode: string; readonly type: string }): BaseEntry {
  if (item.type === 'blob' && (item.mode === '100644' || item.mode === '100755')) return { kind: 'file', mode: item.mode };
  if (item.type === 'blob' && item.mode === '120000') return { kind: 'symlink' };
  return { kind: 'blocked' };
}

/**
 * Decides each file's tree entry from what the base tree holds: a written file keeps an existing
 * file's mode unless one was given; a directory, submodule or path under a file is refused, and so
 * is overwriting a symbolic link without a `mode`; deleting a file that is not there is dropped.
 */
function planEntries(files: readonly CheckedFile[], found: readonly BaseEntry[]): Result<{ file: CheckedFile; mode: string }[], ForgeError> {
  const planned: { file: CheckedFile; mode: string }[] = [];
  for (const [index, file] of files.entries()) {
    const entry = found[index] ?? { kind: 'unknown' };
    const deleting = file.base64 === null;
    if (entry.kind === 'blocked' || (entry.kind === 'symlink' && !deleting && file.mode === undefined)) {
      const what = entry.kind === 'symlink' ? 'a symbolic link (pass a mode to replace it with a file)' : 'a directory or submodule, or inside a file';
      return invalid('files', `file ${index}: the path is ${what} in the base tree`, { index, reason: 'not-a-file' });
    }
    if (deleting && entry.kind === 'missing') continue;
    const existing = entry.kind === 'file' ? entry.mode : entry.kind === 'symlink' ? '120000' : '100644';
    planned.push({ file, mode: deleting ? existing : (file.mode ?? (entry.kind === 'file' ? entry.mode : '100644')) });
  }
  return ok(planned);
}

/** GitHub's message for an error, empty when there is none. */
function githubText(error: ForgeError): string {
  const text = error.details['githubMessage'];
  return typeof text === 'string' ? text : '';
}

/** The same failure as a `CONFLICT`, keeping GitHub's details. */
function conflict(error: ForgeError, reason: string, extra: Record<string, unknown> = {}): Err<ForgeError> {
  return err(new ForgeError('CONFLICT', error.message, { details: { ...error.details, reason, ...extra }, cause: error }));
}

function headMoved(branch: string, expected: string, actual: string | undefined, cause?: ForgeError): Err<ForgeError> {
  const details = { reason: 'head-moved', branch, expectedHeadSha: expected, ...(actual === undefined ? { stage: 'update-ref' } : { headSha: actual, stage: 'ref' }) };
  const message = `branch ${branch} no longer points at ${expected.slice(0, 12)}; nothing was written to it`;
  return err(new ForgeError('CONFLICT', message, { details, ...(cause === undefined ? {} : { cause }) }));
}

/** Adds the commit step that failed (and any extra context) to an error's details. */
function atStage(error: ForgeError, stage: string, extra: Record<string, unknown> = {}): Err<ForgeError> {
  const { code, message, retryAfterMs } = error;
  return err(new ForgeError(code, message, {
    details: { ...error.details, stage, ...extra },
    cause: error,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  }));
}

const PULL_STATES = new Set(['open', 'closed', 'all']);
const PULL_SORTS = new Set(['created', 'updated', 'popularity', 'long-running']);
const DIRECTIONS = new Set(['asc', 'desc']);
const BASE64 = /^[A-Za-z0-9+/=\r\n]*$/;
// Control characters (C0, DEL, C1).
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/;
/** An unpaired UTF-16 surrogate, which `encodeURIComponent` throws on. */
const LONE_SURROGATE = /\p{Surrogate}/u;
const MAX_CONTENT_PATH = 4096;

function isRefName(gitRef: unknown): gitRef is string {
  return typeof gitRef === 'string' && gitRef !== '' && gitRef.length <= 1024 && !gitRef.startsWith('-') && !BAD_REF.test(gitRef);
}

function pullsQuery(options: ListPullRequestsOptions): Result<string, ForgeError> {
  if (typeof options !== 'object' || options === null) return invalid('options', 'options must be an object with a limit');
  const { state = 'open', base, sort = 'created', direction = 'desc', limit } = options;
  if (!Number.isSafeInteger(limit) || limit < 1) return invalid('limit', 'limit must be a positive integer');
  if (!PULL_STATES.has(state)) return invalid('state', 'state must be open, closed or all');
  if (!PULL_SORTS.has(sort)) return invalid('sort', 'sort must be created, updated, popularity or long-running');
  if (!DIRECTIONS.has(direction)) return invalid('direction', 'direction must be asc or desc');
  const query = new URLSearchParams({ state, sort, direction });
  if (base !== undefined) {
    if (!isRefName(base)) return invalid('base', 'base must be a branch name');
    query.set('base', base);
  }
  return ok(query.toString());
}

/** Checks an untrusted repository path and percent-encodes each segment. */
function contentPath(filePath: unknown): Result<string, ForgeError> {
  const bad = (message: string) => invalid('path', message);
  if (typeof filePath !== 'string' || filePath === '') return bad('path must be a non-empty string');
  if (filePath.length > MAX_CONTENT_PATH) return bad(`path is longer than ${MAX_CONTENT_PATH} characters`);
  if (filePath.startsWith('/')) return bad('path must be relative, without a leading /');
  if (filePath.includes('\\') || CONTROL_CHAR.test(filePath)) return bad('path must not contain a backslash or control character');
  if (LONE_SURROGATE.test(filePath)) return bad('path must not contain an unpaired surrogate');
  const segments = filePath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return bad('path must not contain "..", "." or empty segments');
  }
  return ok(segments.map((segment) => encodeURIComponent(segment)).join('/'));
}

function decodeContent(entry: Infer<typeof contentSchema>, maxBytes: number, where: string): Result<FileContent, ForgeError> {
  if (entry.type !== 'file') {
    return err(new ForgeError('INVALID_INPUT', `${where}: the path is a ${entry.type === 'dir' ? 'directory' : entry.type}, not a file`, { details: { type: entry.type } }));
  }
  if (entry.size > maxBytes) {
    return err(new ForgeError('BUDGET_EXCEEDED', `${where}: file is ${entry.size} bytes, over the ${maxBytes} byte cap`, { details: { limit: 'maxBytes', size: entry.size, max: maxBytes } }));
  }
  // GitHub inlines files up to 1 MB; larger ones come with encoding "none" and no content.
  if (entry.encoding !== 'base64' || entry.content === undefined) {
    return err(new ForgeError('BUDGET_EXCEEDED', `${where}: GitHub did not inline the file (encoding ${String(entry.encoding).slice(0, 20)})`, { details: { limit: 'inline', size: entry.size } }));
  }
  if (!BASE64.test(entry.content)) return err(new ForgeError('UPSTREAM', `${where}: file content is not base64`));
  const bytes = new Uint8Array(Buffer.from(entry.content, 'base64'));
  if (bytes.byteLength !== entry.size) {
    return err(new ForgeError('UPSTREAM', `${where}: decoded ${bytes.byteLength} bytes, GitHub said ${entry.size}`));
  }
  return ok({ path: entry.path, sha: entry.sha, size: entry.size, bytes, text: new TextDecoder().decode(bytes) });
}

/** Checks the `location` of an artifact redirect: an absolute `https` URL without credentials. */
function signedUrl(location: string | undefined): Result<string, string> {
  if (location === undefined || location === '') return err('the redirect has no location');
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return err('the redirect location is not an absolute URL');
  }
  if (url.protocol !== 'https:') return err('refusing a redirect to a non-https URL');
  if (url.username !== '' || url.password !== '') return err('refusing a redirect URL with credentials');
  return ok(url.href);
}

/**
 * Fetches a signed artifact URL once, with no `authorization` header: the signature in the
 * URL is the credential, and the GitHub token must never reach another origin.
 */
async function fetchSigned(http: HttpClient, url: string, maxBytes: number, userAgent: string): Promise<Result<Uint8Array, ForgeError>> {
  const where = describeTarget({ method: 'GET', url });
  const sent = await http.request({ method: 'GET', url, headers: { 'user-agent': userAgent }, responseType: 'bytes', maxResponseBytes: maxBytes });
  if (!sent.ok) return sent;
  const { status, bytes } = sent.value;
  if (status >= 300 && status < 400) return err(new ForgeError('UPSTREAM', `${where} returned ${status}; a further redirect is not followed`));
  if (status === 404 || status === 410) return err(new ForgeError('NOT_FOUND', `${where} returned ${status}`, { details: { status } }));
  if (status < 200 || status >= 300) return err(new ForgeError('UPSTREAM', `${where} returned ${status}`, { details: { status } }));
  if (bytes === undefined) return err(new ForgeError('UPSTREAM', `${where}: the HTTP client returned no bytes`));
  if (bytes.byteLength > maxBytes) {
    return err(new ForgeError('UPSTREAM', `${where}: response body over ${maxBytes} bytes`, { details: { limit: 'maxResponseBytes' } }));
  }
  return ok(bytes);
}

function invalid(field: string, message: string, extra: Record<string, unknown> = {}): Err<ForgeError> {
  return err(new ForgeError('INVALID_INPUT', message, { details: { field, ...extra } }));
}

function workflowPath(ref: RepoRef, workflow: WorkflowId): Result<string, ForgeError> {
  const base = repoBase(ref);
  if (!base.ok) return base;
  const valid =
    typeof workflow === 'number' ? Number.isSafeInteger(workflow) && workflow >= 1 : typeof workflow === 'string' && WORKFLOW_FILE.test(workflow);
  if (!valid) return invalid('workflow', 'workflow must be a .yml or .yaml file name or a positive workflow id');
  return ok(`${base.value}/actions/workflows/${encodeURIComponent(String(workflow))}`);
}

function dispatchPayload(gitRef: string, inputs: Readonly<Record<string, string>>): Result<Record<string, unknown>, ForgeError> {
  if (typeof gitRef !== 'string' || gitRef === '' || gitRef.length > 1024 || gitRef.startsWith('-') || BAD_REF.test(gitRef)) {
    return invalid('gitRef', 'gitRef must be a branch, tag or ref name');
  }
  if (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs)) return invalid('inputs', 'inputs must be an object');
  const entries = Object.entries(inputs);
  if (entries.length > MAX_DISPATCH_INPUTS) {
    return invalid('inputs', `at most ${MAX_DISPATCH_INPUTS} inputs are allowed, got ${entries.length}`);
  }
  for (const [name, value] of entries) {
    if (!INPUT_NAME.test(name)) return invalid('inputs', 'input names must be letters, digits, - or _ and start with a letter or _');
    if (typeof value !== 'string') return invalid(`inputs.${name}`, `input ${name} must be a string`);
    if (value.length > MAX_DISPATCH_INPUTS_CHARS) {
      return invalid(`inputs.${name}`, `input ${name} is longer than ${MAX_DISPATCH_INPUTS_CHARS} characters`);
    }
  }
  const body = Object.fromEntries(entries);
  if (JSON.stringify(body).length > MAX_DISPATCH_INPUTS_CHARS) {
    return invalid('inputs', `inputs are longer than ${MAX_DISPATCH_INPUTS_CHARS} characters as JSON`);
  }
  return ok({ ref: gitRef, inputs: body });
}

function runsQuery(options: ListWorkflowRunsOptions): Result<string, ForgeError> {
  const query = new URLSearchParams();
  if (options.event !== undefined) {
    if (typeof options.event !== 'string' || !EVENT_NAME.test(options.event)) return invalid('event', 'event must be an event name such as workflow_dispatch');
    query.set('event', options.event);
  }
  if (options.createdAfter !== undefined) {
    const ms = options.createdAfter instanceof Date ? options.createdAfter.getTime() : options.createdAfter;
    // Outside 1970..9999 toISOString() gives an expanded year (+010000-…), not GitHub's date syntax.
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > LAST_FOUR_DIGIT_YEAR_MS) {
      return invalid('createdAfter', 'createdAfter must be a time from 1970 to the end of 9999');
    }
    // GitHub's search syntax; the time is cut to the second, so a run created in the same second is kept.
    query.set('created', `>=${new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')}`);
  }
  return ok(query.toString());
}

function annotationCount(body: Record<string, unknown>): number {
  const annotations = (body['output'] as { annotations?: unknown[] } | undefined)?.annotations;
  return annotations?.length ?? 0;
}

function toIssue(v: Infer<typeof issueSchema>): Issue {
  return {
    number: v.number,
    title: v.title,
    body: v.body ?? null,
    state: v.state,
    url: v.html_url,
    user: v.user,
    authorAssociation: v.author_association ?? null,
    labels: v.labels.map((label) => label.name),
    isPullRequest: v.pull_request !== undefined,
  };
}

function repoBase(ref: RepoRef): Result<string, ForgeError> {
  for (const [name, value] of [['owner', ref.owner], ['repo', ref.repo]] as const) {
    if (typeof value !== 'string' || !NAME.test(value) || value === '.' || value === '..') {
      return err(new ForgeError('INVALID_INPUT', `invalid ${name} name`, { details: { [name]: String(value).slice(0, 100) } }));
    }
  }
  return ok(`/repos/${ref.owner}/${ref.repo}`);
}

function repoPath(ref: RepoRef, collection: string, id: number): Result<string, ForgeError> {
  const base = repoBase(ref);
  if (!base.ok) return base;
  if (!Number.isSafeInteger(id) || id < 1) {
    return err(new ForgeError('INVALID_INPUT', `expected a positive integer id, got ${id}`));
  }
  return ok(`${base.value}/${collection}/${id}`);
}

function reviewPayload(input: CreateReviewInput): Result<Record<string, unknown>, ForgeError> {
  const comments = input.comments ?? [];
  for (const [i, c] of comments.entries()) {
    const startOk = c.startLine === undefined || (Number.isSafeInteger(c.startLine) && c.startLine >= 1 && c.startLine < c.line);
    if (c.path === '' || !Number.isSafeInteger(c.line) || c.line < 1 || !startOk) {
      return err(new ForgeError('INVALID_INPUT', `review comment ${i} needs a path, a positive line and a startLine before it`));
    }
  }
  return ok({
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(input.event === undefined ? {} : { event: input.event }),
    ...(input.commitId === undefined ? {} : { commit_id: input.commitId }),
    comments: comments.map((c) => ({
      path: c.path,
      line: c.line,
      side: c.side ?? 'RIGHT',
      body: c.body,
      ...(c.startLine === undefined ? {} : { start_line: c.startLine, start_side: c.side ?? 'RIGHT' }),
    })),
  });
}

function decode<T>(response: HttpResponse, schema: Schema<T>, where: string): Result<T, ForgeError> {
  let json: unknown;
  try {
    json = JSON.parse(response.body);
  } catch (cause) {
    return err(new ForgeError('UPSTREAM', `${where}: response is not JSON`, { cause }));
  }
  const parsed = parse(schema, json, { maxIssues: 5 });
  return parsed.ok
    ? parsed
    : err(new ForgeError('UPSTREAM', `${where}: unexpected response shape`, { details: { issues: parsed.error } }));
}

function resolveUrl(target: string, from: string): string | undefined {
  try {
    return new URL(target, from).href;
  } catch {
    return undefined;
  }
}

/**
 * Calls the token source. A rejection is an expected failure (for example the
 * installation-token endpoint is down), so it becomes a `Result`: a `ForgeError`
 * keeps its code and is marked `final` (not to be retried, as the source made
 * that decision), anything else is `UPSTREAM`. The cause is kept for logs but the
 * message never repeats it, in case it echoes a credential.
 */
async function readToken(
  source: TokenSource,
  where: string,
): Promise<Ok<string> | (Err<ForgeError> & { readonly final?: true })> {
  try {
    const token = await source();
    if (typeof token !== 'string' || token === '') {
      return err(new ForgeError('UNAUTHORIZED', `${where}: the token source returned no token`));
    }
    return ok(token);
  } catch (cause) {
    if (cause instanceof ForgeError) return { ...err(cause), final: true };
    return err(new ForgeError('UPSTREAM', `${where}: could not get a token`, { cause }));
  }
}

/**
 * Parses an RFC 8288 `Link` header into a map from `rel` to URL, as GitHub
 * sends it for pagination: `<https://…?page=2>; rel="next", <…>; rel="last"`.
 * Malformed parts are skipped.
 */
export function parseLinkHeader(header: string): Record<string, string> {
  const links = new Map<string, string>();
  // Scanning for <…> keeps commas inside a URL intact; the two classes are disjoint, so this is linear.
  for (const match of header.matchAll(/<([^>]*)>([^<]*)/g)) {
    const rel = /(?:^|;)\s*rel\s*=\s*"?([^";,]+)"?/i.exec(match[2] ?? '');
    if (rel?.[1] === undefined) continue;
    for (const name of rel[1].trim().split(/\s+/)) {
      // A rel of only white space (U+2029, say) trims to "", which names no relation.
      if (name !== '' && !links.has(name)) links.set(name, match[1] ?? '');
    }
  }
  // fromEntries defines own properties, so a rel of "__proto__" stays a plain key.
  return Object.fromEntries(links);
}

/**
 * Turns a non-2xx GitHub response into a `ForgeError`. `nowMs` is the current
 * time, used to turn `x-ratelimit-reset` (epoch seconds) into a wait. GitHub's
 * own error message is kept in `details.githubMessage`, shortened and stripped
 * of control characters, since it is untrusted text.
 */
export function errorFromResponse(response: HttpResponse, where: string, nowMs: number): ForgeError {
  const { status, headers } = response;
  const githubMessage = readGithubMessage(response.body);
  const details = {
    status,
    ...(headers['x-github-request-id'] === undefined ? {} : { requestId: headers['x-github-request-id'] }),
    ...(githubMessage === undefined ? {} : { githubMessage }),
  };
  const message = `${where} returned ${status}`;
  if (status >= 300 && status < 400) {
    // Redirects are not followed (see createFetchClient). GitHub answers 301 for a
    // renamed or transferred repository; retrying the same URL cannot help.
    const location = withoutQuery(headers['location']);
    return new ForgeError('NOT_FOUND', `${message} (moved; redirects are not followed)`, {
      details: { ...details, ...(location === undefined ? {} : { location }) },
    });
  }
  const rateLimited =
    status === 429 ||
    (status === 403 &&
      (headers['x-ratelimit-remaining'] === '0' || headers['retry-after'] !== undefined || /rate limit/i.test(githubMessage ?? '')));
  if (rateLimited) {
    const retryAfterMs = rateLimitWait(headers, nowMs);
    return new ForgeError('RATE_LIMITED', message, { details, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
  }
  if (status === 401 || status === 403) return new ForgeError('UNAUTHORIZED', message, { details });
  // 410 Gone: GitHub's answer for an expired artifact or a deleted resource.
  if (status === 404 || status === 410) return new ForgeError('NOT_FOUND', message, { details });
  if (status >= 400 && status < 500) return new ForgeError('INVALID_INPUT', message, { details });
  return new ForgeError('UPSTREAM', message, { details });
}

function rateLimitWait(headers: Readonly<Record<string, string>>, nowMs: number): number | undefined {
  const retryAfter = headers['retry-after']?.trim();
  if (retryAfter !== undefined && retryAfter !== '') {
    if (/^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  }
  const reset = headers['x-ratelimit-reset']?.trim();
  if (headers['x-ratelimit-remaining'] === '0' && reset !== undefined && /^\d+$/.test(reset)) {
    return Math.max(0, Number(reset) * 1000 - nowMs);
  }
  // GitHub's guidance for a secondary limit without headers: wait at least a minute.
  return SECONDARY_LIMIT_WAIT_MS;
}

/** Origin and path of an absolute URL, capped, for logs; `undefined` when it is missing or relative. */
function withoutQuery(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`.slice(0, MAX_GITHUB_MESSAGE);
  } catch {
    return undefined;
  }
}

function readGithubMessage(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    const record = typeof parsed === 'object' && parsed !== null ? (parsed as { message?: unknown; errors?: unknown }) : {};
    if (typeof record.message !== 'string') return undefined;
    let message: string = record.message;
    // A 422 "Validation Failed" says what failed only in errors[].message.
    if (Array.isArray(record.errors)) {
      const reasons = record.errors.slice(0, 5).flatMap((item: unknown) => {
        const text = typeof item === 'object' && item !== null ? (item as { message?: unknown }).message : undefined;
        return typeof text === 'string' && text !== '' ? [text] : [];
      });
      if (reasons.length > 0) message = `${message}: ${reasons.join('; ')}`;
    }
    return message.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, MAX_GITHUB_MESSAGE);
  } catch {
    return undefined;
  }
}
