import { ForgeError } from '../util/errors.ts';
import { err, ok, type Err, type Result } from '../util/result.ts';

/** A Git reference and the object it points at. `name` is relative to `refs/`, such as `heads/main`. */
export interface GitRef {
  readonly name: string;
  readonly sha: string;
  /** `commit` for a branch; `tag` or `commit` for a tag. */
  readonly type: string;
}

/** Input for {@link GitHubRest.createRef}. */
export interface CreateRefInput {
  /** The new reference relative to `refs/`: `heads/<branch>` or `tags/<tag>`. */
  readonly name: string;
  /** The commit (or tag object) it points at: 40 or 64 hex characters. */
  readonly sha: string;
}

/**
 * One file in a commit. `content` replaces the file (a string is written as UTF-8) and `null`
 * deletes it. Without `mode` a file that exists keeps its mode (`100644` or `100755`) and a new
 * one is `100644`; pass `mode` to change it. Deleting a file that is not there is a no-op.
 */
export interface CommitFile {
  readonly path: string;
  readonly content: string | Uint8Array | null;
  readonly mode?: '100644' | '100755';
}

/** Input for {@link GitHubRest.createCommit}. */
export interface CreateCommitInput {
  /** The branch to move, without `refs/heads/`. */
  readonly branch: string;
  readonly message: string;
  /** The commit the branch must still point at; it becomes the new commit's parent. */
  readonly expectedHeadSha: string;
  /** At most {@link MAX_COMMIT_FILES} files; paths are untrusted and checked. */
  readonly files: readonly CommitFile[];
  /** Allow writing the repository's default branch. Off by default. */
  readonly allowDefaultBranch?: boolean;
}

/** What {@link GitHubRest.createCommit} did. */
export interface CommitResult {
  /** The branch head after the call: the new commit, or `expectedHeadSha` when nothing changed. */
  readonly sha: string;
  readonly treeSha: string;
  /** False when the files already matched the head, so no commit was made and the ref was not touched. */
  readonly changed: boolean;
  /** The commit's web page, when GitHub gave one. */
  readonly url: string | null;
}

/** Input for {@link GitHubRest.createPullRequest}. Text is sent as given. */
export interface CreatePullRequestInput {
  /** The branch with the changes, or `owner:branch` for a branch in a fork. */
  readonly head: string;
  /** The branch to merge into. */
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly draft?: boolean;
  readonly maintainerCanModify?: boolean;
}

/** Most files one {@link GitHubRest.createCommit} call writes or deletes. */
export const MAX_COMMIT_FILES = 100;

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const OWNER = /^[A-Za-z0-9-]{1,39}$/;
// Characters git refuses in ref names (check-ref-format), plus whitespace and other controls.
const BAD_REF_CHAR = /[\s\u0000-\u001f\u007f~^:?*[\\]/;
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE = /\p{Surrogate}/u;
// Code points HFS+ ignores in names (git's is_hfs_dotgit), so `.g\u200cit` opens `.git` on macOS.
const HFS_IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
// What NTFS opens as `.git`: trailing dots and spaces are dropped, `git~1` is its short name, `:` starts a stream.
const NTFS_DOT_GIT = /^(?:\.git|git~1)(?:[. ]*$|:)/;
const MAX_REF = 255;
const MAX_PATH = 4096;

function invalid(field: string, message: string, details: Record<string, unknown> = {}): Err<ForgeError> {
  return err(new ForgeError('INVALID_INPUT', message, { details: { field, ...details } }));
}

/** True for a commit or object id: 40 (SHA-1) or 64 (SHA-256) lower-case hex characters. */
export function isObjectId(value: unknown): value is string {
  return typeof value === 'string' && SHA.test(value);
}

/**
 * True for a branch or tag name git accepts (`git check-ref-format`): no empty, `.`-led or
 * `.lock`-ending segment, no `..` or `@{`, none of `~^:?*[\` or whitespace, not `@`, not
 * ending in `/` or `.`, and not starting with `-` or `refs/`.
 */
export function isBranchName(name: unknown): name is string {
  if (typeof name !== 'string' || name === '' || name.length > MAX_REF || name === '@') return false;
  if (name.startsWith('-') || name.startsWith('refs/') || name.endsWith('.')) return false;
  if (BAD_REF_CHAR.test(name) || LONE_SURROGATE.test(name) || name.includes('..') || name.includes('@{')) return false;
  return name.split('/').every((segment) => segment !== '' && !segment.startsWith('.') && !segment.endsWith('.lock'));
}

/** Checks a ref name relative to `refs/` (`heads/<branch>` or `tags/<tag>`); a leading `refs/` is dropped. */
export function refName(name: unknown, field = 'name'): Result<string, ForgeError> {
  const plain = typeof name === 'string' && name.startsWith('refs/') ? name.slice(5) : name;
  if (typeof plain === 'string') {
    const match = /^(heads|tags)\/(.+)$/.exec(plain);
    if (match !== null && isBranchName(match[2])) return ok(plain);
  }
  return invalid(field, `${field} must be heads/<branch> or tags/<tag> with a valid git ref name`);
}

/** Percent-encodes each `/`-separated segment of a checked ref name for a URL path. */
export function encodeRefPath(name: string): string {
  return name.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

/** A checked commit file: the path as given, the mode if one was given and the content as base64 (`null` deletes). */
export interface CheckedFile {
  readonly path: string;
  readonly mode?: '100644' | '100755';
  readonly base64: string | null;
}

/**
 * True for a path segment that git, Windows or macOS would treat as `.git`: `.git` in any case,
 * with trailing dots or spaces, as `git~1`, followed by `:`, or with HFS+-ignorable code points.
 */
function isDotGit(segment: string): boolean {
  return NTFS_DOT_GIT.test(segment.replace(HFS_IGNORABLE, '').toLowerCase());
}

/**
 * Checks untrusted commit paths: relative and `/`-separated, without a `..`, `.` or empty
 * segment, a `.git` segment (any case, or a spelling NTFS or HFS+ opens as `.git`), a backslash, control character or unpaired surrogate,
 * with no path given twice and no path inside another one.
 */
export function checkCommitFiles(files: unknown): Result<CheckedFile[], ForgeError> {
  if (!Array.isArray(files) || files.length === 0) return invalid('files', 'files must be a non-empty list');
  if (files.length > MAX_COMMIT_FILES) return invalid('files', `at most ${MAX_COMMIT_FILES} files per commit, got ${files.length}`);
  const checked: CheckedFile[] = [];
  const seen = new Set<string>();
  for (const [index, file] of files.entries()) {
    const one = checkFile(file, index);
    if (!one.ok) return one;
    const key = one.value.path.toLowerCase();
    if (seen.has(key)) return invalid('files', `file ${index} repeats a path`, { index });
    seen.add(key);
    checked.push(one.value);
  }
  // A file and a directory cannot share a path: a/b plus a/b/c would be refused by GitHub half way.
  for (const [index, file] of checked.entries()) {
    const parts = file.path.toLowerCase().split('/');
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join('/'))) return invalid('files', `file ${index} is inside another file of the commit`, { index });
    }
  }
  return ok(checked);
}

function checkFile(file: unknown, index: number): Result<CheckedFile, ForgeError> {
  const bad = (message: string) => invalid('files', `file ${index}: ${message}`, { index });
  if (typeof file !== 'object' || file === null) return bad('must be an object');
  const { path, content, mode } = file as Partial<CommitFile>;
  if (typeof path !== 'string' || path === '' || path.length > MAX_PATH) return bad(`path must be a string of 1 to ${MAX_PATH} characters`);
  if (path.startsWith('/')) return bad('path must be relative, without a leading /');
  if (path.includes('\\') || CONTROL_CHAR.test(path) || LONE_SURROGATE.test(path)) {
    return bad('path must not contain a backslash, control character or unpaired surrogate');
  }
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return bad('path must not contain "..", "." or empty segments');
  if (segments.some(isDotGit)) return bad('path must not contain a .git segment');
  if (mode !== undefined && mode !== '100644' && mode !== '100755') return bad('mode must be 100644 or 100755');
  let base64: string | null;
  if (content === null) base64 = null;
  else if (typeof content === 'string') {
    if (LONE_SURROGATE.test(content)) return bad('content must not contain an unpaired surrogate');
    base64 = Buffer.from(content, 'utf8').toString('base64');
  } else if (content instanceof Uint8Array) base64 = Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString('base64');
  else return bad('content must be a string, a Uint8Array or null');
  return ok({ path, base64, ...(mode === undefined ? {} : { mode }) });
}

/** Checks a pull request's `head`: a branch name, or `owner:branch`. */
export function isPullHead(head: unknown): head is string {
  if (typeof head !== 'string') return false;
  const colon = head.indexOf(':');
  if (colon === -1) return isBranchName(head);
  return OWNER.test(head.slice(0, colon)) && isBranchName(head.slice(colon + 1));
}
