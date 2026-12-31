/**
 * A small seeded mutation fuzzer for tests, with no dependencies.
 *
 * Every input is a pure function of the run seed and the iteration number: iterations
 * `0 … seeds.length - 1` are the seeds themselves, and each later one is a random seed with
 * one to four mutations applied, drawn from a generator seeded with `(runSeed, iteration)`.
 * So a failure is replayed exactly by {@link fuzzInput} with the reported seed and iteration,
 * or by running the whole test again with `FUZZ_SEED=<seed>`.
 *
 * Targets are deterministic, and synchronous unless run with {@link runFuzzAsync}. A target fails by throwing or by returning a string
 * that says which invariant broke; a call slower than `timeLimitMs` also fails. Slow calls cannot be
 * interrupted, so the time is measured after the call returns. A slow call is timed again up to
 * {@link SLOW_TRIES} times in all and fails only if every try is over the limit, so a one-off pause
 * of a shared CI runner (garbage collection, another test process) is not reported as a finding.
 */

/** What the fuzzer mutates and how large inputs may grow. */
export interface FuzzCorpus {
  /** Valid or interesting inputs to start from; at least one. */
  readonly seeds: readonly string[];
  /** Extra tokens to insert and repeat, on top of {@link DEFAULT_TOKENS}. */
  readonly tokens?: readonly string[];
  /** Longest input in UTF-16 code units; longer mutations are cut. Defaults to 4096. */
  readonly maxLength?: number;
}

/** A target returns nothing (or `undefined`) when every invariant holds, or a description of the one that broke. */
export type FuzzTarget = (input: string) => string | undefined | void;

/** A {@link FuzzTarget} that returns a promise, for code behind an async interface such as an HTTP client. */
export type AsyncFuzzTarget = (input: string) => Promise<string | undefined | void>;

/** Options for {@link runFuzz} and {@link fuzz}. */
export interface FuzzOptions extends FuzzCorpus {
  /** Names the target in reports. */
  readonly name: string;
  /** Inputs to try, seeds included. */
  readonly iterations: number;
  /** Run seed, a 32-bit unsigned integer. `FUZZ_SEED` in the environment overrides it for {@link fuzz}. Defaults to 1. */
  readonly seed?: number;
  /** Slowest allowed call in milliseconds, on the fastest of {@link SLOW_TRIES} tries. Defaults to 1000. */
  readonly timeLimitMs?: number;
  readonly target: FuzzTarget;
  /** Milliseconds clock for the time limit; defaults to `performance.now`. */
  readonly clock?: () => number;
}

/** The first input that broke the target. */
export interface FuzzFailure {
  readonly name: string;
  readonly seed: number;
  readonly iteration: number;
  /** `throw` (the target threw), `invariant` (it returned a description) or `slow` (over the time limit). */
  readonly kind: 'throw' | 'invariant' | 'slow';
  /** The thrown error's message, the description returned, or the time taken. */
  readonly message: string;
  readonly input: string;
  /** Time of the call; for `slow`, the fastest of the tries. */
  readonly elapsedMs: number;
}

/** What one fuzz run did. */
export interface FuzzReport {
  readonly name: string;
  readonly seed: number;
  /** Inputs tried, the failing one included. */
  readonly iterations: number;
  readonly elapsedMs: number;
  readonly failure?: FuzzFailure;
}

/** Tokens every corpus gets: YAML and JSON syntax, whitespace and line breaks, and characters parsers often get wrong. */
export const DEFAULT_TOKENS: readonly string[] = [
  ':', ': ', '-', '- ', '#', ' #', ',', '[', ']', '{', '}', '"', "'", '\\', '|', '>', '|-', '>+', '&a', '*a', '!t', '%', '@', '`',
  '? ', '~', '---', '...', '<<', '__proto__', 'constructor', ' ', '  ', '\t', '\n', '\r', '\r\n', '\n  ', '\n- ', '\0', '\x1b',
  '\x7f', '\x85', '\xa0', '\ufeff', '\u200b', '\u200f', '\u202e', '\u2028', '\u2029', '\ufffe', '\uffff', '\ud800', '\udfff',
  '\u{1f600}', 'é', '0', '-0', '1e999', '0x', '0o9', '9007199254740993', '.inf', '.nan', 'true', 'null', '\\u', '\\x4', '\\U0011ffff',
];

/** Default run seed when neither the options nor `FUZZ_SEED` give one. */
export const DEFAULT_FUZZ_SEED = 1;

/** How many times in all a call over the time limit is timed before it counts as slow. */
export const SLOW_TRIES = 3;

const MAX_STACKED_MUTATIONS = 4;
const MAX_REPEAT = 600;

/** Mulberry32: a fast 32-bit generator; good enough for picking mutations, not for anything secret. */
function generator(state: number): () => number {
  let s = state >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Mixes the run seed and an iteration number into one 32-bit state (the murmur3 finaliser). */
function mix(seed: number, iteration: number): number {
  let h = (seed ^ Math.imul(iteration + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

interface Picker {
  readonly next: () => number;
  int(max: number): number;
  pick<T>(list: readonly T[]): T;
}

function picker(state: number): Picker {
  const next = generator(state);
  return {
    next,
    int: (max) => Math.floor(next() * max),
    pick: (list) => list[Math.floor(next() * list.length)] as (typeof list)[number],
  };
}

type Mutator = (input: string, r: Picker, corpus: Corpus) => string;

interface Corpus {
  readonly seeds: readonly string[];
  readonly tokens: readonly string[];
  readonly maxLength: number;
}

function at(input: string, r: Picker): number {
  return r.int(input.length + 1);
}

function slice(input: string, r: Picker): [start: number, end: number] {
  const start = r.int(input.length + 1);
  const end = start + r.int(Math.min(input.length - start, 64) + 1);
  return [start, end];
}

const MUTATORS: readonly Mutator[] = [
  // Flip one bit of a code unit; can make lone surrogates and control characters.
  (input, r) => {
    if (input.length === 0) return input;
    const i = r.int(input.length);
    return input.slice(0, i) + String.fromCharCode(input.charCodeAt(i) ^ (1 << r.int(16))) + input.slice(i + 1);
  },
  // Replace one code unit with a random one, mostly ASCII.
  (input, r) => {
    if (input.length === 0) return input;
    const i = r.int(input.length);
    const code = r.next() < 0.8 ? r.int(128) : r.int(0x10000);
    return input.slice(0, i) + String.fromCharCode(code) + input.slice(i + 1);
  },
  // Insert a token.
  (input, r, c) => {
    const i = at(input, r);
    return input.slice(0, i) + r.pick(c.tokens) + input.slice(i);
  },
  // Replace a slice with a token.
  (input, r, c) => {
    const [start, end] = slice(input, r);
    return input.slice(0, start) + r.pick(c.tokens) + input.slice(end);
  },
  // Delete a slice.
  (input, r) => {
    const [start, end] = slice(input, r);
    return input.slice(0, start) + input.slice(end);
  },
  // Duplicate a slice in place.
  (input, r) => {
    const [start, end] = slice(input, r);
    return input.slice(0, end) + input.slice(start, end) + input.slice(end);
  },
  // Splice: this input's head with another seed's tail.
  (input, r, c) => {
    const other = r.pick(c.seeds);
    return input.slice(0, at(input, r)) + other.slice(r.int(other.length + 1));
  },
  // Repeat a token many times: long runs and deep nesting.
  (input, r, c) => {
    const i = at(input, r);
    const count = 2 + r.int(r.next() < 0.7 ? 40 : MAX_REPEAT);
    return input.slice(0, i) + r.pick(c.tokens).repeat(count) + input.slice(i);
  },
  // Repeat a line, or indent it one more step.
  (input, r) => {
    const lines = input.split('\n');
    const i = r.int(lines.length);
    const line = lines[i] as string;
    lines.splice(i, 1, ...(r.next() < 0.5 ? [line, line] : [`  ${line}`]));
    return lines.join('\n');
  },
];

function toCorpus(options: FuzzCorpus): Corpus {
  if (options.seeds.length === 0) throw new RangeError('fuzz needs at least one seed');
  const maxLength = options.maxLength ?? 4096;
  if (!Number.isSafeInteger(maxLength) || maxLength < 1) throw new RangeError(`maxLength must be a positive integer, got ${maxLength}`);
  return { seeds: options.seeds, tokens: [...DEFAULT_TOKENS, ...(options.tokens ?? [])], maxLength };
}

function checkSeed(seed: number): number {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError(`seed must be a 32-bit unsigned integer, got ${seed}`);
  return seed;
}

function inputFor(corpus: Corpus, seed: number, iteration: number): string {
  if (iteration < corpus.seeds.length) return (corpus.seeds[iteration] as string).slice(0, corpus.maxLength);
  const r = picker(mix(seed, iteration));
  let input = r.pick(corpus.seeds);
  const steps = 1 + r.int(MAX_STACKED_MUTATIONS);
  for (let k = 0; k < steps; k++) input = r.pick(MUTATORS)(input, r, corpus).slice(0, corpus.maxLength);
  return input;
}

/** The input that iteration `iteration` of a run with `seed` tries; use it to replay a reported failure. */
export function fuzzInput(corpus: FuzzCorpus, seed: number, iteration: number): string {
  if (!Number.isSafeInteger(iteration) || iteration < 0) throw new RangeError(`iteration must be a non-negative integer, got ${iteration}`);
  return inputFor(toCorpus(corpus), checkSeed(seed), iteration);
}

/** Options for {@link runFuzzAsync} and {@link fuzzAsync}: {@link FuzzOptions} with an async target. */
export interface AsyncFuzzOptions extends Omit<FuzzOptions, 'target'> {
  readonly target: AsyncFuzzTarget;
}

interface Run {
  readonly corpus: Corpus;
  readonly seed: number;
  readonly timeLimitMs: number;
  readonly clock: () => number;
}

function startRun(options: Omit<FuzzOptions, 'target'>): Run {
  const corpus = toCorpus(options);
  const seed = checkSeed(options.seed ?? DEFAULT_FUZZ_SEED);
  const timeLimitMs = options.timeLimitMs ?? 1000;
  if (!Number.isSafeInteger(options.iterations) || options.iterations < 1) {
    throw new RangeError(`iterations must be a positive integer, got ${options.iterations}`);
  }
  if (!(timeLimitMs > 0)) throw new RangeError(`timeLimitMs must be positive, got ${timeLimitMs}`);
  return { corpus, seed, timeLimitMs, clock: options.clock ?? (() => performance.now()) };
}

type Outcome = { readonly kind?: FuzzFailure['kind']; readonly message: string };

function returned(broken: string | undefined | void): Outcome {
  return typeof broken === 'string' ? { kind: 'invariant', message: broken } : { message: '' };
}

function thrown(caught: unknown): Outcome {
  return { kind: 'throw', message: caught instanceof Error ? `${caught.name}: ${caught.message}` : `non-error thrown: ${String(caught)}` };
}

function slow(elapsedMs: number, timeLimitMs: number): Outcome {
  return { kind: 'slow', message: `took ${elapsedMs.toFixed(1)} ms or more on each of ${SLOW_TRIES} tries, limit ${timeLimitMs} ms` };
}

/** Runs the target over `iterations` inputs and stops at the first failure. Never throws for a failing target. */
export function runFuzz(options: FuzzOptions): FuzzReport {
  const run = startRun(options);
  const { corpus, seed, timeLimitMs, clock } = run;
  const started = clock();
  for (let iteration = 0; iteration < options.iterations; iteration++) {
    const input = inputFor(corpus, seed, iteration);
    const before = clock();
    let outcome: Outcome;
    try {
      outcome = returned(options.target(input));
    } catch (caught) {
      outcome = thrown(caught);
    }
    let elapsedMs = clock() - before;
    if (outcome.kind === undefined && elapsedMs > timeLimitMs) {
      elapsedMs = fastestRetry(options.target, input, clock, elapsedMs, timeLimitMs);
      if (elapsedMs > timeLimitMs) outcome = slow(elapsedMs, timeLimitMs);
    }
    if (outcome.kind !== undefined) return failed(options.name, run, started, { iteration, input, elapsedMs, ...outcome, kind: outcome.kind });
  }
  return { name: options.name, seed, iterations: options.iterations, elapsedMs: clock() - started };
}

/**
 * {@link runFuzz} for an async target: each call is awaited before the next starts, so inputs
 * and replay are the same as for a synchronous target. The time limit covers the awaited call.
 */
export async function runFuzzAsync(options: AsyncFuzzOptions): Promise<FuzzReport> {
  const run = startRun(options);
  const { corpus, seed, timeLimitMs, clock } = run;
  const started = clock();
  for (let iteration = 0; iteration < options.iterations; iteration++) {
    const input = inputFor(corpus, seed, iteration);
    const before = clock();
    let outcome: Outcome;
    try {
      outcome = returned(await options.target(input));
    } catch (caught) {
      outcome = thrown(caught);
    }
    let elapsedMs = clock() - before;
    if (outcome.kind === undefined && elapsedMs > timeLimitMs) {
      elapsedMs = await fastestRetryAsync(options.target, input, clock, elapsedMs, timeLimitMs);
      if (elapsedMs > timeLimitMs) outcome = slow(elapsedMs, timeLimitMs);
    }
    if (outcome.kind !== undefined) return failed(options.name, run, started, { iteration, input, elapsedMs, ...outcome, kind: outcome.kind });
  }
  return { name: options.name, seed, iterations: options.iterations, elapsedMs: clock() - started };
}

function failed(
  name: string,
  run: Run,
  started: number,
  found: Pick<FuzzFailure, 'iteration' | 'kind' | 'message' | 'input' | 'elapsedMs'>,
): FuzzReport {
  const failure: FuzzFailure = { name, seed: run.seed, ...found };
  return { name, seed: run.seed, iterations: found.iteration + 1, elapsedMs: run.clock() - started, failure };
}

/** Times `target(input)` again until a try is within the limit or {@link SLOW_TRIES} tries are done; returns the fastest. */
function fastestRetry(target: FuzzTarget, input: string, clock: () => number, first: number, timeLimitMs: number): number {
  let fastest = first;
  for (let attempt = 1; attempt < SLOW_TRIES && fastest > timeLimitMs; attempt++) {
    const before = clock();
    try {
      target(input);
    } catch {
      // The first try already passed; a deterministic target cannot fail now, and only the time matters here.
    }
    fastest = Math.min(fastest, clock() - before);
  }
  return fastest;
}

/** {@link fastestRetry} for an async target. */
async function fastestRetryAsync(target: AsyncFuzzTarget, input: string, clock: () => number, first: number, timeLimitMs: number): Promise<number> {
  let fastest = first;
  for (let attempt = 1; attempt < SLOW_TRIES && fastest > timeLimitMs; attempt++) {
    const before = clock();
    try {
      await target(input);
    } catch {
      // As in fastestRetry: only the time matters here.
    }
    fastest = Math.min(fastest, clock() - before);
  }
  return fastest;
}

const SHOWN_INPUT = 2000;
const SHOWN_MESSAGE = 300;
const SHOWN_NAME = 100;

/** Escapes everything outside printable ASCII as `\uXXXX`, so invisible and line-breaking characters show in logs. */
function escapeForLog(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** The longest start of escaped `text` of at most `max` characters that does not end inside an escape. */
function cutEscaped(text: string, max: number): string {
  let end = 0;
  for (const match of text.matchAll(/\\u[0-9a-f]{4}|\\[\s\S]|[\s\S]/g)) {
    if (end + match[0].length > max) break;
    end += match[0].length;
  }
  return text.slice(0, end);
}

/**
 * A failure as text for a test log: what broke, how to replay it, and the input as a JSON string.
 * The input, message and name are all escaped (a message may quote the input) and cut when long.
 */
export function formatFuzzFailure(failure: FuzzFailure): string {
  const json = escapeForLog(JSON.stringify(failure.input));
  const input = json.length > SHOWN_INPUT ? `${cutEscaped(json, SHOWN_INPUT)}… (${failure.input.length} code units; replay for all of it)` : json;
  const message = escapeForLog(failure.message);
  const shownMessage = message.length > SHOWN_MESSAGE ? `${cutEscaped(message, SHOWN_MESSAGE)}…` : message;
  return [
    `fuzz target "${cutEscaped(escapeForLog(failure.name), SHOWN_NAME)}" failed (${failure.kind}): ${shownMessage}`,
    `replay: fuzzInput(corpus, ${failure.seed}, ${failure.iteration}), or FUZZ_SEED=${failure.seed} for the whole run`,
    `input: ${input}`,
  ].join('\n');
}

/** The run seed from `FUZZ_SEED`, or `fallback` when it is not set. */
export function seedFromEnv(fallback: number = DEFAULT_FUZZ_SEED): number {
  const raw = process.env['FUZZ_SEED'];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new RangeError('FUZZ_SEED must be a 32-bit unsigned integer');
  return checkSeed(Number(raw));
}

/**
 * {@link runFuzz} for `node:test`: throws an `Error` holding {@link formatFuzzFailure}'s text on the
 * first failure, and returns the report otherwise. `FUZZ_SEED` in the environment replaces `options.seed`.
 */
export function fuzz(options: FuzzOptions): FuzzReport {
  const report = runFuzz({ ...options, seed: seedFromEnv(options.seed) });
  if (report.failure) throw new Error(formatFuzzFailure(report.failure));
  return report;
}

/** {@link fuzz} for an async target, built on {@link runFuzzAsync}. */
export async function fuzzAsync(options: AsyncFuzzOptions): Promise<FuzzReport> {
  const report = await runFuzzAsync({ ...options, seed: seedFromEnv(options.seed) });
  if (report.failure) throw new Error(formatFuzzFailure(report.failure));
  return report;
}
