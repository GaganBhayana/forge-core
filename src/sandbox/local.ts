import { spawn, type ChildProcess } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { systemClock, type Clock } from '../util/clock.ts';
import { ForgeError, type ErrorCode } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import { assertCollectOptions, withArtifacts } from './collect.ts';
import type { RunOptions, RunOutput, Runner } from './types.ts';

/** Timeout used when a run does not set `timeoutMs`. */
export const DEFAULT_TIMEOUT_MS = 60_000;
/** Output cap used when a run does not set `maxOutputBytes`. */
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
/** Longest timeout `setTimeout` can hold; larger values would fire at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/**
 * After the command exits, how long to keep reading output that is still open.
 * Only processes that left the group can hold the pipes by then.
 */
export const EXIT_DRAIN_MS = 1_000;

/** Options for {@link createLocalRunner}. */
export interface LocalRunnerOptions {
  /**
   * Names of parent environment variables copied into every child, for example
   * `['PATH', 'HOME']`. Defaults to none, so the child starts with an empty
   * environment. Names missing from the parent are skipped.
   */
  readonly inheritEnv?: readonly string[];
  /** Where inherited values come from. Defaults to `process.env`. */
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
  /** Time source for `durationMs`. Defaults to the system clock. */
  readonly clock?: Clock;
}

/**
 * A {@link Runner} that starts the command as a local process with `spawn` and no
 * shell, so arguments are never parsed by a shell. The child gets stdin from
 * `/dev/null` and an environment built only from `inheritEnv` and the run's `env`.
 * Without `PATH`, a bare command name is looked up in the system default path
 * (`/usr/bin:/bin`); pass an absolute path or allow `PATH` to control this.
 *
 * The child leads its own process group. On timeout the whole group gets SIGKILL,
 * and when the command exits any processes it left in its group are killed too.
 * Process groups are POSIX: a process that moves to another group or session
 * (`setsid`, `setpgid`, a detached daemon) is not killed. The run stops reading
 * its output {@link EXIT_DRAIN_MS} after the command exits, or at the timeout if
 * the command is still running. On Windows only the direct child is killed.
 *
 * The command shares the host's network. A run with `network: 'none'` is refused
 * with `INVALID_INPUT` before anything starts, since this runner cannot take the
 * network away; `'default'` and leaving it out both run normally.
 *
 * With `collect`, the files under `cwd/<dir>` are read once the run has ended (see
 * {@link collectArtifacts}). A process that left the group can still be changing them
 * then; files are opened without following symlinks and checked against what was listed,
 * but the local runner is not an isolation boundary.
 */
export function createLocalRunner(options: LocalRunnerOptions = {}): Runner {
  const inheritEnv = options.inheritEnv ?? [];
  for (const name of inheritEnv) assertEnvName(name);
  const parentEnv = options.parentEnv ?? process.env;
  const clock = options.clock ?? systemClock;

  return {
    async run(command, args, runOptions) {
      const limits = validateRun(command, args, runOptions);
      if (runOptions.network === 'none') {
        return err(
          new ForgeError('INVALID_INPUT', "the local runner cannot enforce network: 'none'; use the Docker runner", {
            details: { field: 'network' },
          }),
        );
      }
      const env = buildChildEnv(inheritEnv, parentEnv, runOptions.env ?? {});
      const cwdError = await checkCwd(runOptions.cwd);
      if (cwdError !== undefined) return err(cwdError);
      const result = await spawnAndCollect(command, args, { cwd: runOptions.cwd, env, ...limits, clock });
      return withArtifacts(result, runOptions);
    },
  };
}

interface Limits {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

function validateRun(command: string, args: readonly string[], options: RunOptions): Limits {
  if (typeof command !== 'string' || command === '') throw new TypeError('command must be a non-empty string');
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
    throw new TypeError('args must be an array of strings');
  }
  if (typeof options.cwd !== 'string' || options.cwd === '') throw new TypeError('cwd must be a non-empty string');
  for (const [name, value] of Object.entries(options.env ?? {})) {
    assertEnvName(name);
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new TypeError(`env value for ${name} must be a string without NUL bytes`);
    }
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be a positive finite number up to ${MAX_TIMEOUT_MS}, got ${timeoutMs}`);
  }
  if (options.network !== undefined && options.network !== 'none' && options.network !== 'default') {
    throw new TypeError(`network must be 'none' or 'default', got ${JSON.stringify(options.network)}`);
  }
  if (options.collect !== undefined) assertCollectOptions(options.collect);
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new RangeError(`maxOutputBytes must be a non-negative integer, got ${maxOutputBytes}`);
  }
  return { timeoutMs, maxOutputBytes };
}

function assertEnvName(name: string): void {
  if (typeof name !== 'string' || name === '' || name.includes('=') || name.includes('\0')) {
    throw new TypeError(`invalid environment variable name: ${JSON.stringify(name)}`);
  }
}

/**
 * The child's environment: allowlisted names copied from `parentEnv`, then
 * `env` on top. Nothing else from the parent gets through. Only own string
 * values count, so names like `constructor` never pick up inherited members,
 * and `__proto__` is kept as an ordinary variable.
 */
export function buildChildEnv(
  inheritEnv: readonly string[],
  parentEnv: Readonly<Record<string, string | undefined>>,
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const entries = new Map<string, string>();
  for (const name of inheritEnv) {
    const value = Object.hasOwn(parentEnv, name) ? parentEnv[name] : undefined;
    if (typeof value === 'string') entries.set(name, value);
  }
  for (const [name, value] of Object.entries(env)) entries.set(name, value);
  return Object.fromEntries(entries);
}

/** Spawn reports a missing cwd as a missing command, so check it first for a clear error. */
async function checkCwd(cwd: string): Promise<ForgeError | undefined> {
  try {
    if ((await stat(cwd)).isDirectory()) return undefined;
    return new ForgeError('NOT_FOUND', `cwd is not a directory: ${cwd}`);
  } catch (error) {
    return new ForgeError(spawnErrorCode(error), `cannot use cwd: ${cwd}`, { cause: error });
  }
}

function spawnErrorCode(error: unknown): ErrorCode {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'NOT_FOUND';
  if (code === 'EACCES' || code === 'EPERM' || code === 'ENOEXEC' || code === 'ERR_INVALID_ARG_VALUE') {
    return 'INVALID_INPUT';
  }
  return 'UPSTREAM';
}

interface SpawnSettings extends Limits {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly clock: Clock;
}

function spawnAndCollect(command: string, args: readonly string[], settings: SpawnSettings): Promise<Result<RunOutput, ForgeError>> {
  const startedAt = settings.clock.now();
  let child: ChildProcess;
  try {
    child = spawn(command, args, {
      cwd: settings.cwd,
      env: settings.env,
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    // Synchronous throws are bad arguments such as NUL bytes inside an arg.
    return Promise.resolve(err(new ForgeError(spawnErrorCode(error), `cannot start ${command}`, { cause: error })));
  }

  const stdout = new OutputCollector(settings.maxOutputBytes);
  const stderr = new OutputCollector(settings.maxOutputBytes);
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

  return new Promise((resolve) => {
    let exited = false;
    let timedOut = false;
    let drainTimer: NodeJS.Timeout | undefined;
    // A process that left the group may still hold the pipes; stop waiting on them.
    const closePipes = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const timer = setTimeout(() => {
      if (!exited) {
        timedOut = true;
        killGroup(child);
      }
      closePipes();
    }, settings.timeoutMs);

    const finish = (result: Result<RunOutput, ForgeError>): void => {
      clearTimeout(timer);
      clearTimeout(drainTimer);
      resolve(result);
    };

    // Errors after a successful start (a failed kill) are ignored; `close` still settles the run.
    child.on('error', (error) => {
      if (child.pid === undefined) {
        finish(err(new ForgeError(spawnErrorCode(error), `cannot start ${command}`, { cause: error })));
      }
    });
    // Clean up anything the command left running in its group, so the pipes close,
    // then give escaped processes a short drain before closing the pipes ourselves.
    child.once('exit', () => {
      exited = true;
      killGroup(child);
      drainTimer = setTimeout(closePipes, EXIT_DRAIN_MS);
    });
    child.once('close', (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (child.pid === undefined) return;
      finish(
        ok({
          exitCode,
          signal,
          stdout: stdout.text(),
          stderr: stderr.text(),
          stdoutBytes: stdout.bytes,
          stderrBytes: stderr.bytes,
          truncated: stdout.truncated || stderr.truncated,
          timedOut,
          durationMs: Math.max(0, settings.clock.now() - startedAt),
        }),
      );
    });
  });
}

/** Sends SIGKILL to the child's process group. Does nothing once the group is gone. */
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === 'win32') child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // ESRCH: every process in the group has already exited.
  }
}

/** Keeps the first `maxBytes` of a stream and counts the rest without storing it. */
class OutputCollector {
  readonly #maxBytes: number;
  readonly #chunks: Buffer[] = [];
  #kept = 0;
  bytes = 0;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  get truncated(): boolean {
    return this.bytes > this.#maxBytes;
  }

  push(chunk: Buffer): void {
    this.bytes += chunk.length;
    const room = this.#maxBytes - this.#kept;
    if (room <= 0) return;
    const kept = chunk.length <= room ? chunk : chunk.subarray(0, room);
    this.#chunks.push(kept);
    this.#kept += kept.length;
  }

  /** UTF-8 text. When cut, a trailing partial character is dropped instead of becoming U+FFFD. */
  text(): string {
    const decoder = new StringDecoder('utf8');
    const head = decoder.write(Buffer.concat(this.#chunks));
    return this.truncated ? head : head + decoder.end();
  }
}
