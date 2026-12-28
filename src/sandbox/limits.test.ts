import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { withRunLimits, type RunLimits } from './limits.ts';
import { createLocalRunner } from './local.ts';
import type { RunOptions, RunOutput, Runner } from './types.ts';
import { FakeClock, type Clock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';
import { err, ok, type Result } from '../util/result.ts';

/** What one fake run does. */
interface Step {
  /** How long the command runs; the run stops at its `timeoutMs` if that comes first. */
  readonly durationMs?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly stdoutBytes?: number;
  readonly stderrBytes?: number;
  readonly truncated?: boolean;
  readonly error?: ForgeError;
  readonly throws?: Error;
}

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: RunOptions;
}

/** A runner that sleeps on the given clock and returns canned output, recording every call. */
class FakeRunner implements Runner {
  readonly calls: Call[] = [];
  readonly #clock: Clock;
  readonly #steps: readonly Step[];

  constructor(clock: Clock, steps: readonly Step[] = []) {
    this.#clock = clock;
    this.#steps = steps;
  }

  async run(command: string, args: readonly string[], options: RunOptions): Promise<Result<RunOutput, ForgeError>> {
    const step = this.#steps[this.calls.length] ?? {};
    this.calls.push({ command, args, options });
    if (step.throws) throw step.throws;
    const duration = step.durationMs ?? 0;
    const timeout = options.timeoutMs ?? 60_000;
    const timedOut = duration > timeout;
    const ran = Math.min(duration, timeout);
    if (ran > 0) await this.#clock.sleep(ran);
    if (step.error) return err(step.error);
    const stdout = step.stdout ?? '';
    const stderr = step.stderr ?? '';
    return ok({
      exitCode: timedOut ? null : 0,
      signal: timedOut ? 'SIGKILL' : null,
      stdout,
      stderr,
      stdoutBytes: step.stdoutBytes ?? Buffer.byteLength(stdout),
      stderrBytes: step.stderrBytes ?? Buffer.byteLength(stderr),
      truncated: step.truncated ?? false,
      timedOut,
      durationMs: ran,
    });
  }
}

const opts: RunOptions = { cwd: '/work' };

function setup(limits: Omit<RunLimits, 'clock'>, steps: readonly Step[] = [], autoAdvance = true) {
  const clock = new FakeClock({ start: 1_000, autoAdvance });
  const inner = new FakeRunner(clock, steps);
  const runner = withRunLimits(inner, { ...limits, clock });
  return { clock, inner, runner };
}

function refusal(result: Result<RunOutput, ForgeError>): ForgeError {
  assert.ok(!result.ok, 'expected the run to be refused');
  assert.equal(result.error.code, 'BUDGET_EXCEEDED');
  return result.error;
}

/** Lets pending promise callbacks run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('withRunLimits under the limits', () => {
  it('passes runs through unchanged and records runs, time and output', async () => {
    const { inner, runner } = setup({ maxRuns: 5, maxOutputBytes: 1_000 }, [
      { durationMs: 120, stdout: 'ok\n', stderr: 'warn' },
      { durationMs: 30, stdout: 'é' },
    ]);
    const first = await runner.run('npm', ['test'], { ...opts, timeoutMs: 5_000, env: { CI: '1' } });
    assert.ok(first.ok);
    assert.equal(first.value.stdout, 'ok\n');
    const second = await runner.run('npm', ['run', 'lint'], opts);
    assert.ok(second.ok);
    assert.deepEqual(inner.calls[0], { command: 'npm', args: ['test'], options: { ...opts, timeoutMs: 5_000, env: { CI: '1' } } });
    assert.equal(inner.calls[1]?.options, opts, 'without maxTotalMs the options are not copied or changed');
    assert.deepEqual(runner.usage(), { runs: 2, running: 0, refused: 0, wallMs: 150, reservedMs: 0, outputBytes: 9 });
  });

  it('with no limits, never refuses and still keeps the ledger', async () => {
    const clock = new FakeClock({ autoAdvance: true });
    const runner = withRunLimits(new FakeRunner(clock, Array(50).fill({ durationMs: 10, stdout: 'x' })), { clock });
    for (let i = 0; i < 50; i += 1) assert.ok((await runner.run('true', [], opts)).ok);
    assert.deepEqual(runner.usage(), { runs: 50, running: 0, refused: 0, wallMs: 500, reservedMs: 0, outputBytes: 50 });
  });

  it('returns a fresh snapshot from usage()', async () => {
    const { runner } = setup({});
    const before = runner.usage();
    await runner.run('true', [], opts);
    assert.equal(before.runs, 0);
    assert.notEqual(runner.usage(), runner.usage());
  });
});

describe('withRunLimits run limit', () => {
  it('refuses the run past maxRuns before the command starts', async () => {
    const { inner, runner } = setup({ maxRuns: 2 });
    assert.ok((await runner.run('a', [], opts)).ok);
    assert.ok((await runner.run('b', [], opts)).ok);
    const error = refusal(await runner.run('c', ['--secret-looking-arg'], opts));
    assert.equal(inner.calls.length, 2);
    assert.equal(error.details['limit'], 'maxRuns');
    assert.equal(error.details['maxRuns'], 2);
    assert.equal(error.details['runs'], 2);
    assert.doesNotMatch(error.message, /secret-looking-arg|\bc\b/);
    assert.deepEqual(runner.usage(), { runs: 2, running: 0, refused: 1, wallMs: 0, reservedMs: 0, outputBytes: 0 });
  });

  it('maxRuns 0 refuses every run', async () => {
    const { inner, runner } = setup({ maxRuns: 0 });
    refusal(await runner.run('a', [], opts));
    refusal(await runner.run('a', [], opts));
    assert.equal(inner.calls.length, 0);
    assert.equal(runner.usage().refused, 2);
  });

  it('counts a run that returned an error result, with its time', async () => {
    const missing = new ForgeError('NOT_FOUND', 'cannot start nope');
    const { runner } = setup({ maxRuns: 1 }, [{ durationMs: 40, error: missing }]);
    const result = await runner.run('nope', [], opts);
    assert.ok(!result.ok);
    assert.equal(result.error, missing);
    assert.equal(refusal(await runner.run('nope', [], opts)).details['limit'], 'maxRuns');
    assert.deepEqual(runner.usage(), { runs: 1, running: 0, refused: 1, wallMs: 40, reservedMs: 0, outputBytes: 0 });
  });
});

describe('withRunLimits time limit', () => {
  it('cuts a later run\'s timeout to the time left, then refuses once it is spent', async () => {
    const { inner, runner } = setup({ maxTotalMs: 1_000 }, [{ durationMs: 700 }, { durationMs: 5_000 }]);
    assert.ok((await runner.run('build', [], { ...opts, timeoutMs: 5_000 })).ok);
    assert.equal(inner.calls[0]?.options.timeoutMs, 1_000);
    const second = await runner.run('test', [], { ...opts, timeoutMs: 5_000 });
    assert.ok(second.ok);
    assert.equal(inner.calls[1]?.options.timeoutMs, 300);
    assert.equal(second.value.timedOut, true);
    assert.equal(inner.calls[1]?.options.cwd, '/work');
    const error = refusal(await runner.run('again', [], { ...opts, timeoutMs: 10 }));
    assert.equal(error.details['limit'], 'maxTotalMs');
    assert.equal(error.details['wallMs'], 1_000);
    assert.equal(inner.calls.length, 2);
  });

  it('keeps a timeout shorter than the time left', async () => {
    const { inner, runner } = setup({ maxTotalMs: 1_000 });
    await runner.run('a', [], { ...opts, timeoutMs: 250 });
    assert.equal(inner.calls[0]?.options.timeoutMs, 250);
  });

  it('cuts a missing timeout from the Runner default of 60 000 ms', async () => {
    const big = setup({ maxTotalMs: 600_000 });
    await big.runner.run('a', [], opts);
    assert.equal(big.inner.calls[0]?.options.timeoutMs, 60_000);
    const small = setup({ maxTotalMs: 1_500 });
    await small.runner.run('a', [], opts);
    assert.equal(small.inner.calls[0]?.options.timeoutMs, 1_500);
    assert.equal(opts.timeoutMs, undefined, 'the caller\'s options are not changed');
  });

  it('charges the time a run really took, even past its cut timeout', async () => {
    const clock = new FakeClock({ autoAdvance: true });
    const slow: Runner = {
      async run() {
        await clock.sleep(1_200); // a runner that overshoots its timeout, e.g. draining output
        return new FakeRunner(clock).run('x', [], opts);
      },
    };
    const runner = withRunLimits(slow, { maxTotalMs: 1_000, clock });
    assert.ok((await runner.run('x', [], opts)).ok);
    assert.equal(runner.usage().wallMs, 1_200);
    assert.equal(refusal(await runner.run('x', [], opts)).details['limit'], 'maxTotalMs');
  });

  it('maxTotalMs 0 refuses every run', async () => {
    const { inner, runner } = setup({ maxTotalMs: 0 });
    refusal(await runner.run('a', [], opts));
    assert.equal(inner.calls.length, 0);
  });

  it('does not count time between runs', async () => {
    const { clock, runner } = setup({ maxTotalMs: 100 }, [{ durationMs: 60 }]);
    await runner.run('a', [], opts);
    clock.advance(10_000);
    assert.ok((await runner.run('b', [], opts)).ok);
    assert.equal(runner.usage().wallMs, 60);
  });

  it('never records negative time when the clock goes back', async () => {
    let now = 5_000;
    const clock: Clock = { now: () => now, sleep: () => Promise.resolve() };
    const backwards: Runner = {
      async run() {
        now -= 3_000;
        return new FakeRunner(clock).run('x', [], opts);
      },
    };
    const runner = withRunLimits(backwards, { maxTotalMs: 100, clock });
    await runner.run('x', [], opts);
    assert.equal(runner.usage().wallMs, 0);
  });
});

describe('withRunLimits output bytes', () => {
  it('counts every byte written, including output past the run\'s own cap', async () => {
    const { runner } = setup({ maxOutputBytes: 6_000 }, [
      { stdout: 'abc', stdoutBytes: 5_000, stderr: 'e', stderrBytes: 10, truncated: true },
    ]);
    const result = await runner.run('noisy', [], { ...opts, maxOutputBytes: 3 });
    assert.ok(result.ok);
    assert.equal(result.value.truncated, true);
    assert.equal(runner.usage().outputBytes, 5_010);
  });

  it('refuses later runs once maxOutputBytes is used up, the cap itself included', async () => {
    const { inner, runner } = setup({ maxOutputBytes: 100 }, [{ stdoutBytes: 60, stderrBytes: 39 }, { stdoutBytes: 1 }]);
    assert.ok((await runner.run('a', [], opts)).ok);
    assert.ok((await runner.run('b', [], opts)).ok, '99 of 100 bytes leaves room');
    const error = refusal(await runner.run('c', [], opts));
    assert.equal(error.details['limit'], 'maxOutputBytes');
    assert.equal(error.details['outputBytes'], 100);
    assert.equal(inner.calls.length, 2);
  });

  it('falls back to the size of the captured text when a runner reports a broken count', async () => {
    const { runner } = setup({ maxOutputBytes: 1_000 }, [
      { stdout: 'héllo', stdoutBytes: Number.NaN, stderr: 'ab', stderrBytes: -4 },
      { stdout: 'x', stdoutBytes: 1.5, stderrBytes: Number.POSITIVE_INFINITY },
    ]);
    await runner.run('a', [], opts);
    assert.equal(runner.usage().outputBytes, 8);
    await runner.run('b', [], opts);
    assert.equal(runner.usage().outputBytes, 9);
  });
});

describe('withRunLimits concurrent runs', () => {
  it('counts a run when it starts, so concurrent calls cannot pass maxRuns together', async () => {
    const { clock, inner, runner } = setup({ maxRuns: 2 }, [{ durationMs: 100 }, { durationMs: 100 }], false);
    const runs = [runner.run('a', [], opts), runner.run('b', [], opts), runner.run('c', [], opts)];
    assert.deepEqual(runner.usage(), { runs: 2, running: 2, refused: 1, wallMs: 0, reservedMs: 0, outputBytes: 0 });
    await settle();
    clock.advance(100);
    const [a, b, c] = await Promise.all(runs);
    assert.ok(a?.ok && b?.ok);
    assert.equal(refusal(c!).details['limit'], 'maxRuns');
    assert.equal(inner.calls.length, 2);
    assert.deepEqual(runner.usage(), { runs: 2, running: 0, refused: 1, wallMs: 200, reservedMs: 0, outputBytes: 0 });
  });

  it('holds each in-flight run\'s timeout so concurrent runs share maxTotalMs', async () => {
    const { clock, inner, runner } = setup({ maxTotalMs: 1_000 }, [{ durationMs: 300 }, { durationMs: 5_000 }, { durationMs: 50 }], false);
    const a = runner.run('a', [], { ...opts, timeoutMs: 600 });
    const b = runner.run('b', [], { ...opts, timeoutMs: 600 });
    assert.equal(inner.calls[1]?.options.timeoutMs, 400, 'b gets what a does not hold');
    assert.equal(runner.usage().reservedMs, 1_000);
    const error = refusal(await runner.run('c', [], { ...opts, timeoutMs: 600 }));
    assert.equal(error.details['limit'], 'maxTotalMs');
    assert.equal(error.details['reservedMs'], 1_000);

    await settle();
    clock.advance(300); // a finishes early: its hold of 600 becomes 300 spent
    assert.ok((await a).ok);
    assert.deepEqual(runner.usage(), { runs: 2, running: 1, refused: 1, wallMs: 300, reservedMs: 400, outputBytes: 0 });
    const d = runner.run('d', [], { ...opts, timeoutMs: 600 });
    assert.equal(inner.calls[2]?.options.timeoutMs, 300);

    await settle();
    clock.advance(50); // d finishes on its own
    const dResult = await d;
    assert.ok(dResult.ok && !dResult.value.timedOut);
    clock.advance(50); // b stops at its cut timeout of 400
    const bResult = await b;
    assert.ok(bResult.ok && bResult.value.timedOut);
    assert.deepEqual(runner.usage(), { runs: 3, running: 0, refused: 1, wallMs: 750, reservedMs: 0, outputBytes: 0 });
  });

  it('lets runs already in flight together pass maxOutputBytes, then refuses the next', async () => {
    const steps = [{ durationMs: 10, stdoutBytes: 800 }, { durationMs: 10, stdoutBytes: 800 }];
    const { clock, runner } = setup({ maxOutputBytes: 1_000 }, steps, false);
    const both = Promise.all([runner.run('a', [], opts), runner.run('b', [], opts)]);
    await settle();
    clock.advance(10);
    for (const result of await both) assert.ok(result.ok);
    assert.equal(runner.usage().outputBytes, 1_600);
    assert.equal(refusal(await runner.run('c', [], opts)).details['limit'], 'maxOutputBytes');
  });
});

describe('withRunLimits programmer errors', () => {
  it('rethrows when the wrapped runner throws, without counting the run but charging its time', async () => {
    const boom = new TypeError('cwd must be a non-empty string');
    const clock = new FakeClock({ autoAdvance: true });
    const throwing: Runner = {
      async run() {
        await clock.sleep(5);
        throw boom;
      },
    };
    const runner = withRunLimits(throwing, { maxRuns: 1, maxTotalMs: 100, clock });
    await assert.rejects(runner.run('a', [], opts), (error) => error === boom);
    assert.deepEqual(runner.usage(), { runs: 0, running: 0, refused: 0, wallMs: 5, reservedMs: 0, outputBytes: 0 });
  });

  it('handles a runner that throws synchronously', async () => {
    // A fake clock: with the real one the call can cross a millisecond boundary and record wallMs: 1.
    const clock = new FakeClock({ start: 1_000 });
    const runner = withRunLimits({ run: () => { throw new RangeError('bad'); } }, { maxRuns: 1, maxTotalMs: 100, clock });
    await assert.rejects(runner.run('a', [], opts), RangeError);
    assert.deepEqual(runner.usage(), { runs: 0, running: 0, refused: 0, wallMs: 0, reservedMs: 0, outputBytes: 0 });
  });

  it('charges the time spent before a synchronous throw and releases the run slot', async () => {
    const clock = new FakeClock({ start: 1_000 });
    let calls = 0;
    const inner: Runner = {
      run(command, args, options) {
        calls += 1;
        if (calls === 1) {
          clock.advance(4);
          throw new RangeError('bad');
        }
        return new FakeRunner(clock).run(command, args, options);
      },
    };
    const runner = withRunLimits(inner, { maxRuns: 1, maxTotalMs: 100, clock });
    await assert.rejects(runner.run('a', [], opts), RangeError);
    assert.deepEqual(runner.usage(), { runs: 0, running: 0, refused: 0, wallMs: 4, reservedMs: 0, outputBytes: 0 });
    assert.ok((await runner.run('b', [], opts)).ok);
    assert.deepEqual(runner.usage(), { runs: 1, running: 0, refused: 0, wallMs: 4, reservedMs: 0, outputBytes: 0 });
  });

  it('throws a RangeError for a timeoutMs that is not a positive finite number, before counting', async () => {
    const { inner, runner } = setup({ maxRuns: 1, maxTotalMs: 1_000 });
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5' as unknown as number]) {
      await assert.rejects(runner.run('a', [], { ...opts, timeoutMs }), RangeError);
    }
    assert.equal(inner.calls.length, 0);
    assert.deepEqual(runner.usage(), { runs: 0, running: 0, refused: 0, wallMs: 0, reservedMs: 0, outputBytes: 0 });
  });

  it('throws a RangeError naming the value for invalid limits', () => {
    const runner = new FakeRunner(new FakeClock());
    const bad = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '5', null];
    for (const name of ['maxRuns', 'maxTotalMs', 'maxOutputBytes'] as const) {
      for (const value of bad) {
        assert.throws(
          () => withRunLimits(runner, { [name]: value as number }),
          (error: unknown) => error instanceof RangeError && error.message.includes(name) && error.message.includes(String(value)),
          `${name}: ${String(value)}`,
        );
      }
    }
  });

  it('throws a TypeError for a missing runner or clock', () => {
    assert.throws(() => withRunLimits(undefined as unknown as Runner), TypeError);
    assert.throws(() => withRunLimits({} as Runner), TypeError);
    assert.throws(() => withRunLimits(new FakeRunner(new FakeClock()), { clock: {} as Clock }), TypeError);
  });
});

describe('withRunLimits with the local runner', () => {
  it('records real output and refuses the run past maxRuns', async () => {
    const runner = withRunLimits(createLocalRunner(), { maxRuns: 1, maxTotalMs: 30_000 });
    const result = await runner.run(process.execPath, ['-e', 'process.stdout.write("hi"); process.stderr.write("!")'], { cwd: tmpdir() });
    assert.ok(result.ok);
    assert.equal(result.value.stdout, 'hi');
    assert.equal(runner.usage().outputBytes, 3);
    assert.ok(runner.usage().wallMs >= 0);
    refusal(await runner.run(process.execPath, ['--version'], { cwd: tmpdir() }));
  });
});
