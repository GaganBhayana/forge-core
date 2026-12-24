import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';
import { DEFAULT_DOCKER_POLICY, dockerRunArgs, type DockerPolicy } from './docker-args.ts';
import { assertCollectOptions, withArtifacts } from './collect.ts';
import { createLocalRunner } from './local.ts';
import type { RunNetwork, RunOptions, RunOutput, Runner } from './types.ts';

/** How long `docker kill` may take after a run timed out. */
export const DOCKER_KILL_TIMEOUT_MS = 30_000;

/** Most characters of Docker's own error text kept in an error's `details.stderr`. */
const MAX_ERROR_TEXT = 2_000;

/** Exit codes the `docker` CLI uses for its own failures rather than the command's. */
const DOCKER_START_FAILURES = new Set([125, 126, 127]);

/**
 * The start of Docker's own error line, such as `docker: Error response from daemon: ...`
 * (runtime failures such as `OCI runtime create failed` come inside it) or
 * `docker: invalid reference format`. Only a line that begins this way counts, so text
 * the command logs in the middle of a line is not taken for Docker's.
 */
const DOCKER_ERROR = /^(?:docker: |Error response from daemon: )/m;

/** Messages for an image that is not on the host (`--pull=never` never fetches one). */
const MISSING_IMAGE = /Unable to find image|No such image|pull access denied/i;

/** What `docker kill` prints when the container has already gone. */
const NO_SUCH_CONTAINER = /No such container|is not running/i;

/** Options for {@link createDockerRunner}. */
export interface DockerRunnerOptions {
  /** Image every run uses, pinned by `sha256` digest unless `policy.allowTags` is set. */
  readonly image: string;
  /**
   * Isolation and resource settings; see {@link DEFAULT_DOCKER_POLICY}. `policy.network`
   * is the most network a run may ask for, and what a run gets when it does not ask.
   */
  readonly policy?: DockerPolicy;
  /** The `docker` executable: a name looked up on the local runner's `PATH`, or a path. Defaults to `docker`. */
  readonly docker?: string;
  /**
   * Runner that starts the `docker` CLI on the host. Defaults to a local runner that
   * passes only `PATH` from this process. Give one with a wider `inheritEnv` (for
   * example `DOCKER_HOST`) to reach another daemon; those values configure the CLI and
   * never reach the container.
   */
  readonly local?: Runner;
}

/**
 * A {@link Runner} that runs each command in a fresh, locked-down container: the
 * `docker run` arguments come from {@link dockerRunArgs} (no network by default,
 * read-only root, dropped capabilities, resource caps, non-root user, the run's `cwd`
 * mounted at `/work`), and the `docker` CLI is started through the `local` runner, so
 * its timeout, output caps and empty environment apply. Env values travel in the
 * CLI's own environment, never in its arguments.
 *
 * - `cwd` must be an absolute, normalized path; it is also the CLI's working directory.
 * - `network` defaults to the policy's network. `'none'` always works; `'default'` is
 *   refused with `INVALID_INPUT` unless `policy.network` is `'default'`.
 * - At `timeoutMs` the local runner kills the CLI, which does not stop the container,
 *   so the runner then runs `docker kill <name>` and returns the run with `timedOut`.
 *   If that kill fails, the run is an `UPSTREAM` error naming the container, which may
 *   still be running.
 * - Images are never pulled (`--pull=never`): a missing image is `NOT_FOUND` naming it.
 * - Exit codes 125 (Docker could not create or start the container: `NOT_FOUND` for a
 *   missing image, otherwise `UPSTREAM`), 126 (the command cannot be run,
 *   `INVALID_INPUT`) and 127 (the command is not in the image, `NOT_FOUND`) are start
 *   failures when stdout is empty and a line of stderr starts with Docker's own error
 *   (`docker: ` or `Error response from daemon: `). Otherwise they are the command's
 *   own exit codes, as for `git bisect run`'s 125. A command that prints exactly
 *   Docker's error line and nothing else can still pass for a start failure. Errors
 *   keep Docker's message, cut to 2,000 characters, in `details.stderr`.
 *
 * With `collect`, the files under `cwd/<dir>` on the host are read after the container
 * has ended (after `docker kill` when the run timed out); the command can write there only
 * with `policy.writable`. The `collect` option is not passed to the `local` runner, and no
 * files are read when Docker failed to start the container or could not stop it.
 *
 * Invalid input that {@link dockerRunArgs} reports (a bad image, env name or `cwd`)
 * comes back as its `INVALID_INPUT` error before anything starts, and so does a
 * `policy.network` other than `'none'` or `'default'` (`details.field: 'policy.network'`),
 * on every run whatever network it asks for.
 */
export function createDockerRunner(options: DockerRunnerOptions): Runner {
  const docker = options.docker ?? 'docker';
  if (typeof docker !== 'string' || docker === '') throw new TypeError('docker must be a non-empty string');
  const local = options.local ?? createLocalRunner({ inheritEnv: ['PATH'] });
  if (typeof local?.run !== 'function') throw new TypeError('local must be a Runner');
  const policy = options.policy;
  const allowed: RunNetwork = policy?.network ?? DEFAULT_DOCKER_POLICY.network;

  return {
    async run(command, args, runOptions) {
      if (runOptions.collect !== undefined) assertCollectOptions(runOptions.collect);
      const requested = runOptions.network;
      if (requested !== undefined && requested !== 'none' && requested !== 'default') {
        throw new TypeError(`network must be 'none' or 'default', got ${JSON.stringify(requested)}`);
      }
      if (allowed !== 'none' && allowed !== 'default') {
        return err(
          new ForgeError('INVALID_INPUT', "policy.network must be 'none' or 'default'", {
            details: { field: 'policy.network' },
          }),
        );
      }
      const network = requested ?? allowed;
      if (requested === 'default' && allowed !== 'default') {
        return err(
          new ForgeError('INVALID_INPUT', "network: 'default' needs a policy with network: 'default'", {
            details: { field: 'network' },
          }),
        );
      }
      const built = dockerRunArgs({
        image: options.image,
        command,
        args,
        cwd: runOptions.cwd,
        env: runOptions.env ?? {},
        policy: { ...policy, network },
      });
      if (!built.ok) return built;

      const cliOptions: RunOptions = {
        cwd: runOptions.cwd,
        env: built.value.env,
        ...(runOptions.timeoutMs === undefined ? {} : { timeoutMs: runOptions.timeoutMs }),
        ...(runOptions.maxOutputBytes === undefined ? {} : { maxOutputBytes: runOptions.maxOutputBytes }),
      };
      const result = await local.run(docker, built.value.args, cliOptions);
      if (!result.ok) return result;
      if (result.value.timedOut) {
        const killed = await killAfterTimeout(local, docker, built.value.name, runOptions.cwd, result.value);
        return withArtifacts(killed, runOptions);
      }
      const failure = startFailure(result.value, options.image, command);
      return failure === undefined ? withArtifacts(result, runOptions) : err(failure);
    },
  };
}

/** Stops a container whose CLI was killed at the timeout. The run's output is kept. */
async function killAfterTimeout(
  local: Runner,
  docker: string,
  name: string,
  cwd: string,
  output: RunOutput,
): Promise<Result<RunOutput, ForgeError>> {
  const killed = await local.run(docker, ['kill', name], { cwd, env: {}, timeoutMs: DOCKER_KILL_TIMEOUT_MS, maxOutputBytes: 4096 });
  if (killed.ok && (killed.value.exitCode === 0 || NO_SUCH_CONTAINER.test(killed.value.stderr))) return ok(output);
  const reason = killed.ok
    ? killed.value.timedOut
      ? 'docker kill timed out'
      : `docker kill exited with ${killed.value.exitCode ?? killed.value.signal}`
    : `docker kill could not start (${killed.error.code})`;
  return err(
    new ForgeError('UPSTREAM', `run timed out and ${reason}; container ${name} may still be running`, {
      details: { container: name, ...(killed.ok ? { stderr: clip(killed.value.stderr) } : {}) },
      ...(killed.ok ? {} : { cause: killed.error }),
    }),
  );
}

/** The error for a run that Docker failed to start, or `undefined` for the command's own exit. */
function startFailure(output: RunOutput, image: string, command: string): ForgeError | undefined {
  const code = output.exitCode;
  if (code === null || !DOCKER_START_FAILURES.has(code)) return undefined;
  // A container that never started printed nothing, so any stdout means the command ran.
  if (output.stdoutBytes > 0 || output.stdout !== '' || !DOCKER_ERROR.test(output.stderr)) return undefined;
  const details = { exitCode: code, stderr: clip(output.stderr) };
  if (code === 125 && MISSING_IMAGE.test(output.stderr)) {
    return new ForgeError('NOT_FOUND', `image is not on this host (images are never pulled): ${image}`, {
      details: { ...details, image },
    });
  }
  if (code === 125) return new ForgeError('UPSTREAM', 'docker could not create or start the container', { details });
  if (code === 126) return new ForgeError('INVALID_INPUT', `cannot run ${command} in the container`, { details });
  return new ForgeError('NOT_FOUND', `command not found in the image: ${command}`, { details });
}

function clip(text: string): string {
  return text.length <= MAX_ERROR_TEXT ? text : `${text.slice(0, MAX_ERROR_TEXT)}...`;
}
