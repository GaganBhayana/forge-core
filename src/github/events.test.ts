import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isForgeError, type ForgeError } from '../util/errors.ts';
import type { Result } from '../util/result.ts';
import {
  DELIVERY_HEADER,
  EVENT_HEADER,
  KNOWN_EVENTS,
  isKnownEvent,
  type KnownEventName,
  parseWebhookEvent,
  type WebhookEvent,
  type WebhookHeaders,
} from './events.ts';

const fixture = (name: string): string =>
  readFileSync(new URL(`../../test/fixtures/webhooks/${name}`, import.meta.url), 'utf8');

const DELIVERY = '72d3162e-cc78-11e3-81ab-4c9367dc0958';

function headersFor(event: string, delivery: string = DELIVERY): WebhookHeaders {
  return { [EVENT_HEADER]: event, [DELIVERY_HEADER]: delivery, 'content-type': 'application/json' };
}

function parsed(event: string, file: string): WebhookEvent {
  const result = parseWebhookEvent(headersFor(event), fixture(file));
  assert.ok(result.ok, result.ok ? '' : result.error.message);
  return result.value;
}

function reasonOf(result: Result<WebhookEvent, ForgeError>): unknown {
  assert.equal(result.ok, false);
  if (result.ok) return undefined;
  assert.ok(isForgeError(result.error, 'INVALID_INPUT'));
  return result.error.details['reason'];
}

test('parses a pull_request event and narrows its payload', () => {
  const event = parsed('pull_request', 'pull_request.opened.json');
  assert.equal(event.type, 'pull_request');
  if (event.type !== 'pull_request') return;
  assert.equal(event.name, 'pull_request');
  assert.equal(event.deliveryId, DELIVERY);
  assert.equal(event.action, 'opened');
  assert.equal(event.payload.number, 42);
  assert.equal(event.payload.pull_request.head.sha, '6dcb09b5b57875f334f61aebed695e2e4193db5e');
  assert.equal(event.payload.pull_request.head.repo?.full_name, 'octocat/hello-world');
  assert.equal(event.payload.pull_request.body, 'Closes #41.');
  assert.equal(event.payload.repository.full_name, 'octo-org/hello-world');
  assert.equal(event.payload.installation?.id, 12345678);
});

test('keeps unmodelled fields out of the typed payload but in raw', () => {
  const event = parsed('pull_request', 'pull_request.opened.json');
  if (event.type !== 'pull_request') return assert.fail('expected pull_request');
  assert.equal(Object.hasOwn(event.payload.pull_request, 'labels'), false);
  const raw = event.raw['pull_request'] as { labels: unknown[] };
  assert.equal(raw.labels.length, 1);
});

test('parses a pull_request whose head fork was deleted (head.repo is null)', () => {
  const body = JSON.parse(fixture('pull_request.opened.json')) as { pull_request: { head: Record<string, unknown> } };
  body.pull_request.head['repo'] = null;
  const result = parseWebhookEvent(headersFor('pull_request'), JSON.stringify(body));
  assert.ok(result.ok, result.ok ? '' : result.error.message);
  if (result.value.type !== 'pull_request') return assert.fail('expected pull_request');
  assert.equal(result.value.payload.pull_request.head.repo, null);
  assert.equal(result.value.payload.pull_request.head.sha, '6dcb09b5b57875f334f61aebed695e2e4193db5e');
});

test('parses an issue_comment event on a pull request', () => {
  const event = parsed('issue_comment', 'issue_comment.created.json');
  if (event.type !== 'issue_comment') return assert.fail('expected issue_comment');
  assert.equal(event.action, 'created');
  assert.equal(event.payload.comment.body, '/proof recheck');
  assert.equal(event.payload.comment.user.login, 'octocat');
  assert.ok(event.payload.issue.pull_request, 'comment is on a pull request');
});

test('parses an issue_comment event on a plain issue', () => {
  const body = JSON.parse(fixture('issue_comment.created.json')) as { issue: Record<string, unknown> };
  delete body.issue['pull_request'];
  const result = parseWebhookEvent(headersFor('issue_comment'), JSON.stringify(body));
  assert.ok(result.ok);
  if (result.value.type !== 'issue_comment') return assert.fail('expected issue_comment');
  assert.equal(result.value.payload.issue.pull_request, undefined);
});

test('parses a check_suite event with its pull requests', () => {
  const event = parsed('check_suite', 'check_suite.completed.json');
  if (event.type !== 'check_suite') return assert.fail('expected check_suite');
  assert.equal(event.payload.check_suite.conclusion, 'success');
  assert.deepEqual(
    event.payload.check_suite.pull_requests.map((pr) => pr.number),
    [42],
  );
});

test('parses a push event, which has no action', () => {
  const event = parsed('push', 'push.json');
  if (event.type !== 'push') return assert.fail('expected push');
  assert.equal(event.action, undefined);
  assert.equal(event.payload.ref, 'refs/heads/main');
  assert.equal(event.payload.commits[0]?.message, 'Fix the greeting');
  assert.equal(event.payload.head_commit?.id, event.payload.after);
});

test('parses a push that deletes a branch (head_commit is null)', () => {
  const body = JSON.parse(fixture('push.json')) as Record<string, unknown>;
  Object.assign(body, { deleted: true, after: '0'.repeat(40), commits: [], head_commit: null });
  const result = parseWebhookEvent(headersFor('push'), JSON.stringify(body));
  assert.ok(result.ok);
  if (result.value.type !== 'push') return assert.fail('expected push');
  assert.equal(result.value.payload.head_commit, null);
  assert.equal(result.value.payload.deleted, true);
});

test('parses an installation event', () => {
  const event = parsed('installation', 'installation.created.json');
  if (event.type !== 'installation') return assert.fail('expected installation');
  assert.equal(event.payload.installation.id, 12345678);
  assert.equal(event.payload.installation.account.login, 'octo-org');
  assert.deepEqual(event.payload.repositories?.map((r) => r.full_name), ['octo-org/hello-world']);
});

test('parses an installation on an enterprise account, which has a slug and no login', () => {
  const body = JSON.parse(fixture('installation.created.json')) as { installation: Record<string, unknown> };
  body.installation['account'] = { id: 42, slug: 'octo-enterprise', name: 'Octo Enterprise' };
  const result = parseWebhookEvent(headersFor('installation'), JSON.stringify(body));
  assert.ok(result.ok, result.ok ? '' : result.error.message);
  if (result.value.type !== 'installation') return assert.fail('expected installation');
  assert.equal(result.value.payload.installation.account.slug, 'octo-enterprise');
  assert.equal(result.value.payload.installation.account.login, undefined);
  assert.equal(result.value.payload.installation.account.type, undefined);
});

test('turns other events into the unknown type', () => {
  const event = parsed('ping', 'ping.json');
  assert.equal(event.type, 'unknown');
  assert.equal(event.name, 'ping');
  assert.equal(event.action, undefined);
  assert.equal(event.raw['zen'], 'Keep it logically awesome.');
  assert.equal('payload' in event, false);
});

test('a known event name inside an unknown event type is not confused with it', () => {
  const event = parsed('workflow_run', 'pull_request.opened.json');
  assert.equal(event.type, 'unknown');
  assert.equal(event.action, 'opened');
});

test('reads headers case-insensitively and accepts single-element arrays', () => {
  const headers: WebhookHeaders = { 'X-GitHub-Event': ['push'], 'X-GitHub-Delivery': ` ${DELIVERY} ` };
  const result = parseWebhookEvent(headers, fixture('push.json'));
  assert.ok(result.ok);
  assert.equal(result.value.type, 'push');
  assert.equal(result.value.deliveryId, DELIVERY);
});

test('accepts the body as UTF-8 bytes', () => {
  const bytes = new TextEncoder().encode(fixture('pull_request.opened.json').replace('Closes #41.', 'Fixes ✓ 🎉'));
  const result = parseWebhookEvent(headersFor('pull_request'), bytes);
  assert.ok(result.ok);
  if (result.value.type !== 'pull_request') return assert.fail('expected pull_request');
  assert.equal(result.value.payload.pull_request.body, 'Fixes ✓ 🎉');
});

test('reports missing and malformed headers', () => {
  const body = fixture('ping.json');
  const cases: [WebhookHeaders, string][] = [
    [{ [DELIVERY_HEADER]: DELIVERY }, 'missing_event'],
    [{ [EVENT_HEADER]: '  ', [DELIVERY_HEADER]: DELIVERY }, 'missing_event'],
    [{ [EVENT_HEADER]: [], [DELIVERY_HEADER]: DELIVERY }, 'missing_event'],
    [{ [EVENT_HEADER]: 'Pull Request', [DELIVERY_HEADER]: DELIVERY }, 'invalid_event'],
    [{ [EVENT_HEADER]: 'a'.repeat(65), [DELIVERY_HEADER]: DELIVERY }, 'invalid_event'],
    [{ [EVENT_HEADER]: ['push', 'ping'], [DELIVERY_HEADER]: DELIVERY }, 'invalid_event'],
    [{ [EVENT_HEADER]: 'ping' }, 'missing_delivery'],
    [{ [EVENT_HEADER]: 'ping', [DELIVERY_HEADER]: null }, 'missing_delivery'],
    [{ [EVENT_HEADER]: 'ping', [DELIVERY_HEADER]: 'id with spaces' }, 'invalid_delivery'],
    [{ [EVENT_HEADER]: 'ping', [DELIVERY_HEADER]: 'x'.repeat(129) }, 'invalid_delivery'],
  ];
  for (const [headers, reason] of cases) {
    assert.equal(reasonOf(parseWebhookEvent(headers, body)), reason, JSON.stringify(headers));
  }
});

test('reports invalid JSON without echoing the body', () => {
  const result = parseWebhookEvent(headersFor('push'), '{"ref": "refs/heads/main", secret-token');
  assert.equal(reasonOf(result), 'invalid_json');
  if (!result.ok) assert.doesNotMatch(result.error.message, /secret-token/);
  assert.equal(reasonOf(parseWebhookEvent(headersFor('push'), '')), 'invalid_json');
});

test('reports bytes that are not valid UTF-8 as invalid_json', () => {
  const bytes = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]); // {"a":"\xff"}
  assert.equal(reasonOf(parseWebhookEvent(headersFor('ping'), bytes)), 'invalid_json');
});

test('rejects JSON that is not an object, with a root issue', () => {
  for (const body of ['[]', '"text"', '42', 'null']) {
    const result = parseWebhookEvent(headersFor('ping'), body);
    assert.equal(reasonOf(result), 'invalid_payload', body);
    if (result.ok) continue;
    const issues = result.error.details['issues'] as { code: string; path: string }[];
    assert.deepEqual(issues.map((i) => [i.code, i.path]), [['invalid_type', '']], body);
  }
});

test('reports a known event whose payload has the wrong shape, with paths', () => {
  const body = JSON.parse(fixture('pull_request.opened.json')) as { pull_request: Record<string, unknown> };
  body.pull_request['number'] = '42';
  delete body.pull_request['head'];
  const result = parseWebhookEvent(headersFor('pull_request'), JSON.stringify(body));
  assert.equal(reasonOf(result), 'invalid_payload');
  if (result.ok) return;
  const issues = result.error.details['issues'] as { path: string }[];
  assert.deepEqual(issues.map((i) => i.path).sort(), ['pull_request.head', 'pull_request.number']);
});

test('enforces the body size limit for strings and bytes', () => {
  const body = fixture('ping.json');
  const limit = { maxBodyBytes: body.length - 1 };
  assert.equal(reasonOf(parseWebhookEvent(headersFor('ping'), body, limit)), 'too_large');
  const bytes = new TextEncoder().encode(body);
  assert.equal(reasonOf(parseWebhookEvent(headersFor('ping'), bytes, limit)), 'too_large');
  assert.equal(parseWebhookEvent(headersFor('ping'), body, { maxBodyBytes: body.length }).ok, true);
  // Multi-byte characters count as their UTF-8 size: "é" is 2 bytes.
  assert.equal(reasonOf(parseWebhookEvent(headersFor('ping'), '{"a":"éé"}', { maxBodyBytes: 11 })), 'too_large');
  assert.equal(parseWebhookEvent(headersFor('ping'), '{"a":"éé"}', { maxBodyBytes: 12 }).ok, true);
});

test('throws for a nonsensical size limit', () => {
  for (const maxBodyBytes of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => parseWebhookEvent(headersFor('ping'), '{}', { maxBodyBytes }), RangeError);
  }
});

test('a "__proto__" key in the body does not change prototypes', () => {
  const result = parseWebhookEvent(headersFor('ping'), '{"__proto__": {"polluted": true}}');
  assert.ok(result.ok);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  assert.equal(Object.getPrototypeOf(result.value.raw), Object.prototype);
});

test('isKnownEvent matches KNOWN_EVENTS only', () => {
  assert.deepEqual([...KNOWN_EVENTS].sort(), ['check_suite', 'installation', 'issue_comment', 'pull_request', 'push']);
  for (const name of KNOWN_EVENTS) assert.equal(isKnownEvent(name), true);
  for (const name of ['ping', 'toString', '__proto__', 'constructor']) assert.equal(isKnownEvent(name), false, name);
});

/** True only when A and B are the same type. */
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

test('the WebhookEvent union covers exactly the events with schemas', () => {
  // Fails type-checking if PAYLOAD_SCHEMAS and the WebhookEvent union drift apart.
  const unionMatchesSchemas: Equal<Exclude<WebhookEvent['type'], 'unknown'>, KnownEventName> = true;
  assert.equal(unionMatchesSchemas, true);
});
