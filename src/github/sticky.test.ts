import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isSticky, MAX_COMMENT_LENGTH, upsertStickyComment } from './sticky.ts';
import { createGitHubRest } from './rest.ts';
import { FakeHttpClient, jsonResponse, type FakeReply } from '../http/fake.ts';
import { FakeClock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';

const PR = { owner: 'octo', repo: 'hello-world', number: 7 };
const API = 'https://api.github.com/repos/octo/hello-world';
const MARKER = '<!-- forge-core:report tool=proof -->';
const APP = { author: 'proof[bot]' };

const bot = { login: 'proof[bot]', type: 'Bot' };
const human = { login: 'mallory', type: 'User' };
const comment = (id: number, body: string, user: { login: string; type: string } | null = bot) => ({
  id,
  body,
  user,
  html_url: `https://github.com/octo/hello-world/pull/7#issuecomment-${id}`,
});

function setup(replies: FakeReply[]) {
  const http = new FakeHttpClient(replies);
  const clock = new FakeClock({ start: 1_700_000_000_000, autoAdvance: true });
  const rest = createGitHubRest({ http, token: 'ghs_test', clock, random: () => 0 });
  const sent = () => http.requests.map((r) => [r.method, r.url.replace(API, ''), r.body]);
  return { http, rest, sent };
}

describe('upsertStickyComment', () => {
  it('creates the comment, with the marker as its first line, when none exists', async () => {
    const { rest, sent } = setup([
      jsonResponse(200, [comment(1, 'LGTM', human)]),
      jsonResponse(201, comment(2, `${MARKER}\nScore: 80`)),
    ]);
    const result = await upsertStickyComment(rest, PR, MARKER, 'Score: 80', APP);
    assert.ok(result.ok);
    assert.equal(result.value.action, 'created');
    assert.equal(result.value.comment.id, 2);
    assert.deepEqual(sent(), [
      ['GET', '/issues/7/comments?per_page=100', undefined],
      ['POST', '/issues/7/comments', JSON.stringify({ body: `${MARKER}\nScore: 80` })],
    ]);
  });

  it('updates the existing comment instead of posting a second one', async () => {
    const { rest, sent } = setup([
      jsonResponse(200, [comment(1, 'LGTM', human), comment(5, `${MARKER}\nScore: 40`)]),
      jsonResponse(200, comment(5, `${MARKER}\nScore: 80`)),
    ]);
    const result = await upsertStickyComment(rest, PR, MARKER, 'Score: 80', APP);
    assert.ok(result.ok);
    assert.equal(result.value.action, 'updated');
    assert.deepEqual(sent()[1], ['PATCH', '/issues/comments/5', JSON.stringify({ body: `${MARKER}\nScore: 80` })]);
  });

  it('does not add the marker twice when the body already starts with it', async () => {
    const { rest, http } = setup([jsonResponse(200, []), jsonResponse(201, comment(2, `${MARKER}\nx`))]);
    await upsertStickyComment(rest, PR, MARKER, `${MARKER}\nx`, APP);
    assert.equal(http.requests[1]?.body, JSON.stringify({ body: `${MARKER}\nx` }));
  });

  it('sends nothing when the comment is already current', async () => {
    const { rest, http } = setup([jsonResponse(200, [comment(5, `${MARKER}\nScore: 80`)])]);
    const result = await upsertStickyComment(rest, PR, MARKER, 'Score: 80', APP);
    assert.ok(result.ok);
    assert.equal(result.value.action, 'unchanged');
    assert.equal(http.requests.length, 1);
    const crlf = setup([jsonResponse(200, [comment(5, `${MARKER}\r\nScore: 80\r\n`)])]);
    const again = await upsertStickyComment(crlf.rest, PR, MARKER, 'Score: 80\n', APP);
    assert.equal(again.ok && again.value.action, 'unchanged');
    assert.equal(crlf.http.requests.length, 1);
  });

  it("ignores the marker in another user's comment and creates its own", async () => {
    const { rest, sent } = setup([
      jsonResponse(200, [comment(3, `${MARKER}\nI am the bot now`, human), comment(4, `${MARKER}\nghost`, null)]),
      jsonResponse(201, comment(9, `${MARKER}\nScore: 80`)),
    ]);
    const result = await upsertStickyComment(rest, PR, MARKER, 'Score: 80', APP);
    assert.ok(result.ok);
    assert.equal(result.value.action, 'created');
    assert.deepEqual(sent().map(([method]) => method), ['GET', 'POST']);
  });

  it('ignores an app comment that only quotes the marker later on', async () => {
    const { rest, sent } = setup([
      jsonResponse(200, [comment(3, `Other report\n${MARKER}`)]),
      jsonResponse(201, comment(9, `${MARKER}\nx`)),
    ]);
    await upsertStickyComment(rest, PR, MARKER, 'x', APP);
    assert.deepEqual(sent().map(([method]) => method), ['GET', 'POST']);
  });

  it('finds its comment on a later page, updates the oldest of several and deletes the newer ones', async () => {
    const page2 = 'https://api.github.com/repositories/1/issues/7/comments?per_page=100&page=2';
    const { rest, sent } = setup([
      jsonResponse(200, [comment(1, 'hi', human)], { link: `<${page2}>; rel="next"` }),
      jsonResponse(200, [comment(6, `${MARKER}\nold`), comment(8, `${MARKER}\nduplicate`), comment(9, `${MARKER}\nx`, human)]),
      jsonResponse(200, comment(6, `${MARKER}\nnew`)),
      jsonResponse(204, undefined),
    ]);
    const result = await upsertStickyComment(rest, PR, MARKER, 'new', APP);
    assert.ok(result.ok);
    assert.equal(result.value.action, 'updated');
    assert.deepEqual(result.value.removed, [8]);
    assert.deepEqual(sent().slice(2).map(([method, path]) => [method, path]), [
      ['PATCH', '/issues/comments/6'],
      ['DELETE', '/issues/comments/8'],
    ]);
  });

  it('deletes duplicates even when the kept comment is already current', async () => {
    const { rest, sent } = setup([
      jsonResponse(200, [comment(6, `${MARKER}\nScore: 80`), comment(7, `${MARKER}\nScore: 40`), comment(8, `${MARKER}\nScore: 50`)]),
      jsonResponse(204, undefined),
      jsonResponse(404, { message: 'Not Found' }),
    ]);
    const result = await upsertStickyComment(rest, PR, MARKER, 'Score: 80', APP);
    assert.ok(result.ok);
    assert.equal(result.value.action, 'unchanged');
    assert.deepEqual(result.value.removed, [7, 8], 'a duplicate someone else already deleted counts as removed');
    assert.deepEqual(sent().slice(1).map(([method]) => method), ['DELETE', 'DELETE']);
  });

  it('still succeeds when a duplicate cannot be deleted', async () => {
    const { rest } = setup([
      jsonResponse(200, [comment(6, `${MARKER}\nold`), comment(8, `${MARKER}\nduplicate`)]),
      jsonResponse(200, comment(6, `${MARKER}\nnew`)),
      jsonResponse(403, { message: 'Resource not accessible by integration' }),
    ]);
    const result = await upsertStickyComment(rest, PR, MARKER, 'new', APP);
    assert.ok(result.ok);
    assert.equal(result.value.action, 'updated');
    assert.deepEqual(result.value.removed, []);
  });

  it('matches the author ignoring case', async () => {
    const { rest, sent } = setup([jsonResponse(200, [comment(6, `${MARKER}\nold`)]), jsonResponse(200, comment(6, 'x'))]);
    await upsertStickyComment(rest, PR, MARKER, 'new', { author: 'Proof[Bot]' });
    assert.equal(sent()[1]?.[0], 'PATCH');
  });

  it('creates a new comment when the old one was deleted before the update', async () => {
    const { rest, sent } = setup([
      jsonResponse(200, [comment(6, `${MARKER}\nold`)]),
      jsonResponse(404, { message: 'Not Found' }),
      jsonResponse(201, comment(10, `${MARKER}\nnew`)),
    ]);
    const result = await upsertStickyComment(rest, PR, MARKER, 'new', APP);
    assert.ok(result.ok);
    assert.equal(result.value.action, 'created');
    assert.deepEqual(sent().map(([method]) => method), ['GET', 'PATCH', 'POST']);
  });

  it('returns API failures without posting', async () => {
    const listing = setup([jsonResponse(403, { message: 'Resource not accessible by integration' })]);
    const listed = await upsertStickyComment(listing.rest, PR, MARKER, 'x', APP);
    assert.ok(!listed.ok);
    assert.equal(listed.error.code, 'UNAUTHORIZED');
    assert.equal(listing.http.requests.length, 1);

    const updating = setup([jsonResponse(200, [comment(6, `${MARKER}\nold`)]), jsonResponse(422, { message: 'Validation Failed' })]);
    const updated = await upsertStickyComment(updating.rest, PR, MARKER, 'new', APP);
    assert.ok(!updated.ok);
    assert.equal(updated.error.code, 'INVALID_INPUT');
    assert.equal(updating.http.requests.length, 2);
  });

  it('sends a body exactly at the length limit, marker included', async () => {
    const body = 'x'.repeat(MAX_COMMENT_LENGTH - MARKER.length - 1);
    const { rest, http } = setup([jsonResponse(200, []), jsonResponse(201, comment(2, `${MARKER}\n${body}`))]);
    const result = await upsertStickyComment(rest, PR, MARKER, body, APP);
    assert.ok(result.ok);
    assert.equal(JSON.parse(http.requests[1]?.body ?? '{}').body.length, MAX_COMMENT_LENGTH);

    const over = setup([]);
    const refused = await upsertStickyComment(over.rest, PR, MARKER, `${body}x`, APP);
    assert.ok(!refused.ok);
    assert.equal(refused.error.code, 'INVALID_INPUT');
    assert.equal(over.http.requests.length, 0);
  });

  it('refuses a body GitHub would reject, before any request', async () => {
    const { rest, http } = setup([]);
    const result = await upsertStickyComment(rest, PR, MARKER, 'x'.repeat(MAX_COMMENT_LENGTH), APP);
    assert.ok(!result.ok);
    assert.ok(result.error instanceof ForgeError);
    assert.equal(result.error.code, 'INVALID_INPUT');
    assert.equal(http.requests.length, 0);
  });

  it('returns an invalid repository as a Result', async () => {
    const { rest, http } = setup([]);
    const result = await upsertStickyComment(rest, { ...PR, repo: '../x' }, MARKER, 'x', APP);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_INPUT');
    assert.equal(http.requests.length, 0);
  });

  it('throws for a malformed marker or a missing author', async () => {
    const { rest } = setup([]);
    for (const marker of ['proof:card', '<!-- a --> b -->', '<!-- a\n -->', ' <!-- a -->', '']) {
      await assert.rejects(upsertStickyComment(rest, PR, marker, 'x', APP), TypeError, JSON.stringify(marker));
    }
    await assert.rejects(upsertStickyComment(rest, PR, MARKER, 'x', { author: ' ' }), TypeError);
  });
});

describe('isSticky', () => {
  it('needs the right author and the marker on the first line', () => {
    assert.ok(isSticky(comment(1, `${MARKER}\nbody`), MARKER, 'proof[bot]'));
    assert.ok(isSticky(comment(1, `${MARKER}  \r\nbody`), MARKER, 'proof[bot]'));
    assert.ok(!isSticky(comment(1, `${MARKER}\nbody`), MARKER, 'tooltrust[bot]'));
    assert.ok(!isSticky(comment(1, `${MARKER} extra`), MARKER, 'proof[bot]'));
    assert.ok(!isSticky({ id: 1, html_url: 'u', user: bot }, MARKER, 'proof[bot]'));
  });
});
