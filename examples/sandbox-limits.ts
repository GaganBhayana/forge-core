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
