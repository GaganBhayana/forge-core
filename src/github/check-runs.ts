import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';

/** GitHub accepts at most this many annotations per create or update request. */
export const MAX_ANNOTATIONS_PER_REQUEST = 50;
/**
 * GitHub's limit for a check run summary, text, annotation message or raw details, counted
 * in UTF-8 bytes. The docs give 65,535 characters for summary and text and 64 KB for
 * annotations, and the summary has been seen enforced in bytes, so bytes fit every reading.
 */
export const MAX_CHECK_OUTPUT_BYTES = 65_535;

/** A check run's lifecycle state. */
export type CheckRunStatus = 'queued' | 'in_progress' | 'completed';
/** How a completed check run ended. (`stale` is left out: only GitHub can set it.) */
export type CheckRunConclusion = 'action_required' | 'cancelled' | 'failure' | 'neutral' | 'success' | 'skipped' | 'timed_out';

/** A note pinned to lines of a file. Columns are only allowed when the annotation covers one line. */
export interface CheckRunAnnotation {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly level: 'notice' | 'warning' | 'failure';
  readonly message: string;
  readonly title?: string;
  readonly rawDetails?: string;
}

/** The report shown on a check run's page. Any number of annotations; they are sent 50 at a time. */
export interface CheckRunOutput {
  readonly title: string;
  readonly summary: string;
  readonly text?: string;
  readonly annotations?: readonly CheckRunAnnotation[];
}

/**
 * Fields shared by creating and updating a check run. A `conclusion` needs `status` `completed`
 * or unset, and `status` `completed` or a `completedAt` needs a `conclusion`.
 */
export interface CheckRunFields {
  readonly status?: CheckRunStatus;
  readonly conclusion?: CheckRunConclusion;
  /** Where "Details" links to. GitHub requires it when the conclusion is `action_required`. */
  readonly detailsUrl?: string;
  readonly externalId?: string;
  /** ISO 8601 timestamps. */
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly output?: CheckRunOutput;
}

/** Input for {@link GitHubRest.createCheckRun}. */
export interface CreateCheckRunInput extends CheckRunFields {
  readonly name: string;
  /** Full 40-character commit SHA the check run reports on. */
  readonly headSha: string;
}

/** Input for {@link GitHubRest.updateCheckRun}. Leave fields unset to keep them. */
export interface UpdateCheckRunInput extends CheckRunFields {
  readonly name?: string;
}

/** Request bodies for one create or update: the first carries the run fields, the rest add annotations 50 at a time. */
export interface CheckRunPayloads {
  readonly first: Record<string, unknown>;
  readonly more: readonly Record<string, unknown>[];
}

const STATUSES = new Set<string>(['queued', 'in_progress', 'completed']);
const CONCLUSIONS = new Set<string>(['action_required', 'cancelled', 'failure', 'neutral', 'success', 'skipped', 'timed_out']);
const LEVELS = new Set<string>(['notice', 'warning', 'failure']);
const SHA = /^[0-9a-f]{40}$/i;

/** Validates a create or update input and splits it into GitHub request bodies. Bad input is an `INVALID_INPUT` result. */
export function checkRunPayloads(input: CreateCheckRunInput | UpdateCheckRunInput): Result<CheckRunPayloads, ForgeError> {
  const problem = findProblem(input);
  if (problem !== undefined) return err(new ForgeError('INVALID_INPUT', `check run: ${problem}`));
  const fields: Record<string, unknown> = {};
  const set = (key: string, value: unknown) => {
    if (value !== undefined) fields[key] = value;
  };
  set('name', input.name);
  set('head_sha', 'headSha' in input ? input.headSha : undefined);
  set('status', input.status);
  set('conclusion', input.conclusion);
  set('details_url', input.detailsUrl);
  set('external_id', input.externalId);
  set('started_at', input.startedAt);
  set('completed_at', input.completedAt);
  const output = input.output;
  if (output === undefined) return ok({ first: fields, more: [] });
  const base = { title: output.title, summary: output.summary, ...(output.text === undefined ? {} : { text: output.text }) };
  const batches: unknown[][] = [];
  const all = (output.annotations ?? []).map(toWire);
  for (let i = 0; i < all.length; i += MAX_ANNOTATIONS_PER_REQUEST) batches.push(all.slice(i, i + MAX_ANNOTATIONS_PER_REQUEST));
  const [head = [], ...rest] = batches;
  return ok({
    first: { ...fields, output: { ...base, ...(head.length === 0 ? {} : { annotations: head }) } },
    // GitHub requires title and summary in every output it is sent; repeating them keeps the report unchanged.
    more: rest.map((annotations) => ({ output: { ...base, annotations } })),
  });
}

function findProblem(input: CreateCheckRunInput | UpdateCheckRunInput): string | undefined {
  if ('headSha' in input && (typeof input.headSha !== 'string' || !SHA.test(input.headSha))) return 'headSha must be a 40-character commit SHA';
  if (input.name !== undefined && (typeof input.name !== 'string' || input.name.trim() === '')) return 'name must not be blank';
  if (input.status !== undefined && !STATUSES.has(input.status)) return 'unknown status';
  if (input.conclusion !== undefined && !CONCLUSIONS.has(input.conclusion)) return 'unknown conclusion';
  if (input.status === 'completed' && input.conclusion === undefined) return 'a completed check run needs a conclusion';
  if (input.completedAt !== undefined && input.conclusion === undefined) return 'completedAt needs a conclusion';
  if (input.conclusion !== undefined && input.status !== undefined && input.status !== 'completed') return 'a conclusion needs status completed';
  if (input.conclusion === 'action_required' && !input.detailsUrl) return 'action_required needs a detailsUrl';
  const output = input.output;
  if (output === undefined) return undefined;
  if (typeof output.title !== 'string' || output.title.trim() === '') return 'output.title must not be blank';
  if (typeof output.summary !== 'string' || output.summary === '') return 'output.summary must not be empty';
  if (tooLong(output.summary)) return `output.summary is over ${MAX_CHECK_OUTPUT_BYTES} bytes`;
  if (output.text !== undefined && (typeof output.text !== 'string' || tooLong(output.text))) {
    return `output.text must be at most ${MAX_CHECK_OUTPUT_BYTES} bytes`;
  }
  for (const [i, a] of (output.annotations ?? []).entries()) {
    const why = annotationProblem(a);
    if (why !== undefined) return `annotation ${i} ${why}`;
  }
  return undefined;
}

function annotationProblem(a: CheckRunAnnotation): string | undefined {
  if (typeof a.path !== 'string' || a.path === '') return 'needs a path';
  if (!positive(a.startLine) || !positive(a.endLine) || a.endLine < a.startLine) return 'needs lines with startLine <= endLine';
  if (a.startColumn !== undefined || a.endColumn !== undefined) {
    if (a.startLine !== a.endLine) return 'may only have columns when it covers one line';
    if (a.startColumn !== undefined && !positive(a.startColumn)) return 'has a bad startColumn';
    if (a.endColumn !== undefined && (!positive(a.endColumn) || a.endColumn < (a.startColumn ?? 1))) return 'has a bad endColumn';
  }
  if (!LEVELS.has(a.level)) return 'has an unknown level';
  if (typeof a.message !== 'string' || a.message === '' || tooLong(a.message)) return `needs a message of at most ${MAX_CHECK_OUTPUT_BYTES} bytes`;
  if (a.title !== undefined && a.title.length > 255) return 'has a title over 255 characters';
  if (a.rawDetails !== undefined && (typeof a.rawDetails !== 'string' || tooLong(a.rawDetails))) {
    return `has rawDetails over ${MAX_CHECK_OUTPUT_BYTES} bytes`;
  }
  return undefined;
}

function toWire(a: CheckRunAnnotation): Record<string, unknown> {
  return {
    path: a.path,
    start_line: a.startLine,
    end_line: a.endLine,
    ...(a.startColumn === undefined ? {} : { start_column: a.startColumn }),
    ...(a.endColumn === undefined ? {} : { end_column: a.endColumn }),
    annotation_level: a.level,
    message: a.message,
    ...(a.title === undefined ? {} : { title: a.title }),
    ...(a.rawDetails === undefined ? {} : { raw_details: a.rawDetails }),
  };
}

const positive = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) >= 1;
// Quick length test first: UTF-8 needs at least one byte per UTF-16 unit and at most three.
const tooLong = (text: string): boolean =>
  text.length > MAX_CHECK_OUTPUT_BYTES || (text.length * 3 > MAX_CHECK_OUTPUT_BYTES && Buffer.byteLength(text, 'utf8') > MAX_CHECK_OUTPUT_BYTES);
