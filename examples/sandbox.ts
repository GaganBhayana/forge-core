import { err, ok, type ForgeError, type Result } from 'forge-core';
import { createLocalRunner } from 'forge-core/sandbox';

/** Runs a command with no shell, an empty environment, a timeout and capped output. */
export async function runNodeVersion(cwd: string): Promise<Result<string, ForgeError>> {
  const runner = createLocalRunner();
  const run = await runner.run(process.execPath, ['--version'], { cwd, timeoutMs: 10_000 });
  if (!run.ok) return err(run.error);
  return ok(run.value.stdout.trim());
}
