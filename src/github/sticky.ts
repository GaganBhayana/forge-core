import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import type { GitHubRest, IssueComment, RepoRef } from './rest.ts';

/** A pull request (or issue) conversation to comment on. */
export interface IssueRef extends RepoRef {
  readonly number: number;
}

/** Options for {@link upsertStickyComment}. */
export interface StickyCommentOptions {
  /**
   * Login the sticky comment must be authored by, usually the app's bot user
   * such as `proof[bot]`. A comment carrying the marker from anyone else is
   * ignored, so a user cannot hijack (or get edited) by pasting the marker.
   * Compared ignoring case, as GitHub logins are.
   */
  readonly author: string;
}

/** What {@link upsertStickyComment} did. `unchanged` means the body was already current, so nothing was sent. */
export interface StickyCommentResult {
  readonly action: 'created' | 'updated' | 'unchanged';
  readonly comment: IssueComment;
  /** Ids of newer duplicate sticky comments that were deleted (see {@link upsertStickyComment}). */
  readonly removed: readonly number[];
}

/** GitHub rejects comment bodies longer than this many characters. */
export const MAX_COMMENT_LENGTH = 65_536;

const MARKER = /^<!--(?:(?!-->)[^\r\n])*-->$/;

/**
 * Creates or updates the one "sticky" comment a tool keeps on a pull request.
 *
 * The comment is recognised by `marker`, a one-line HTML comment such as
 * `<!-- forge-core:report tool=proof -->`, on its first line. The body is sent
 * with the marker as its first line (added when missing). Only comments by
 * `options.author` count; when several match (two runs that raced to create
 * it), the oldest is kept and the newer ones are deleted, so no stale copy
 * stays on the PR. Deleting is best effort: a failed delete is left for the
 * next run and does not fail the call. If the kept comment is deleted between
 * the lookup and the update, a new one is created. An identical body
 * (ignoring CRLF versus LF) is left alone, so reruns do not notify anyone.
 *
 * Throws a `TypeError` for a malformed marker (a programmer error). API
 * failures, and a body over {@link MAX_COMMENT_LENGTH}, return a `ForgeError`.
 */
export async function upsertStickyComment(
  rest: GitHubRest,
  pr: IssueRef,
  marker: string,
  body: string,
  options: StickyCommentOptions,
): Promise<Result<StickyCommentResult, ForgeError>> {
  if (typeof marker !== 'string' || !MARKER.test(marker)) {
    throw new TypeError('marker must be a single-line HTML comment such as "<!-- tool:card -->"');
  }
  if (typeof options.author !== 'string' || options.author.trim() === '') {
    throw new TypeError('options.author must be the login of the app that owns the comment');
  }
  const full = firstLine(body) === marker ? body : `${marker}\n${body}`;
  if (full.length > MAX_COMMENT_LENGTH) {
    return err(
      new ForgeError('INVALID_INPUT', `comment body is ${full.length} characters; GitHub allows ${MAX_COMMENT_LENGTH}`),
    );
  }

  const comments = await rest.listIssueComments(pr, pr.number);
  if (!comments.ok) return comments;
  const [existing, ...duplicates] = comments.value.filter((c) => isSticky(c, marker, options.author));

  let done: Omit<StickyCommentResult, 'removed'> | undefined;
  if (existing !== undefined) {
    if (sameText(existing.body ?? '', full)) {
      done = { action: 'unchanged', comment: existing };
    } else {
      const updated = await rest.updateIssueComment(pr, existing.id, full);
      if (updated.ok) done = { action: 'updated', comment: updated.value };
      else if (updated.error.code !== 'NOT_FOUND') return updated;
    }
  }
  if (done === undefined) {
    const created = await rest.createIssueComment(pr, pr.number, full);
    if (!created.ok) return created;
    done = { action: 'created', comment: created.value };
  }
  return ok({ ...done, removed: await removeDuplicates(rest, pr, duplicates) });
}

/** Deletes each duplicate, best effort, and returns the ids that are gone. */
async function removeDuplicates(rest: GitHubRest, pr: IssueRef, duplicates: readonly IssueComment[]): Promise<number[]> {
  const removed: number[] = [];
  for (const duplicate of duplicates) {
    const deleted = await rest.deleteIssueComment(pr, duplicate.id);
    if (deleted.ok || deleted.error.code === 'NOT_FOUND') removed.push(duplicate.id);
  }
  return removed;
}

/** True when `comment` was written by `author` and its first line is exactly `marker`. */
export function isSticky(comment: IssueComment, marker: string, author: string): boolean {
  const login = comment.user?.login;
  if (login === undefined || login.toLowerCase() !== author.trim().toLowerCase()) return false;
  return comment.body !== undefined && firstLine(comment.body) === marker;
}

function firstLine(text: string): string {
  const end = text.indexOf('\n');
  return (end === -1 ? text : text.slice(0, end)).trimEnd();
}

function sameText(a: string, b: string): boolean {
  return a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');
}
