import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatFuzzFailure, fuzz, fuzzAsync, fuzzInput, runFuzz, runFuzzAsync, seedFromEnv, type FuzzCorpus, type FuzzFailure } from './fuzz.ts';

const corpus: FuzzCorpus = { seeds: ['key: value', '- [a, b]'], tokens: ['BOOM'], maxLength: 512 };

function inputsOf(seed: number, iterations: number): string[] {
  const seen: string[] = [];
  runFuzz({ ...corpus, name: 'collect', iterations, seed, target: (input) => void seen.push(input) });
  return seen;
}

test('the same seed gives the same inputs, starting with the seeds themselves', () => {
  const first = inputsOf(99, 300);
  assert.deepEqual(inputsOf(99, 300), first);
  assert.notDeepEqual(inputsOf(100, 300), first);
  assert.deepEqual(first.slice(0, 2), corpus.seeds);
  assert.ok(new Set(first).size > 200, 'mutations should give mostly distinct inputs');
});

test('fuzzInput replays any iteration without running the ones before it', () => {
  const inputs = inputsOf(7, 200);
  for (const iteration of [0, 1, 2, 57, 199]) assert.equal(fuzzInput(corpus, 7, iteration), inputs[iteration]);
});

test('inputs stay within maxLength and reach awkward characters', () => {
  const inputs = inputsOf(3, 3000);
  assert.ok(inputs.every((input) => input.length <= 512));
  assert.ok(inputs.some((input) => input.includes('\0')), 'NUL');
  assert.ok(inputs.some((input) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(input)), 'lone surrogate');
  assert.ok(inputs.some((input) => input.length === 512), 'cut at maxLength');
  assert.ok(inputs.some((input) => input === ''), 'empty input');
});

test('a planted throwing target is reported with a seed and iteration that replay it', () => {
  const target = (input: string): void => {
    if (input.includes('BOOM')) throw new TypeError('planted bug');
  };
  const report = runFuzz({ ...corpus, name: 'planted', iterations: 5000, seed: 2026, target });
  const failure = report.failure;
  assert.ok(failure, 'the planted bug should be found');
  assert.equal(failure.kind, 'throw');
  assert.equal(failure.message, 'TypeError: planted bug');
  assert.equal(failure.seed, 2026);
  assert.equal(report.iterations, failure.iteration + 1);
  const replayed = fuzzInput(corpus, failure.seed, failure.iteration);
  assert.equal(replayed, failure.input);
  assert.throws(() => target(replayed), /planted bug/);

  const thrown = (() => {
    try {
      fuzz({ ...corpus, name: 'planted', iterations: 5000, seed: 2026, target });
    } catch (error) {
      return error as Error;
    }
    return undefined;
  })();
  assert.ok(thrown instanceof Error);
  assert.match(thrown.message, /fuzz target "planted" failed \(throw\): TypeError: planted bug/);
  assert.ok(thrown.message.includes(`fuzzInput(corpus, 2026, ${failure.iteration})`));
  assert.ok(thrown.message.includes('FUZZ_SEED=2026'));
});

test('a returned description is an invariant failure, and non-errors thrown are reported', () => {
  const broken = runFuzz({ ...corpus, name: 'invariant', iterations: 10, target: (input) => (input.startsWith('-') ? 'starts with a dash' : undefined) });
  assert.equal(broken.failure?.kind, 'invariant');
  assert.equal(broken.failure?.message, 'starts with a dash');
  assert.equal(broken.failure?.iteration, 1);
  const odd = runFuzz({ ...corpus, name: 'odd', iterations: 1, target: () => {
    throw 'text';
  } });
  assert.equal(odd.failure?.message, 'non-error thrown: text');
});

test('a call slower than the time limit fails, measured on the given clock', () => {
  let now = 0;
  const report = runFuzz({
    ...corpus,
    name: 'slow',
    iterations: 50,
    timeLimitMs: 20,
    clock: () => now,
    target: (input) => {
      now += input.includes('[') ? 25 : 1;
    },
  });
  assert.equal(report.failure?.kind, 'slow');
  assert.equal(report.failure?.iteration, 1);
  assert.equal(report.failure?.elapsedMs, 25);
  assert.equal(report.failure?.message, 'took 25.0 ms or more on each of 3 tries, limit 20 ms');
});

test('a one-off slow call is timed again and not reported; a call slow every time is', () => {
  // Shared CI runners pause a process now and then; only a call that is slow on every try is a finding.
  let now = 0;
  let calls = 0;
  const spike = runFuzz({
    ...corpus,
    name: 'spike',
    iterations: 5,
    timeLimitMs: 20,
    clock: () => now,
    target: () => {
      calls++;
      now += calls === 3 ? 500 : 1;
    },
  });
  assert.equal(spike.failure, undefined);
  assert.equal(calls, 6, 'the slow call is timed once more');

  const tries: number[] = [];
  const slow = runFuzz({
    ...corpus,
    name: 'slow every time',
    iterations: 5,
    timeLimitMs: 20,
    clock: () => now,
    target: (input) => {
      if (input !== corpus.seeds[1]) return;
      const took = [30, 40, 25][tries.length] ?? 1;
      tries.push(took);
      now += took;
    },
  });
  assert.deepEqual(tries, [30, 40, 25]);
  assert.equal(slow.failure?.kind, 'slow');
  assert.equal(slow.failure?.iteration, 1);
  assert.equal(slow.failure?.elapsedMs, 25, 'the fastest of the three tries');
  assert.equal(slow.failure?.message, 'took 25.0 ms or more on each of 3 tries, limit 20 ms');
});

test('a clean run reports every iteration and no failure', () => {
  const report = fuzz({ ...corpus, name: 'clean', iterations: 100, target: () => undefined });
  assert.deepEqual([report.iterations, report.failure, report.seed], [100, undefined, 1]);
});

test('FUZZ_SEED in the environment replaces the seed', (t) => {
  const saved = process.env['FUZZ_SEED'];
  t.after(() => {
    if (saved === undefined) delete process.env['FUZZ_SEED'];
    else process.env['FUZZ_SEED'] = saved;
  });
  process.env['FUZZ_SEED'] = '31337';
  assert.equal(fuzz({ ...corpus, name: 'env', iterations: 3, seed: 5, target: () => undefined }).seed, 31337);
  process.env['FUZZ_SEED'] = 'abc';
  assert.throws(() => seedFromEnv(), RangeError);
  process.env['FUZZ_SEED'] = '';
  assert.equal(seedFromEnv(9), 9);
});

test('invalid options throw', () => {
  const target = (): undefined => undefined;
  assert.throws(() => runFuzz({ seeds: [], name: 'x', iterations: 1, target }), RangeError);
  assert.throws(() => runFuzz({ ...corpus, name: 'x', iterations: 0, target }), RangeError);
  assert.throws(() => runFuzz({ ...corpus, name: 'x', iterations: 1, seed: -1, target }), RangeError);
  assert.throws(() => runFuzz({ ...corpus, name: 'x', iterations: 1, seed: 2 ** 32, target }), RangeError);
  assert.throws(() => runFuzz({ ...corpus, name: 'x', iterations: 1, timeLimitMs: 0, target }), RangeError);
  assert.throws(() => fuzzInput({ ...corpus, maxLength: 0 }, 1, 1), RangeError);
  assert.throws(() => fuzzInput(corpus, 1, -1), RangeError);
});

test('formatted failures escape invisible characters and cut long inputs', () => {
  const failure: FuzzFailure = { name: 'f', seed: 1, iteration: 4, kind: 'throw', message: 'm', input: 'a\u2028b\u202e\0', elapsedMs: 0 };
  const text = formatFuzzFailure(failure);
  assert.ok(text.includes('input: "a\\u2028b\\u202e\\u0000"'), text);
  assert.match(text, /^[\x20-\x7e\n]*$/);
  const long = formatFuzzFailure({ ...failure, input: 'x'.repeat(5000) });
  assert.ok(long.includes('… (5000 code units; replay for all of it)'));
  assert.ok(long.length < 2400);
});

test('formatted failures escape the message and name too, and never cut an escape in half', () => {
  // A message can quote the input (that is what some invariants look for), so it is as untrusted as the input.
  const failure: FuzzFailure = { name: 'n\u202e', seed: 1, iteration: 4, kind: 'invariant', message: `leaked "x\u2028\u202e\nfake: line"`, input: '', elapsedMs: 0 };
  const text = formatFuzzFailure(failure);
  assert.match(text, /^[\x20-\x7e\n]*$/);
  assert.equal(text.split('\n').length, 3, text);
  assert.ok(text.includes('fuzz target "n\\u202e" failed (invariant): leaked "x\\u2028\\u202e\\u000afake: line"'), text);
  assert.ok(formatFuzzFailure({ ...failure, message: 'm'.repeat(5000) }).length < 2400);
  for (const pad of [0, 1, 2, 3, 4, 5]) {
    const shown = formatFuzzFailure({ ...failure, input: 'x'.repeat(pad) + '\u00e9'.repeat(1000) }).split('input: ')[1] as string;
    const head = shown.split('…')[0] as string;
    assert.match(head, /^"x*(?:\\u00e9)+$/, `pad ${pad}: ${head.slice(-12)}`);
  }
});

test('an async target gets the same inputs, and a planted rejection replays', async () => {
  const seen: string[] = [];
  await runFuzzAsync({ ...corpus, name: 'collect', iterations: 300, seed: 99, target: async (input) => void seen.push(input) });
  assert.deepEqual(seen, inputsOf(99, 300));

  const target = async (input: string): Promise<void> => {
    await Promise.resolve();
    if (input.includes('BOOM')) throw new TypeError('planted async bug');
  };
  const report = await runFuzzAsync({ ...corpus, name: 'planted', iterations: 5000, seed: 2026, target });
  const sync = runFuzz({ ...corpus, name: 'planted', iterations: 5000, seed: 2026, target: (input) => {
    if (input.includes('BOOM')) throw new TypeError('planted async bug');
  } });
  assert.equal(report.failure?.kind, 'throw');
  assert.equal(report.failure?.message, 'TypeError: planted async bug');
  assert.equal(report.failure?.iteration, sync.failure?.iteration);
  assert.equal(fuzzInput(corpus, 2026, report.failure?.iteration ?? -1), report.failure?.input);
  await assert.rejects(fuzzAsync({ ...corpus, name: 'planted', iterations: 5000, seed: 2026, target }), /fuzz target "planted" failed \(throw\)/);
});

test('an async target fails on a returned description and on a call slow on every try', async () => {
  const broken = await runFuzzAsync({ ...corpus, name: 'invariant', iterations: 10, target: async (input) => (input.startsWith('-') ? 'dash' : undefined) });
  assert.deepEqual([broken.failure?.kind, broken.failure?.message, broken.failure?.iteration], ['invariant', 'dash', 1]);
  let now = 0;
  let calls = 0;
  const slow = await runFuzzAsync({
    ...corpus,
    name: 'slow',
    iterations: 5,
    timeLimitMs: 20,
    clock: () => now,
    target: async (input) => {
      if (input !== corpus.seeds[1]) return;
      calls++;
      now += 30;
    },
  });
  assert.equal(slow.failure?.kind, 'slow');
  assert.equal(calls, 3, 'timed on all three tries');
  assert.equal((await fuzzAsync({ ...corpus, name: 'clean', iterations: 20, target: async () => undefined })).iterations, 20);
  await assert.rejects(runFuzzAsync({ ...corpus, name: 'x', iterations: 0, target: async () => undefined }), RangeError);
});
