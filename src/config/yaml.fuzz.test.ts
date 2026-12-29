import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fuzz, type FuzzCorpus } from '../../test/helpers/fuzz.ts';
import { array, boolean, enumOf, nullable, number, object, optional, string } from '../schema/schema.ts';
import { loadConfig } from './load.ts';
import { parseYaml, YAML_LIMITS, type YamlError, type YamlValue } from './yaml.ts';

// A marker planted in every seed and in the token list. Error messages must never contain it,
// or any part of it, because they must never quote the input.
const MARKER = 'QXZJ';
const MARKER_PARTS = /QX|XZ|ZJ/;

const seeds = [
  '',
  `# ${MARKER} config\nname: ${MARKER}\nenabled: true\nlimit: 10\n`,
  `checks:\n  tests: true\n  ci: false\nthresholds: {reviewNow: 70, ${MARKER}: 1}\nlabels: [review-now, "${MARKER} x"]\n`,
  `- ${MARKER}\n- 'it''s ${MARKER}'\n- "\\t\\u00e9${MARKER}\\U0001F600"\n- [a, {b: ${MARKER}}, []]\n`,
  `rules:\n  - name: ${MARKER}\n    weight: -1.5e3\n  -\n    nested:\n      - - deep ${MARKER}\n`,
  `---\nlit: |\n  ${MARKER} one\n    two\n\nfold: >-\n  ${MARKER}\n  three\n...\n`,
  `"quoted ${MARKER}": 0x1F\n'${MARKER}': 0o17\nplain: ${MARKER}#not-comment # comment\nurl: https://${MARKER}.io:8080/a\n`,
  `__proto__:\n  polluted: ${MARKER}\nconstructor: {prototype: ${MARKER}}\n`,
  `a:\n- ${MARKER}\n- b\nc: ~\nd: null\ne: 9007199254740991\n`,
];

const corpus: FuzzCorpus = { seeds, tokens: [MARKER, `${MARKER}: `, `- ${MARKER}`, `"${MARKER}`], maxLength: 8192 };

/** Checks a parsed value is plain JSON: finite numbers, own enumerable keys, plain prototypes, within the depth limit. */
function checkValue(value: YamlValue, depth: number, maxDepth: number): string | undefined {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? undefined : 'non-finite number';
  if (depth >= maxDepth) return `value is nested deeper than ${maxDepth}`;
  if (Array.isArray(value)) {
    for (const item of value) {
      const broken = checkValue(item, depth + 1, maxDepth);
      if (broken) return broken;
    }
    return undefined;
  }
  if (typeof value !== 'object') return `unexpected ${typeof value}`;
  if (Object.getPrototypeOf(value) !== Object.prototype) return 'mapping without Object.prototype';
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) return 'mapping key is not a plain enumerable property';
    const broken = checkValue(descriptor.value as YamlValue, depth + 1, maxDepth);
    if (broken) return broken;
  }
  return undefined;
}

/** True when `message` could only have come from the parser: printable ASCII, short and without the marker. */
function quotesInput(message: string): boolean {
  return MARKER_PARTS.test(message) || !/^[\x20-\x7e]{1,200}$/.test(message);
}

function checkYamlError(error: YamlError, input: string): string | undefined {
  if (quotesInput(error.message)) return `error message may quote the input: ${JSON.stringify(error.message)}`;
  const lines = input.split(/\r\n|\r|\n/).length;
  if (!Number.isSafeInteger(error.line) || error.line < 1 || error.line > lines) return `line ${error.line} is outside 1..${lines}`;
  if (!Number.isSafeInteger(error.column) || error.column < 1) return `column ${error.column} is not positive`;
  return undefined;
}

function checkPrototypes(): string | undefined {
  const probe: Record<string, unknown> = {};
  return probe['polluted'] === undefined && probe['prototype'] === undefined ? undefined : 'Object.prototype was changed';
}

// Small limits so mutations reach them; the defaults are checked by a separate target.
const options = { maxBytes: 4096, maxDepth: 6, maxLineLength: 512 };

test('fuzz: parseYaml never throws, stays fast, returns plain JSON and never quotes the input', () => {
  const report = fuzz({
    ...corpus,
    name: 'parseYaml',
    iterations: 6000,
    seed: 20261229,
    timeLimitMs: 250,
    target: (input) => {
      const parsed = parseYaml(input, options);
      const broken = parsed.ok ? checkValue(parsed.value, 0, options.maxDepth) : checkYamlError(parsed.error, input);
      if (broken) return broken;
      const again = parseYaml(input, options);
      if (JSON.stringify(again) !== JSON.stringify(parsed)) return 'parsing the same text twice gave different results';
      return checkPrototypes();
    },
  });
  assert.equal(report.failure, undefined);
});

// Seeds at the edge of the default limits, so mutations cross them: a value line a few characters
// under maxLineLength (a duplicated slice or repeated token pushes it over) and nesting one level
// under maxDepth (a repeated "[" or "- " pushes it over).
const longLine = `long: ${MARKER}${'x'.repeat(YAML_LIMITS.maxLineLength - 40)}\n`;
const nearLimitSeeds = [
  longLine,
  `${'- '.repeat(YAML_LIMITS.maxDepth - 1)}${MARKER}\n`,
  `deep: ${'['.repeat(YAML_LIMITS.maxDepth - 2)}${MARKER}${']'.repeat(YAML_LIMITS.maxDepth - 2)}\n`,
  `${longLine}${seeds[2]}${longLine}`,
];

test('fuzz: parseYaml with the default limits on long, repetitive input', () => {
  const reached = new Set<string>();
  let longest = 0;
  const report = fuzz({
    ...corpus,
    seeds: [...seeds, ...nearLimitSeeds],
    maxLength: 65_536,
    name: 'parseYaml (default limits)',
    iterations: 2000,
    seed: 7,
    timeLimitMs: 250,
    target: (input) => {
      longest = Math.max(longest, input.length);
      const parsed = parseYaml(input);
      if (!parsed.ok) reached.add(parsed.error.code);
      return parsed.ok ? checkValue(parsed.value, 0, YAML_LIMITS.maxDepth) : checkYamlError(parsed.error, input);
    },
  });
  assert.equal(report.failure, undefined);
  // The run must actually reach the default limits, or it says nothing about them.
  assert.ok(reached.has('line_too_long'), 'some input crossed maxLineLength');
  assert.ok(reached.has('too_deep'), 'some input crossed maxDepth');
  assert.ok(longest > 2 * YAML_LIMITS.maxLineLength, `longest input was ${longest} code units`);
});

const policy = object(
  {
    name: optional(string({ min: 1, max: 40, pattern: /[a-z-]+/ })),
    enabled: optional(boolean()),
    limit: optional(number({ min: 0, max: 100, int: true })),
    mode: optional(enumOf(['strict', 'lenient'])),
    labels: optional(array(string({ max: 50 }), { max: 5 })),
    checks: optional(object({ tests: boolean(), ci: optional(nullable(boolean())) })),
    rules: optional(array(object({ name: string(), weight: optional(number()) }))),
  },
  { unknownKeys: 'reject' },
);

test('fuzz: loadConfig never throws and its errors never quote the input', () => {
  const report = fuzz({
    ...corpus,
    name: 'loadConfig',
    iterations: 4000,
    seed: 4242,
    timeLimitMs: 250,
    target: (input) => {
      const loaded = loadConfig(input, policy, { ...options, maxIssues: 20 });
      if (loaded.ok) return checkPrototypes();
      if (loaded.error.kind === 'yaml') return checkYamlError(loaded.error.error, input);
      if (loaded.error.issues.length < 1 || loaded.error.issues.length > 20) return `${loaded.error.issues.length} issues`;
      for (const issue of loaded.error.issues) {
        // Paths name the keys by design; messages describe the problem in the schema's own words.
        if (quotesInput(issue.message)) return `issue message may quote the input: ${JSON.stringify(issue.message)}`;
      }
      return checkPrototypes();
    },
  });
  assert.equal(report.failure, undefined);
});
