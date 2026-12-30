import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fuzz, type FuzzCorpus } from '../../test/helpers/fuzz.ts';
import { extractJson } from './json.ts';

// A marker planted in the seeds and tokens; issue messages must never contain any part of it.
const MARKER = 'QXZJ';
const MARKER_PARTS = /QX|XZ|ZJ/;
// Long whitespace after a fence marker: the info-string pattern must stay linear on it.
const PADDING = ' \t'.repeat(15_000);

const seeds = [
  `{"label":"bug","score":0.9,"note":"${MARKER}"}`,
  `Here you go:\n\n\`\`\`json\n{"label":"feature","tags":["${MARKER}",1,null]}\n\`\`\`\nThanks, ${MARKER}.`,
  `~~~\r\n[1, 2, {"a": null, "b": [true, false]}]\r\n~~~`,
  `\`\`\`\`json\n{"a":"\`\`\`"}\n\`\`\`\`\``,
  `\`\`\`json\n{"a":1}\n\`\`\`\n${MARKER}\n\`\`\`json\n{"a":2}\n\`\`\``,
  `\`\`\`json\n{"unclosed":"${MARKER}"}`,
  `\uFEFF  [true, false, null, -0, 1e3, "\\u00e9${MARKER}"]  `,
  `{"__proto__": {"polluted": "${MARKER}"}, "constructor": {"prototype": {"polluted": 1}}}`,
  `${'['.repeat(400)}"${MARKER}"${']'.repeat(400)}`,
  `Sure:\n\`\`\`json${PADDING}\n{"a":"${MARKER}"}\n\`\`\`${PADDING}\n`,
  `~~~${PADDING}json\n{"a":1}\n~~~\n`,
];

const corpus: FuzzCorpus = {
  seeds,
  tokens: [MARKER, '```', '~~~', '```json', '\n```\n', '\n~~~\n', '{"a":', '[1,', '"x"', ' '.repeat(64), '\t'.repeat(64)],
  maxLength: 65_536,
};

const MESSAGES = [/^the answer is not a JSON value or a single fenced JSON code block$/, /^expected one JSON value, found \d+ code blocks$/];

function checkPrototypes(): string | undefined {
  const probe: Record<string, unknown> = {};
  return probe['polluted'] === undefined && probe['prototype'] === undefined ? undefined : 'Object.prototype was changed';
}

/** The whole answer as JSON, the way extractJson reads it first; undefined when it does not parse. */
function wholeJson(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text.replace(/^\uFEFF/, '').trim()) as unknown };
  } catch {
    return undefined;
  }
}

test('fuzz: extractJson never throws, stays fast and never quotes the answer', () => {
  const reached = new Set<string>();
  const report = fuzz({
    ...corpus,
    name: 'extractJson',
    iterations: 3000,
    seed: 20261230,
    timeLimitMs: 100,
    target: (input) => {
      const result = extractJson(input);
      const whole = wholeJson(input);
      if (result.ok) {
        reached.add(whole ? 'whole' : 'fenced');
        // The whole answer is tried first, so when it parses the result must be exactly that value.
        if (whole && JSON.stringify(whole.value) !== JSON.stringify(result.value)) return 'did not return the whole answer as JSON';
        return checkPrototypes();
      }
      if (whole) return 'refused an answer that is JSON as a whole';
      const issue = result.error;
      reached.add(issue.message.startsWith('expected one') ? 'several blocks' : 'invalid');
      if (issue.code !== 'invalid_json' || issue.path !== '') return `unexpected issue ${issue.code} at "${issue.path}"`;
      if (!MESSAGES.some((pattern) => pattern.test(issue.message)) || MARKER_PARTS.test(issue.message)) {
        return `issue message may quote the answer: ${JSON.stringify(issue.message.slice(0, 200))}`;
      }
      return checkPrototypes();
    },
  });
  assert.equal(report.failure, undefined);
  assert.deepEqual([...reached].sort(), ['fenced', 'invalid', 'several blocks', 'whole']);
});
