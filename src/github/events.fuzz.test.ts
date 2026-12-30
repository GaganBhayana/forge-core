import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { fuzz, type FuzzCorpus } from '../../test/helpers/fuzz.ts';
import type { ForgeError } from '../util/errors.ts';
import type { Result } from '../util/result.ts';
import { KNOWN_EVENTS, isKnownEvent, parseWebhookEvent, type WebhookEvent, type WebhookParseFailureReason } from './events.ts';

// A marker planted in the seeds and tokens; error and issue messages must never contain any part of it.
const MARKER = 'QXZJ';
const MARKER_PARTS = /QX|XZ|ZJ/;
const DELIVERY = '72d3162e-cc78-11e3-81ab-4c9367dc0958';
// Small, so that some mutations cross it; the largest fixture is about 1.6 kB.
const MAX_BODY_BYTES = 2048;
const REASONS: ReadonlySet<WebhookParseFailureReason> = new Set<WebhookParseFailureReason>([
  'missing_event', 'invalid_event', 'missing_delivery', 'invalid_delivery', 'too_large', 'invalid_json', 'invalid_payload',
]);

const fixture = (name: string): string =>
  readFileSync(new URL(`../../test/fixtures/webhooks/${name}`, import.meta.url), 'utf8');

/** A fixture with the marker planted as the value of an unmodelled field, so it reaches `raw`. */
const marked = (name: string): string => fixture(name).replace('{', `{"note": "${MARKER}",`);

// Each input is the event header, a line break, the delivery header, a line break, then the body.
const delivery = (event: string, body: string, id: string = DELIVERY): string => `${event}\n${id}\n${body}`;
const seeds = [
  delivery('pull_request', marked('pull_request.opened.json')),
  delivery('issue_comment', marked('issue_comment.created.json')),
  delivery('check_suite', marked('check_suite.completed.json')),
  delivery('push', marked('push.json')),
  delivery('installation', marked('installation.created.json')),
  delivery('ping', marked('ping.json')),
  delivery('workflow_run', `{"action":"${MARKER}","deep":${'['.repeat(500)}${']'.repeat(500)}}`),
  delivery('pull_request', marked('pull_request.opened.json').replace('{', `{"__proto__": {"polluted": "${MARKER}"},`)),
  delivery('ping', `{"__proto__": {"polluted": 1}, "constructor": {"prototype": {"polluted": 1}}}`),
  delivery('push', `[{"ref": "${MARKER}"}]`),
  delivery(` Pull_Request ${MARKER}`, '{}'),
  delivery('ping', '{}', ' \t'),
];

const corpus: FuzzCorpus = {
  seeds,
  tokens: [MARKER, `"${MARKER}"`, 'pull_request\n', 'push', '"__proto__":', '{"id":1}', '"number": 1.5,', 'null', ' '.repeat(200)],
  maxLength: 8192,
};

function checkPrototypes(): string | undefined {
  const probe: Record<string, unknown> = {};
  return probe['polluted'] === undefined && probe['prototype'] === undefined ? undefined : 'Object.prototype was changed';
}

/** True when `text` may quote the input: not short printable ASCII, or holding part of the marker. */
function quotesInput(text: string): boolean {
  return MARKER_PARTS.test(text) || !/^[\x20-\x7e]{1,200}$/.test(text);
}

function split(input: string): [event: string, deliveryId: string, body: string] {
  const [event = '', deliveryId = '', ...rest] = input.split('\n');
  return [event, deliveryId, rest.join('\n')];
}

function checkError(error: ForgeError): string | undefined {
  const reason = error.details['reason'] as WebhookParseFailureReason;
  if (error.code !== 'INVALID_INPUT' || !REASONS.has(reason)) return `unexpected ${error.code} ${String(reason)}`;
  if (quotesInput(error.message)) return `error message may quote the input: ${JSON.stringify(error.message.slice(0, 200))}`;
  if (reason !== 'invalid_payload') return undefined;
  const issues = error.details['issues'];
  if (!Array.isArray(issues) || issues.length < 1 || issues.length > 20) return 'invalid_payload without 1 to 20 issues';
  for (const issue of issues as { message: string }[]) {
    if (quotesInput(issue.message)) return `issue message may quote the input: ${JSON.stringify(issue.message.slice(0, 200))}`;
  }
  return undefined;
}

function checkEvent(event: WebhookEvent, name: string, deliveryId: string): string | undefined {
  if (event.name !== name.trim() || event.deliveryId !== deliveryId.trim()) return 'the event name or delivery ID is not the trimmed header';
  if (event.type !== (isKnownEvent(event.name) ? event.name : 'unknown')) return `type ${event.type} for event ${event.name}`;
  if (typeof event.raw !== 'object' || event.raw === null || Array.isArray(event.raw)) return 'raw is not a JSON object';
  const action = event.raw['action'];
  if (event.action !== (typeof action === 'string' ? action : undefined)) return 'action is not the payload action';
  if (event.type !== 'unknown' && Object.getPrototypeOf(event.payload) !== Object.prototype) return 'payload without Object.prototype';
  return undefined;
}

const outcome = (result: Result<WebhookEvent, ForgeError>): string => (result.ok ? result.value.type : String(result.error.details['reason']));

test('fuzz: parseWebhookEvent never throws, keeps its caps and never quotes the delivery', () => {
  const reached = new Set<string>();
  const report = fuzz({
    ...corpus,
    name: 'parseWebhookEvent',
    iterations: 4000,
    seed: 30,
    timeLimitMs: 250,
    target: (input) => {
      const [name, deliveryId, body] = split(input);
      // Mixed-case header names, as some proxies send them; lookup is case-insensitive.
      const headers = { 'X-GitHub-Event': name, 'x-github-delivery': deliveryId };
      const result = parseWebhookEvent(headers, body, { maxBodyBytes: MAX_BODY_BYTES });
      reached.add(outcome(result));
      const broken = result.ok ? checkEvent(result.value, name, deliveryId) : checkError(result.error);
      if (broken) return broken;
      // The same text as UTF-8 bytes gets the same verdict.
      if (outcome(parseWebhookEvent(headers, Buffer.from(body, 'utf8'), { maxBodyBytes: MAX_BODY_BYTES })) !== outcome(result)) {
        return 'the body as UTF-8 bytes gave another result';
      }
      // Read as latin1 bytes, non-ASCII text is usually invalid UTF-8: a result, never a throw.
      const latin1 = parseWebhookEvent(headers, Buffer.from(body, 'latin1'), { maxBodyBytes: MAX_BODY_BYTES });
      reached.add(outcome(latin1));
      return (latin1.ok ? checkEvent(latin1.value, name, deliveryId) : checkError(latin1.error)) ?? checkPrototypes();
    },
  });
  assert.equal(report.failure, undefined);
  // Every known event parsed, an unknown one too, and every failure reason was reached.
  assert.deepEqual([...reached].sort(), [...KNOWN_EVENTS, 'unknown', ...REASONS].sort());
});
