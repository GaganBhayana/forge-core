import { test } from 'node:test';
import assert from 'node:assert/strict';
import { array, boolean, number, object, optional, string } from '../schema/schema.ts';
import { loadConfig } from './load.ts';

const policy = object(
  {
    checks: object({ tests: boolean(), ci: boolean() }),
    thresholds: object({ reviewNow: number({ min: 0, max: 100 }) }),
    labels: optional(array(string({ min: 1 }))),
  },
  { unknownKeys: 'reject' },
);

test('loads a config file that matches the schema', () => {
  const text = '# .proof.yml\nchecks:\n  tests: true\n  ci: false\nthresholds: {reviewNow: 70}\nlabels: [review-now, needs-info]\n';
  assert.deepEqual(loadConfig(text, policy), {
    ok: true,
    value: { checks: { tests: true, ci: false }, thresholds: { reviewNow: 70 }, labels: ['review-now', 'needs-info'] },
  });
});

test('reports YAML errors with their location', () => {
  const loaded = loadConfig('checks:\n  tests: &t true\n', policy);
  assert.equal(loaded.ok, false);
  assert.ok(!loaded.ok && loaded.error.kind === 'yaml');
  assert.deepEqual([loaded.error.error.code, loaded.error.error.line, loaded.error.error.column], ['anchor', 2, 10]);
});

test('reports schema issues by path', () => {
  const loaded = loadConfig('checks: {tests: yes, ci: true}\nthresholds: {reviewNow: 170}\nextra: 1', policy);
  assert.ok(!loaded.ok && loaded.error.kind === 'schema');
  assert.deepEqual(
    loaded.error.issues.map((issue) => [issue.code, issue.path]),
    [['invalid_type', 'checks.tests'], ['too_big', 'thresholds.reviewNow'], ['unknown_key', 'extra']],
  );
});

test('passes the YAML limits and issue cap through', () => {
  const tooDeep = loadConfig('checks: {tests: true, ci: true}\nthresholds: {reviewNow: 1}', policy, { maxDepth: 1 });
  assert.ok(!tooDeep.ok && tooDeep.error.kind === 'yaml' && tooDeep.error.error.code === 'too_deep');
  const capped = loadConfig('a: 1\nb: 2\nc: 3', policy, { maxIssues: 1 });
  assert.ok(!capped.ok && capped.error.kind === 'schema' && capped.error.issues.length === 1);
});

test('an empty file is null, which an object schema rejects', () => {
  const loaded = loadConfig('# nothing yet\n', policy);
  assert.ok(!loaded.ok && loaded.error.kind === 'schema');
  assert.equal(loaded.error.issues[0]?.path, '');
});
