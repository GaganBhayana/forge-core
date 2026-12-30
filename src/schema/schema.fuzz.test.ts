import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fuzz, type FuzzCorpus } from '../../test/helpers/fuzz.ts';
import { array, boolean, enumOf, literal, nullable, number, object, optional, parse, string, type SchemaIssueCode } from './schema.ts';

// A marker planted in the seeds and tokens. Issue messages describe the problem in the
// schema's own words, so they must never contain any part of it.
const MARKER = 'QXZJ';
const MARKER_PARTS = /QX|XZ|ZJ/;

const rule = object(
  {
    id: string({ min: 1, max: 20, pattern: /[a-z][a-z0-9-]*/ }),
    severity: enumOf(['low', 'medium', 'high']),
    weight: optional(number({ min: 0, max: 10 })),
    paths: optional(array(string({ max: 40 }), { max: 4 })),
  },
  { unknownKeys: 'reject' },
);

const policy = object({
  version: literal(1),
  name: string({ max: 30 }),
  enabled: boolean(),
  limit: optional(number({ int: true, min: -5, max: 100 })),
  owner: nullable(object({ login: string(), id: number({ int: true }) })),
  rules: array(rule, { min: 1, max: 6 }),
  matrix: optional(array(array(nullable(number())), { max: 3 })),
  // A computed key makes "__proto__" a real key of the shape, not the shape's prototype.
  ['__proto__']: optional(string()),
});

const seeds = [
  `{"version":1,"name":"${MARKER}","enabled":true,"owner":null,"rules":[{"id":"a-1","severity":"low"}]}`,
  `{"version":1,"name":"p","enabled":false,"limit":7,"owner":{"login":"${MARKER}","id":3},` +
    `"rules":[{"id":"x","severity":"high","weight":2.5,"paths":["src/${MARKER}","b"]},{"id":"y2","severity":"medium"}],` +
    `"matrix":[[1,null],[],[2.5]],"extra":{"ignored":"${MARKER}"}}`,
  `{"version":2,"name":7,"enabled":"true","limit":1.5,"owner":{"login":1},"rules":[],"matrix":[["${MARKER}"]]}`,
  `{"version":1,"name":"n","enabled":true,"owner":null,"rules":[{"id":"${MARKER}","severity":"${MARKER}","weight":11,` +
    `"paths":["a","b","c","d","e"],"${MARKER}":1},{"id":"","severity":"low"}]}`,
  `{"__proto__":"${MARKER}","version":1,"name":"n","enabled":true,"owner":{"__proto__":{"polluted":"${MARKER}"},"login":"l","id":1},` +
    `"rules":[{"id":"a","severity":"low","__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}}}]}`,
  `{"version":1,"name":"n","enabled":true,"owner":null,"rules":[{"id":"a","severity":"low"}],` +
    `"deep":${'['.repeat(300)}"${MARKER}"${']'.repeat(300)},"matrix":[${'['.repeat(40)}1${']'.repeat(40)}]}`,
  `[{"version":1}]`,
  `null`,
];

const corpus: FuzzCorpus = {
  seeds,
  tokens: [MARKER, `"${MARKER}"`, '{"id":"z","severity":"low"},', '"__proto__":', '[[', ']]', '1.5', '-1', '1e400', '{}', '[]'],
  maxLength: 8192,
};

const CODES: ReadonlySet<SchemaIssueCode> = new Set<SchemaIssueCode>([
  'invalid_type', 'too_small', 'too_big', 'not_integer', 'pattern', 'invalid_enum', 'invalid_literal', 'unknown_key',
]);
const MAX_ISSUES = 6;

function checkPrototypes(): string | undefined {
  const probe: Record<string, unknown> = {};
  return probe['polluted'] === undefined && probe['prototype'] === undefined ? undefined : 'Object.prototype was changed';
}

/** Checks a parsed value is a fresh tree of plain data: objects have `Object.prototype` and own data properties only. */
function checkPlain(value: unknown, input: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  if (value === input) return 'returned the input object instead of a copy';
  if (Array.isArray(value)) {
    const source = Array.isArray(input) ? input : [];
    for (const [i, item] of value.entries()) {
      const broken = checkPlain(item, source[i]);
      if (broken) return broken;
    }
    return undefined;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return 'object without Object.prototype';
  const source = (input ?? {}) as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) return 'key is not a plain enumerable property';
    const broken = checkPlain(descriptor.value, Object.hasOwn(source, key) ? source[key] : undefined);
    if (broken) return broken;
  }
  return undefined;
}

test('fuzz: parse never throws, caps its issues, copies what it accepts and never quotes the input', () => {
  const reached = new Set<string>();
  let parsedJson = 0;
  const report = fuzz({
    ...corpus,
    name: 'schema parse',
    // Most mutations break the JSON, and those cost little, so the run is long.
    iterations: 12_000,
    seed: 3012,
    timeLimitMs: 250,
    target: (input) => {
      let value: unknown;
      try {
        value = JSON.parse(input);
      } catch {
        return undefined;
      }
      parsedJson += 1;
      const result = parse(policy, value, { maxIssues: MAX_ISSUES });
      if (result.ok) {
        reached.add('ok');
        const broken = checkPlain(result.value, value);
        if (broken) return broken;
        // What parse returns is valid and comes back unchanged.
        const again = parse(policy, result.value);
        if (!again.ok || JSON.stringify(again.value) !== JSON.stringify(result.value)) return 'the parsed value does not parse to itself';
        return checkPrototypes();
      }
      const issues = result.error;
      if (issues.length < 1 || issues.length > MAX_ISSUES) return `${issues.length} issues, expected 1 to ${MAX_ISSUES}`;
      if (issues.length === MAX_ISSUES) reached.add('maxIssues');
      for (const issue of issues) {
        reached.add(issue.code);
        if (!CODES.has(issue.code)) return `unknown issue code ${String(issue.code)}`;
        if (typeof issue.path !== 'string') return 'issue path is not a string';
        // Paths name keys by design; messages may quote a number, never a string from the input.
        if (MARKER_PARTS.test(issue.message) || !/^[\x20-\x7e]{1,200}$/.test(issue.message)) {
          return `issue message may quote the input: ${JSON.stringify(issue.message.slice(0, 200))}`;
        }
      }
      return checkPrototypes();
    },
  });
  assert.equal(report.failure, undefined);
  assert.ok(parsedJson >= 1000, `only ${parsedJson} inputs were JSON`);
  // Every branch of the validator was reached, including the issue cap.
  assert.deepEqual([...reached].sort(), [...CODES, 'ok', 'maxIssues'].sort());
});
