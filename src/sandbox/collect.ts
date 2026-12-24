import { Buffer } from 'node:buffer';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import type { ForgeError } from '../util/errors.ts';
import { ok, type Result } from '../util/result.ts';
import type { RunOptions, RunOutput } from './types.ts';

/** What a run asks to collect; see {@link RunOptions.collect}. */
export interface CollectOptions {
  /**
   * Directory to read after the run, relative to the run's `cwd` with `/` separators,
   * such as `out` or `reports/junit`; `.` is `cwd` itself. No `..`, `.` or empty segment,
   * no leading `/` and no backslash or control character.
   */
  readonly dir: string;
  /** Most files to return. A non-negative integer. */
  readonly maxFiles: number;
  /** Most bytes to return, summed over files. A non-negative integer. */
  readonly maxBytes: number;
}

/** One file a run left in the collect directory. */
export interface RunArtifact {
  /** Path relative to the collect directory, with `/` separators, such as `logs/test.txt`. Untrusted text. */
  readonly path: string;
  /** The file's contents, an exact-length copy. */
  readonly bytes: Uint8Array;
}

/** Why an entry of the collect directory was not returned. */
export type ArtifactSkipReason =
  /** A symbolic link, never followed, or a collect directory reached through one. */
  | 'symlink'
  /** Not a regular file or directory (a FIFO, socket or device), or a collect path that is not a directory. */
  | 'special'
  /** The collect directory, or a directory in it, resolves outside `cwd`. */
  | 'outside'
  /** A name with a control character or bytes that are not UTF-8. */
  | 'bad-name'
  /** Deeper than {@link MAX_COLLECT_DEPTH} directories. */
  | 'too-deep'
  /** Could not be read, for example for lack of permission. */
  | 'unreadable'
  /** Replaced or turned into another kind of entry while it was being read. */
  | 'changed';

/** An entry that was not returned. */
export interface SkippedArtifact {
  /** Path relative to the collect directory (`.` for the directory itself); control characters become U+FFFD. */
  readonly path: string;
  readonly reason: ArtifactSkipReason;
}

/** Which cap stopped collection early. */
export type ArtifactLimit = 'maxFiles' | 'maxBytes' | 'maxEntries';

/** How collection went, next to {@link RunOutput.artifacts}. */
export interface ArtifactReport {
  /**
   * False when the collect directory did not exist after the run, also when the run removed
   * `cwd` itself; `artifacts` is then empty.
   */
  readonly dirFound: boolean;
  /** Bytes returned, summed over `artifacts`. */
  readonly totalBytes: number;
  /** The first {@link MAX_SKIPPED_LISTED} entries that were skipped, in walk order. */
  readonly skipped: readonly SkippedArtifact[];
  /** How many entries were skipped in all. */
  readonly skippedCount: number;
  /** The cap that stopped collection, or `null` when the whole directory was read. */
  readonly limit: ArtifactLimit | null;
}

/** Most directory levels below the collect directory that are read. */
export const MAX_COLLECT_DEPTH = 32;
/**
 * Most directory entries looked at in one collection, which bounds the files opened and the
 * `lstat` calls. Each directory is still listed whole and sorted before its entries are
 * counted, so the order is the same on every host.
 */
export const MAX_COLLECT_ENTRIES = 10_000;
/** Most skipped entries listed in {@link ArtifactReport.skipped}; the rest are only counted. */
export const MAX_SKIPPED_LISTED = 100;

// Control characters (C0, DEL, C1) and U+FFFD, which Node puts in names that are not UTF-8.
const BAD_NAME = /[\u0000-\u001f\u007f-\u009f\ufffd]/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
// O_NOFOLLOW and O_NONBLOCK are POSIX; on Windows they are undefined and symlinks are caught by lstat.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Checks {@link CollectOptions} and throws a `TypeError` or `RangeError` for bad ones,
 * since they come from the product, not from the run.
 */
export function assertCollectOptions(collect: CollectOptions): void {
  if (typeof collect !== 'object' || collect === null) throw new TypeError('collect must be { dir, maxFiles, maxBytes }');
  const { dir, maxFiles, maxBytes } = collect;
  if (typeof dir !== 'string' || !isCollectDir(dir)) {
    throw new TypeError(`collect.dir must be a relative path under cwd without "..", got ${JSON.stringify(dir)}`);
  }
  for (const [name, value] of [['maxFiles', maxFiles], ['maxBytes', maxBytes]] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`collect.${name} must be a non-negative integer, got ${String(value)}`);
    }
  }
}

function isCollectDir(dir: string): boolean {
  if (dir === '.') return true;
  if (dir === '' || dir.includes('\\') || BAD_NAME.test(dir) || isAbsolute(dir)) return false;
  return dir.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

interface Walk {
  /** Real path of the collect directory. */
  root: string;
  readonly options: CollectOptions;
  readonly files: RunArtifact[];
  readonly skipped: SkippedArtifact[];
  skippedCount: number;
  totalBytes: number;
  entries: number;
  limit: ArtifactLimit | null;
}

/**
 * Reads the files a run left in `collect.dir` under `cwd`. Symlinks are never followed
 * and are skipped, as are FIFOs, sockets and devices; the collect directory must not
 * resolve anywhere but `cwd/dir` (a symlink anywhere on that path skips it all). Entries
 * are read in code-unit order, depth first, so the result is the same on every host.
 * Collection stops at the first cap passed: `maxFiles`, `maxBytes` (counted on the bytes
 * actually read, so a file growing meanwhile cannot pass it) or {@link MAX_COLLECT_ENTRIES}.
 * Problems are reported in the {@link ArtifactReport}, never as an error, since the run
 * itself already happened.
 */
export async function collectArtifacts(
  cwd: string,
  collect: CollectOptions,
): Promise<{ artifacts: RunArtifact[]; report: ArtifactReport }> {
  assertCollectOptions(collect);
  const walk: Walk = { root: '', options: collect, files: [], skipped: [], skippedCount: 0, totalBytes: 0, entries: 0, limit: null };
  let dirFound = true;
  try {
    const realCwd = await realpath(cwd).catch(missingAsUndefined);
    if (realCwd === undefined) {
      return { artifacts: [], report: { dirFound: false, totalBytes: 0, skipped: [], skippedCount: 0, limit: null } };
    }
    const expected = collect.dir === '.' ? realCwd : join(realCwd, ...collect.dir.split('/'));
    const resolved = await realpath(expected).catch(missingAsUndefined);
    if (resolved === undefined) {
      dirFound = false;
    } else if (resolved !== expected) {
      skip(walk, '.', within(realCwd, resolved) ? 'symlink' : 'outside');
    } else if (!(await lstat(resolved)).isDirectory()) {
      skip(walk, '.', 'special');
    } else {
      walk.root = resolved;
      await walkDir(walk, resolved, '', 0);
    }
  } catch {
    skip(walk, '.', 'unreadable');
  }
  const { files, skipped, skippedCount, totalBytes, limit } = walk;
  return { artifacts: files, report: { dirFound, totalBytes, skipped, skippedCount, limit } };
}

/**
 * Adds the files of `options.collect` to a finished run; without `collect`, or for an error
 * result, the result is unchanged. Runners, including your own, call it once the command
 * and anything that could still write there have stopped.
 */
export async function withArtifacts(
  result: Result<RunOutput, ForgeError>,
  options: RunOptions,
): Promise<Result<RunOutput, ForgeError>> {
  if (!result.ok || options.collect === undefined) return result;
  const { artifacts, report } = await collectArtifacts(options.cwd, options.collect);
  return ok({ ...result.value, artifacts, artifactReport: report });
}

async function walkDir(walk: Walk, dir: string, rel: string, depth: number): Promise<void> {
  // Re-check where the directory is: an escaped process may have swapped it for a symlink.
  const real = await realpath(dir).catch(() => undefined);
  if (real !== dir) {
    skip(walk, rel || '.', real !== undefined && !within(walk.root, real) ? 'outside' : 'changed');
    return;
  }
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    skip(walk, rel || '.', 'unreadable');
    return;
  }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    if (walk.limit !== null) return;
    if (++walk.entries > MAX_COLLECT_ENTRIES) {
      walk.limit = 'maxEntries';
      return;
    }
    const path = rel === '' ? name : `${rel}/${name}`;
    if (BAD_NAME.test(name)) {
      skip(walk, path, 'bad-name');
      continue;
    }
    const full = join(dir, name);
    let stats: Stats;
    try {
      stats = await lstat(full);
    } catch {
      skip(walk, path, 'unreadable');
      continue;
    }
    if (stats.isSymbolicLink()) skip(walk, path, 'symlink');
    else if (stats.isDirectory()) {
      if (depth + 1 > MAX_COLLECT_DEPTH) skip(walk, path, 'too-deep');
      else await walkDir(walk, full, path, depth + 1);
    } else if (stats.isFile()) await readOne(walk, full, path, stats);
    else skip(walk, path, 'special');
  }
}

async function readOne(walk: Walk, full: string, path: string, stats: Stats): Promise<void> {
  if (walk.files.length >= walk.options.maxFiles) {
    walk.limit = 'maxFiles';
    return;
  }
  let handle: FileHandle | undefined;
  try {
    handle = await open(full, OPEN_FLAGS);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== stats.ino || opened.dev !== stats.dev) {
      skip(walk, path, 'changed');
      return;
    }
    const room = walk.options.maxBytes - walk.totalBytes;
    const bytes = await readAtMost(handle, room + 1);
    if (bytes.length > room) {
      walk.limit = 'maxBytes';
      return;
    }
    walk.files.push({ path, bytes });
    walk.totalBytes += bytes.length;
  } catch (error) {
    skip(walk, path, (error as NodeJS.ErrnoException).code === 'ELOOP' ? 'symlink' : 'unreadable');
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Reads until end of file or `limit` bytes, whichever comes first, into an exact-length
 * `Uint8Array` of its own, never a slice of Node's shared buffer pool.
 */
async function readAtMost(handle: FileHandle, limit: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < limit) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** `undefined` for a path that does not exist (or runs through a file); other errors are rethrown. */
function missingAsUndefined(error: NodeJS.ErrnoException): undefined {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
  throw error;
}

function skip(walk: Walk, path: string, reason: ArtifactSkipReason): void {
  walk.skippedCount++;
  if (walk.skipped.length < MAX_SKIPPED_LISTED) walk.skipped.push({ path: path.replace(CONTROL, '\ufffd'), reason });
}

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}
