import type { ForgeError } from '../util/errors.ts';
import type { Result } from '../util/result.ts';
import type { ArtifactReport, CollectOptions, RunArtifact } from './collect.ts';

/** Options for one {@link Runner.run} call. */
export interface RunOptions {
  /** Working directory for the command. Must be an existing directory. */
  readonly cwd: string;
  /**
   * Variables to set in the child, used as given. They are added on top of the
   * runner's inherited allowlist and win over it. Never put secrets here unless
   * the command must see them.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** Kill the command after this many milliseconds. Defaults to 60 000. */
  readonly timeoutMs?: number;
  /** Keep at most this many bytes of stdout, and separately of stderr. Defaults to 1 MiB. */
  readonly maxOutputBytes?: number;
  /**
   * Network access for the command. `'none'` asks for no network at all; `'default'`
   * accepts whatever network the runner gives. Left out, the Docker runner uses its
   * policy's network (no network by default). A runner that cannot enforce `'none'`,
   * such as the local runner, refuses it with `INVALID_INPUT` instead of running
   * the command with network access.
   */
  readonly network?: RunNetwork;
  /**
   * Files to bring back: after the command ends (also after a timeout), the runner reads
   * the regular files under `cwd/<dir>` into {@link RunOutput.artifacts}, up to `maxFiles`
   * files and `maxBytes` bytes. Symlinks, special files and a directory that resolves
   * anywhere else are skipped and listed in {@link RunOutput.artifactReport}. Bad options throw.
   */
  readonly collect?: CollectOptions;
}

/** Network access a run asks for; see {@link RunOptions.network}. */
export type RunNetwork = 'none' | 'default';

/** What a finished command produced. A non-zero exit or a timeout is still a successful run. */
export interface RunOutput {
  /** Exit code, or `null` when the process ended by a signal. */
  readonly exitCode: number | null;
  /** The signal that ended the process, or `null` when it exited by itself. */
  readonly signal: NodeJS.Signals | null;
  /**
   * Captured stdout decoded as UTF-8, cut to `maxOutputBytes`. Invalid bytes become
   * U+FFFD; a character split by the cut is dropped, never half-decoded.
   */
  readonly stdout: string;
  /** Captured stderr, decoded and cut like {@link RunOutput.stdout}. */
  readonly stderr: string;
  /** Bytes the command wrote to stdout, including any past the cap. */
  readonly stdoutBytes: number;
  /** Bytes the command wrote to stderr, including any past the cap. */
  readonly stderrBytes: number;
  /** True when stdout or stderr went past `maxOutputBytes`. */
  readonly truncated: boolean;
  /** True when the run hit `timeoutMs` and its process group was killed. */
  readonly timedOut: boolean;
  /** Wall time from start to the end of output, in milliseconds. */
  readonly durationMs: number;
  /** Files read from the collect directory, in walk order; only when the run set `collect`. */
  readonly artifacts?: readonly RunArtifact[];
  /** What collection found and skipped; only when the run set `collect`. */
  readonly artifactReport?: ArtifactReport;
}

/**
 * Runs a command in some kind of sandbox. Expected failures to start the command
 * (missing command or directory, permission denied) are errors in the `Result`;
 * invalid options are programmer errors and throw.
 */
export interface Runner {
  /** Runs `command` with `args` as an argument array (never through a shell) and returns its exit status and output. */
  run(command: string, args: readonly string[], options: RunOptions): Promise<Result<RunOutput, ForgeError>>;
}
