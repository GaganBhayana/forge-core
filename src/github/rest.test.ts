import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONTENT_MAX_BYTES,
  MAX_DISPATCH_INPUTS,
  MAX_DISPATCH_INPUTS_CHARS,
  DEFAULT_ARTIFACT_MAX_BYTES,
  createGitHubRest,
  errorFromResponse,
  parseLinkHeader,
  type GitHubRestOptions,
} from './rest.ts';
import { FakeHttpClient, bytesResponse, jsonResponse, type FakeReply } from '../http/fake.ts';
import { FakeClock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';

const REF = { owner: 'octo', repo: 'hello-world' };
const API = 'https://api.github.com';

function setup(replies: FakeReply[], options: Partial<GitHubRestOptions> = {}) {
  const http = new FakeHttpClient(replies);
  const clock = new FakeClock({ start: 1_700_000_000_000, autoAdvance: true });
  const gh = createGitHubRest({ http, token: 'ghs_test', clock, random: () => 0, ...options });
  return { http, clock, gh };
}

const user = { login: 'octocat', type: 'User', id: 1 };
const pull = {
  id: 10,
  number: 7,
  title: 'Fix the thing',
  body: null,
  state: 'open',
  draft: false,
  html_url: 'https://github.com/octo/hello-world/pull/7',
  user,
  head: { ref: 'fix', sha: 'aaa', repo: { full_name: 'fork/hello-world' }, label: 'fork:fix' },
  base: { ref: 'main', sha: 'bbb', repo: { full_name: 'octo/hello-world' } },
  changed_files: 2,
  mergeable: true,
};
const file = (name: string) => ({ filename: name, status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1 @@', sha: 'x' });
const comment = { id: 99, body: 'hi', html_url: 'https://github.com/octo/hello-world/pull/7#issuecomment-99', user };

describe('createGitHubRest requests', () => {
  it('gets a pull request with the standard headers and strips extra fields', async () => {
    const { http, gh } = setup([jsonResponse(200, pull)]);
    const result = await gh.getPullRequest(REF, 7);
    assert.ok(result.ok);
    assert.equal(result.value.title, 'Fix the thing');
    assert.equal(result.value.head.repo?.full_name, 'fork/hello-world');
    assert.equal('mergeable' in result.value, false);
    const request = http.requests[0];
    assert.equal(request?.method, 'GET');
    assert.equal(request?.url, `${API}/repos/octo/hello-world/pulls/7`);
    assert.deepEqual(request?.headers, {
      accept: 'application/vnd.github+json',
      authorization: 'Bearer ghs_test',
      'user-agent': 'forge-core',
      'x-github-api-version': '2022-11-28',
    });
    assert.equal(request?.body, undefined);
  });

  it('asks a token source for a token on every request', async () => {
    let calls = 0;
    const { http, gh } = setup([jsonResponse(200, pull), jsonResponse(200, pull)], {
      token: async () => `ghs_${++calls}`,
      baseUrl: 'https://ghe.example/api/v3/',
      userAgent: 'proof-app',
    });
    await gh.getPullRequest(REF, 7);
    await gh.getPullRequest(REF, 7);
    assert.deepEqual(http.requests.map((r) => r.headers?.['authorization']), ['Bearer ghs_1', 'Bearer ghs_2']);
    assert.equal(http.requests[0]?.url, 'https://ghe.example/api/v3/repos/octo/hello-world/pulls/7');
    assert.equal(http.requests[0]?.headers?.['user-agent'], 'proof-app');
  });

  it('lists PR files across three pages using the Link header', async () => {
    const page = (n: number) => `${API}/repositories/1/pulls/7/files?per_page=100&page=${n}`;
    const { http, gh } = setup([
      jsonResponse(200, [file('a.ts'), file('b.ts')], { link: `<${page(2)}>; rel="next", <${page(3)}>; rel="last"` }),
      jsonResponse(200, [file('c.ts')], { link: `<${page(1)}>; rel="prev", <${page(3)}>; rel="next"` }),
      jsonResponse(200, [file('d.ts')], { link: `<${page(2)}>; rel="prev", <${page(1)}>; rel="first"` }),
    ]);
    const result = await gh.listPullRequestFiles(REF, 7);
    assert.ok(result.ok);
    assert.deepEqual(result.value.map((f) => f.filename), ['a.ts', 'b.ts', 'c.ts', 'd.ts']);
    assert.deepEqual(http.requests.map((r) => r.url), [`${API}/repos/octo/hello-world/pulls/7/files?per_page=100`, page(2), page(3)]);
  });

  it('refuses a pagination link to another origin, so the token stays put', async () => {
    const { http, gh } = setup([jsonResponse(200, [file('a.ts')], { link: '<https://evil.example/steal?page=2>; rel="next"' })]);
    const result = await gh.listPullRequestFiles(REF, 7);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.match(result.error.message, /another origin/);
    assert.equal(http.requests.length, 1);
  });

  it('resolves a relative pagination link against the page it came from', async () => {
    const { http, gh } = setup([
      jsonResponse(200, [file('a.ts')], { link: '</repositories/1/pulls/7/files?page=2>; rel="next"' }),
      jsonResponse(200, [file('b.ts')]),
    ]);
    const result = await gh.listPullRequestFiles(REF, 7);
    assert.ok(result.ok);
    assert.deepEqual(result.value.map((f) => f.filename), ['a.ts', 'b.ts']);
    assert.equal(http.requests[1]?.url, `${API}/repositories/1/pulls/7/files?page=2`);
  });

  it('refuses a protocol-relative pagination link to another host', async () => {
    const { http, gh } = setup([jsonResponse(200, [file('a.ts')], { link: '<//evil.example/steal>; rel="next"' })]);
    const result = await gh.listPullRequestFiles(REF, 7);
    assert.ok(!result.ok);
    assert.match(result.error.message, /another origin/);
    assert.equal(http.requests.length, 1);
  });

  it('stops after maxPages', async () => {
    const next = { link: `<${API}/x?page=2>; rel="next"` };
    const { http, gh } = setup([jsonResponse(200, [file('a.ts')], next), jsonResponse(200, [file('b.ts')], next)], { maxPages: 2 });
    const result = await gh.listPullRequestFiles(REF, 7);
    assert.ok(!result.ok);
    assert.match(result.error.message, /more than 2 pages/);
    assert.equal(http.requests.length, 2);
  });

  it('lists issue comments across pages', async () => {
    const page2 = `${API}/repositories/1/issues/7/comments?per_page=100&page=2`;
    const { http, gh } = setup([
      jsonResponse(200, [comment], { link: `<${page2}>; rel="next"` }),
      jsonResponse(200, [{ ...comment, id: 100, body: undefined, user: null }]),
    ]);
    const result = await gh.listIssueComments(REF, 7);
    assert.ok(result.ok);
    assert.deepEqual(result.value.map((c) => [c.id, c.body, c.user?.login]), [[99, 'hi', 'octocat'], [100, undefined, undefined]]);
    assert.deepEqual(http.requests.map((r) => r.url), [`${API}/repos/octo/hello-world/issues/7/comments?per_page=100`, page2]);
  });

  it('deletes an issue comment', async () => {
    const { http, gh } = setup([jsonResponse(204, undefined), jsonResponse(404, { message: 'Not Found' })]);
    const deleted = await gh.deleteIssueComment(REF, 99);
    assert.ok(deleted.ok);
    assert.deepEqual([http.requests[0]?.method, http.requests[0]?.url, http.requests[0]?.body], ['DELETE', `${API}/repos/octo/hello-world/issues/comments/99`, undefined]);
    const missing = await gh.deleteIssueComment(REF, 99);
    assert.ok(!missing.ok);
    assert.equal(missing.error.code, 'NOT_FOUND');
    const invalid = await gh.deleteIssueComment({ owner: 'octo', repo: '..' }, 99);
    assert.ok(!invalid.ok);
    assert.equal(invalid.error.code, 'INVALID_INPUT');
    assert.equal(http.requests.length, 2);
  });

  it('creates and updates issue comments', async () => {
    const { http, gh } = setup([jsonResponse(201, comment), jsonResponse(200, { ...comment, body: 'edited', user: null })]);
    const created = await gh.createIssueComment(REF, 7, 'hi');
    assert.ok(created.ok);
    assert.equal(created.value.id, 99);
    const updated = await gh.updateIssueComment(REF, 99, 'edited');
    assert.ok(updated.ok);
    assert.equal(updated.value.user, null);
    assert.deepEqual(
      http.requests.map((r) => [r.method, r.url, r.body, r.headers?.['content-type']]),
      [
        ['POST', `${API}/repos/octo/hello-world/issues/7/comments`, '{"body":"hi"}', 'application/json'],
        ['PATCH', `${API}/repos/octo/hello-world/issues/comments/99`, '{"body":"edited"}', 'application/json'],
      ],
    );
  });

  it('creates a review with inline and multi-line comments', async () => {
    const { http, gh } = setup([jsonResponse(200, { id: 5, state: 'COMMENTED', html_url: 'https://github.com/r/5' })]);
    const result = await gh.createReview(REF, 7, {
      body: 'Looks close',
      event: 'COMMENT',
      commitId: 'aaa',
      comments: [
        { path: 'src/a.ts', line: 3, body: 'one' },
        { path: 'src/b.ts', line: 9, startLine: 4, side: 'LEFT', body: 'range' },
      ],
    });
    assert.ok(result.ok);
    assert.equal(result.value.state, 'COMMENTED');
    assert.equal(http.requests[0]?.url, `${API}/repos/octo/hello-world/pulls/7/reviews`);
    assert.deepEqual(JSON.parse(http.requests[0]?.body ?? ''), {
      body: 'Looks close',
      event: 'COMMENT',
      commit_id: 'aaa',
      comments: [
        { path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'one' },
        { path: 'src/b.ts', line: 9, side: 'LEFT', body: 'range', start_line: 4, start_side: 'LEFT' },
      ],
    });
  });

  it('rejects review comments with a bad line range before sending', async () => {
    const { http, gh } = setup([]);
    for (const bad of [{ line: 0 }, { line: 2, startLine: 2 }, { line: 1.5 }]) {
      const result = await gh.createReview(REF, 7, { comments: [{ path: 'a.ts', body: 'x', ...bad }] });
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_INPUT');
    }
    assert.equal(http.requests.length, 0);
  });

  it('adds labels and returns every label name', async () => {
    const { http, gh } = setup([jsonResponse(200, [{ name: 'autopilot', id: 1 }, { name: 'm1', id: 2 }])]);
    const result = await gh.addLabels(REF, 7, ['m1']);
    assert.deepEqual(result, { ok: true, value: ['autopilot', 'm1'] });
    assert.equal(http.requests[0]?.body, '{"labels":["m1"]}');
    const empty = await gh.addLabels(REF, 7, [' ']);
    assert.ok(!empty.ok);
    assert.equal(http.requests.length, 1);
  });

  it('removes a label, encoding the name as one path segment', async () => {
    const names = ['bug', 'area/ci', 'what?', 'p#1', 'a b', '...', '\u{1F41B}'];
    const { http, gh } = setup(names.map(() => jsonResponse(200, [])));
    for (const name of names) assert.deepEqual(await gh.removeLabel(REF, 7, name), { ok: true, value: { removed: true } });
    assert.deepEqual(
      http.requests.map((r) => [r.method, r.url.slice(`${API}/repos/octo/hello-world/issues/7/labels/`.length)]),
      [['DELETE', 'bug'], ['DELETE', 'area%2Fci'], ['DELETE', 'what%3F'], ['DELETE', 'p%231'], ['DELETE', 'a%20b'], ['DELETE', '...'], ['DELETE', '%F0%9F%90%9B']],
    );
  });

  it('treats a label that is not on the issue as removed: false, but a missing issue as NOT_FOUND', async () => {
    const { gh } = setup([jsonResponse(404, { message: 'Label does not exist' }), jsonResponse(404, { message: 'Not Found' })]);
    assert.deepEqual(await gh.removeLabel(REF, 7, 'gone'), { ok: true, value: { removed: false } });
    const missing = await gh.removeLabel(REF, 7, 'bug');
    assert.ok(!missing.ok);
    assert.equal(missing.error.code, 'NOT_FOUND');
  });

  it('refuses ., .., empty and blank label names without a request', async () => {
    const { http, gh } = setup([]);
    // A lone surrogate would make encodeURIComponent throw.
    for (const name of ['.', '..', '', '  ', '\uD800bug', 'bug\uDC00', 7 as unknown as string]) {
      const result = await gh.removeLabel(REF, 7, name);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_INPUT');
      assert.equal(result.error.details['field'], 'name');
    }
    assert.equal(http.requests.length, 0);
  });

  it('creates an issue with labels and returns it trimmed', async () => {
    const created = {
      id: 5, number: 12, title: 'Flaky: test a', body: 'seen 3 times', state: 'open',
      html_url: 'https://github.com/octo/hello-world/issues/12', user, labels: [{ name: 'flaky' }],
    };
    const { http, gh } = setup([jsonResponse(201, created)]);
    const result = await gh.createIssue(REF, { title: 'Flaky: test a', body: 'seen 3 times', labels: ['flaky'] });
    assert.ok(result.ok);
    assert.equal(result.value.number, 12);
    assert.deepEqual(result.value.labels, ['flaky']);
    assert.equal(result.value.isPullRequest, false);
    assert.equal(http.requests[0]?.method, 'POST');
    assert.equal(http.requests[0]?.url, `${API}/repos/octo/hello-world/issues`);
    assert.deepEqual(JSON.parse(http.requests[0]?.body ?? ''), { title: 'Flaky: test a', body: 'seen 3 times', labels: ['flaky'] });
  });

  it('refuses a blank title, a non-string body and blank labels without a request', async () => {
    const { http, gh } = setup([]);
    const cases = [
      [{ title: ' ', body: '' }, 'title'],
      [{ title: 't', body: undefined as unknown as string }, 'body'],
      [{ title: 't', body: '', labels: [''] }, 'labels'],
    ] as const;
    for (const [input, field] of cases) {
      const result = await gh.createIssue(REF, input);
      assert.ok(!result.ok);
      assert.equal(result.error.details['field'], field);
    }
    assert.equal(http.requests.length, 0);
  });

  it('rejects unsafe owner, repo and id values without a request', async () => {
    const { http, gh } = setup([]);
    const cases: [typeof REF, number][] = [
      [{ owner: 'octo/evil', repo: 'r' }, 1],
      [{ owner: 'octo', repo: '..' }, 1],
      [{ owner: '', repo: 'r' }, 1],
      [{ owner: 'octo', repo: 'r?x=1' }, 1],
      [REF, 0],
      [REF, Number.NaN],
    ];
    for (const [ref, id] of cases) {
      const result = await gh.getPullRequest(ref, id);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_INPUT');
    }
    assert.equal(http.requests.length, 0);
  });
});

describe('createGitHubRest failures and retries', () => {
  it('maps status codes to error codes', async () => {
    const cases: [number, string][] = [[401, 'UNAUTHORIZED'], [403, 'UNAUTHORIZED'], [404, 'NOT_FOUND'], [422, 'INVALID_INPUT']];
    for (const [status, code] of cases) {
      const { gh } = setup([jsonResponse(status, { message: 'nope' }, { 'x-github-request-id': 'R1' })]);
      const result = await gh.getPullRequest(REF, 7);
      assert.ok(!result.ok);
      assert.equal(result.error.code, code, `status ${status}`);
      assert.deepEqual(result.error.details, { status, requestId: 'R1', githubMessage: 'nope' });
    }
  });

  it('returns a token source failure as a Result instead of throwing', async () => {
    const plain = setup([], { token: async () => { throw new Error('token endpoint down'); }, maxAttempts: 1 });
    const r1 = await plain.gh.getPullRequest(REF, 7);
    assert.ok(!r1.ok);
    assert.equal(r1.error.code, 'UPSTREAM');
    assert.match(r1.error.message, /could not get a token$/);
    assert.equal(plain.http.requests.length, 0);

    const typed = setup([], { token: async () => { throw new ForgeError('UNAUTHORIZED', 'bad app key'); } });
    const r2 = await typed.gh.createIssueComment(REF, 7, 'hi');
    assert.ok(!r2.ok);
    assert.equal(r2.error.code, 'UNAUTHORIZED');
    assert.equal(r2.error.message, 'bad app key');

    const empty = setup([], { token: async () => '' });
    const r3 = await empty.gh.getPullRequest(REF, 7);
    assert.ok(!r3.ok);
    assert.equal(r3.error.code, 'UNAUTHORIZED');
    assert.equal(empty.http.requests.length, 0);
  });

  it('retries a GET after a token source hiccup', async () => {
    let calls = 0;
    const { http, gh } = setup([jsonResponse(200, pull)], {
      token: async () => {
        if (++calls === 1) throw new Error('ECONNRESET');
        return 'ghs_ok';
      },
    });
    const result = await gh.getPullRequest(REF, 7);
    assert.ok(result.ok);
    assert.equal(http.requests.length, 1);
    assert.equal(http.requests[0]?.headers?.['authorization'], 'Bearer ghs_ok');
  });

  it('does not retry a ForgeError from the token source, which has its own retries', async () => {
    let calls = 0;
    const { http, gh } = setup([], {
      token: async () => {
        calls++;
        throw new ForgeError('UPSTREAM', 'token endpoint returned 502');
      },
    });
    const result = await gh.getPullRequest(REF, 7);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(result.error.message, 'token endpoint returned 502');
    assert.equal(calls, 1);
    assert.equal(http.requests.length, 0);
  });

  it('does not retry a redirect, such as the 301 for a renamed repository', async () => {
    const moved = jsonResponse(301, { message: 'Moved Permanently' }, { location: 'https://api.github.com/repositories/1/pulls/7?token=secret' });
    const { http, gh } = setup([moved]);
    const result = await gh.getPullRequest(REF, 7);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'NOT_FOUND');
    assert.match(result.error.message, /returned 301 \(moved/);
    assert.equal(result.error.details['location'], 'https://api.github.com/repositories/1/pulls/7');
    assert.equal(http.requests.length, 1);
  });

  it('retries a rate-limited GET after retry-after, then succeeds', async () => {
    const { http, clock, gh } = setup([jsonResponse(429, { message: 'slow down' }, { 'retry-after': '2' }), jsonResponse(200, pull)]);
    const result = await gh.getPullRequest(REF, 7);
    assert.ok(result.ok);
    assert.equal(http.requests.length, 2);
    assert.deepEqual(clock.sleeps, [2000]);
  });

  it('waits until x-ratelimit-reset on a primary rate limit 403', async () => {
    const resetSeconds = Math.floor(1_700_000_000_000 / 1000) + 30;
    const { http, clock, gh } = setup([
      jsonResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSeconds) }),
      jsonResponse(200, pull),
    ]);
    const result = await gh.getPullRequest(REF, 7);
    assert.ok(result.ok);
    assert.equal(http.requests.length, 2);
    assert.deepEqual(clock.sleeps, [30_000]);
  });

  it('gives up without waiting when the reset is past maxRetryAfterMs', async () => {
    const reset = String(Math.floor(1_700_000_000_000 / 1000) + 3600);
    const { http, clock, gh } = setup([jsonResponse(403, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset })]);
    const result = await gh.getPullRequest(REF, 7);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'RATE_LIMITED');
    assert.equal(result.error.retryAfterMs, 3_600_000);
    assert.equal(http.requests.length, 1);
    assert.deepEqual(clock.sleeps, []);
  });

  it('retries a GET on 5xx and transport errors but never re-POSTs after a 5xx', async () => {
    const get = setup([jsonResponse(502, {}), new ForgeError('TIMEOUT', 'slow'), jsonResponse(200, pull)]);
    assert.ok((await get.gh.getPullRequest(REF, 7)).ok);
    assert.equal(get.http.requests.length, 3);

    const post = setup([jsonResponse(500, { message: 'oops' })]);
    const result = await post.gh.createIssueComment(REF, 7, 'hi');
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(post.http.requests.length, 1);
  });

  it('retries a label DELETE after a 5xx and reports a label gone by then as removed: false', async () => {
    const { http, gh } = setup([jsonResponse(502, {}), jsonResponse(404, { message: 'Label does not exist' })]);
    assert.deepEqual(await gh.removeLabel(REF, 7, 'bug'), { ok: true, value: { removed: false } });
    assert.equal(http.requests.length, 2);
  });

  it('never re-creates an issue after a 5xx or timeout, but retries a rate limit', async () => {
    for (const failure of [jsonResponse(502, {}), new ForgeError('TIMEOUT', 'slow')]) {
      const { http, gh } = setup([failure]);
      const result = await gh.createIssue(REF, { title: 't', body: 'b' });
      assert.ok(!result.ok);
      assert.equal(http.requests.length, 1);
    }
    const created = { id: 1, number: 2, title: 't', body: 'b', state: 'open', html_url: 'https://github.com/octo/hello-world/issues/2', user, labels: [] };
    const limited = setup([jsonResponse(429, { message: 'slow down' }, { 'retry-after': '1' }), jsonResponse(201, created)]);
    assert.ok((await limited.gh.createIssue(REF, { title: 't', body: 'b' })).ok);
    assert.equal(limited.http.requests.length, 2);
  });

  it('retries a rate-limited POST, which GitHub rejected before acting', async () => {
    const { http, gh } = setup([jsonResponse(403, { message: 'You have exceeded a secondary rate limit' }), jsonResponse(201, comment)], { maxRetryAfterMs: 60_000 });
    const result = await gh.createIssueComment(REF, 7, 'hi');
    assert.ok(result.ok);
    assert.equal(http.requests.length, 2);
  });

  it('stops after maxAttempts', async () => {
    const { http, gh } = setup([jsonResponse(503, {}), jsonResponse(503, {})], { maxAttempts: 2 });
    const result = await gh.getPullRequest(REF, 7);
    assert.ok(!result.ok);
    assert.equal(http.requests.length, 2);
  });

  it('reports non-JSON and wrongly shaped bodies as UPSTREAM', async () => {
    const notJson = setup([{ status: 200, headers: {}, body: '<html>' }]);
    const r1 = await notJson.gh.getPullRequest(REF, 7);
    assert.ok(!r1.ok);
    assert.match(r1.error.message, /not JSON/);

    const wrong = setup([jsonResponse(200, { ...pull, number: 'seven' })]);
    const r2 = await wrong.gh.getPullRequest(REF, 7);
    assert.ok(!r2.ok);
    assert.equal(r2.error.code, 'UPSTREAM');
    assert.deepEqual((r2.error.details['issues'] as { path: unknown }[]).map((i) => i.path), ['number']);
  });

  it('throws for invalid options', () => {
    assert.throws(() => createGitHubRest({ http: new FakeHttpClient([]), token: 't', maxPages: 0 }), RangeError);
  });
});

const run = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  name: 'repro',
  display_title: `repro ${id}`,
  status: 'completed',
  conclusion: 'success',
  event: 'workflow_dispatch',
  head_branch: 'main',
  head_sha: 'ccc',
  run_attempt: 1,
  html_url: `https://github.com/octo/hello-world/actions/runs/${id}`,
  created_at: '2026-12-18T10:00:05Z',
  repository: { id: 1 },
  ...extra,
});
const job = {
  id: 501,
  run_id: 42,
  name: 'build',
  status: 'completed',
  conclusion: 'failure',
  html_url: 'https://github.com/octo/hello-world/actions/runs/42/job/501',
  started_at: '2026-12-18T10:00:10Z',
  completed_at: '2026-12-18T10:01:10Z',
  steps: [
    { name: 'Set up job', number: 1, status: 'completed', conclusion: 'success', started_at: '2026-12-18T10:00:10Z', completed_at: '2026-12-18T10:00:11Z' },
    { name: 'Run tests', number: 2, status: 'completed', conclusion: 'failure', started_at: null, completed_at: null },
  ],
  runner_name: 'GitHub Actions 2',
};
const WORKFLOWS = `${API}/repos/octo/hello-world/actions/workflows`;

describe('createGitHubRest workflow runs', () => {
  it('dispatches a workflow with its ref and string inputs', async () => {
    const { http, gh } = setup([jsonResponse(204, undefined), jsonResponse(204, undefined)]);
    const result = await gh.dispatchWorkflow(REF, 'repro.yml', 'main', { sha: 'ccc', command: 'npm test' });
    assert.deepEqual(result, { ok: true, value: undefined });
    assert.deepEqual([http.requests[0]?.method, http.requests[0]?.url], ['POST', `${WORKFLOWS}/repro.yml/dispatches`]);
    assert.deepEqual(JSON.parse(http.requests[0]?.body ?? ''), { ref: 'main', inputs: { sha: 'ccc', command: 'npm test' } });
    assert.ok((await gh.dispatchWorkflow(REF, 1234, 'refs/tags/v1.0.0')).ok);
    assert.equal(http.requests[1]?.url, `${WORKFLOWS}/1234/dispatches`);
    assert.deepEqual(JSON.parse(http.requests[1]?.body ?? ''), { ref: 'refs/tags/v1.0.0', inputs: {} });
  });

  it('never retries a dispatch after a 5xx or timeout, which may have started a run', async () => {
    for (const reply of [jsonResponse(502, { message: 'Bad Gateway' }), new ForgeError('TIMEOUT', 'slow')]) {
      const { http, gh } = setup([reply]);
      const result = await gh.dispatchWorkflow(REF, 'repro.yml', 'main');
      assert.ok(!result.ok);
      assert.equal(result.error.code, reply instanceof ForgeError ? 'TIMEOUT' : 'UPSTREAM');
      assert.equal(http.requests.length, 1);
    }
  });

  it('retries a rate-limited dispatch, which GitHub refused before acting', async () => {
    const { http, clock, gh } = setup([jsonResponse(429, { message: 'slow down' }, { 'retry-after': '3' }), jsonResponse(204, undefined)]);
    assert.ok((await gh.dispatchWorkflow(REF, 'repro.yml', 'main')).ok);
    assert.equal(http.requests.length, 2);
    assert.deepEqual(clock.sleeps, [3000]);
  });

  it('passes through a 422 for an unknown input or ref without retrying', async () => {
    const { http, gh } = setup([jsonResponse(422, { message: 'Unexpected inputs provided: ["x"]' })]);
    const result = await gh.dispatchWorkflow(REF, 'repro.yml', 'main', { x: '1' });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_INPUT');
    assert.equal(result.error.details['githubMessage'], 'Unexpected inputs provided: ["x"]');
    assert.equal(http.requests.length, 1);
  });

  it('accepts exactly 25 inputs and a payload of exactly 65,535 characters', async () => {
    const { http, gh } = setup([jsonResponse(204, undefined), jsonResponse(204, undefined)]);
    const many = Object.fromEntries(Array.from({ length: MAX_DISPATCH_INPUTS }, (_, i) => [`in${i}`, String(i)]));
    assert.ok((await gh.dispatchWorkflow(REF, 'repro.yml', 'main', many)).ok);
    // {"a":"…"} is 8 characters around the value.
    const full = { a: 'x'.repeat(MAX_DISPATCH_INPUTS_CHARS - 8) };
    assert.equal(JSON.stringify(full).length, MAX_DISPATCH_INPUTS_CHARS);
    assert.ok((await gh.dispatchWorkflow(REF, 'repro.yml', 'main', full)).ok);
    assert.equal(http.requests.length, 2);
  });

  it('refuses inputs past GitHub\'s limits and bad names before sending', async () => {
    const { http, gh } = setup([]);
    const tooMany = Object.fromEntries(Array.from({ length: MAX_DISPATCH_INPUTS + 1 }, (_, i) => [`in${i}`, 'v']));
    const cases: [Record<string, unknown>, string][] = [
      [tooMany, 'inputs'],
      [{ a: 'x'.repeat(MAX_DISPATCH_INPUTS_CHARS + 1) }, 'inputs.a'],
      [{ a: 'x'.repeat(MAX_DISPATCH_INPUTS_CHARS - 7) }, 'inputs'],
      [{ a: 'x'.repeat(40_000), b: 'y'.repeat(40_000) }, 'inputs'],
      [{ count: 3 }, 'inputs.count'],
      [{ flag: true }, 'inputs.flag'],
      [{ 'bad name': 'v' }, 'inputs'],
      [{ '': 'v' }, 'inputs'],
    ];
    for (const [inputs, field] of cases) {
      const result = await gh.dispatchWorkflow(REF, 'repro.yml', 'main', inputs as Record<string, string>);
      assert.ok(!result.ok, field);
      assert.equal(result.error.code, 'INVALID_INPUT');
      assert.equal(result.error.details['field'], field);
    }
    for (const inputs of [null, ['a'], 'a=1']) {
      const result = await gh.dispatchWorkflow(REF, 'repro.yml', 'main', inputs as unknown as Record<string, string>);
      assert.ok(!result.ok);
      assert.equal(result.error.details['field'], 'inputs');
    }
    assert.equal(http.requests.length, 0);
  });

  it('refuses bad workflow ids and refs before sending', async () => {
    const { http, gh } = setup([]);
    for (const workflow of ['../secrets.yml', 'ci', 'ci.yml/x', 'a b.yml', '', 0, 1.5, -2]) {
      const result = await gh.dispatchWorkflow(REF, workflow, 'main');
      assert.ok(!result.ok, String(workflow));
      assert.equal(result.error.details['field'], 'workflow');
    }
    for (const gitRef of ['', '-main', 'a b', 'main\n', 'a:b', 'x'.repeat(1025), 7 as unknown as string]) {
      const result = await gh.dispatchWorkflow(REF, 'ci.yaml', gitRef);
      assert.ok(!result.ok, JSON.stringify(gitRef));
      assert.equal(result.error.details['field'], 'gitRef');
    }
    const repo = await gh.dispatchWorkflow({ owner: 'octo', repo: '..' }, 'ci.yml', 'main');
    assert.ok(!repo.ok);
    assert.equal(repo.error.code, 'INVALID_INPUT');
    assert.equal(http.requests.length, 0);
  });

  it('lists runs across pages with the event and created filters', async () => {
    const page = (n: number) => `${API}/repositories/1/actions/workflows/9/runs?per_page=100&page=${n}`;
    const { http, gh } = setup([
      jsonResponse(200, { total_count: 4, workflow_runs: [run(4), run(3)] }, { link: `<${page(2)}>; rel="next"` }),
      jsonResponse(200, { total_count: 4, workflow_runs: [run(2, { status: 'in_progress', conclusion: null })] }, { link: `<${page(3)}>; rel="next"` }),
      jsonResponse(200, { total_count: 4, workflow_runs: [run(1, { name: null, head_branch: null })] }),
    ]);
    const result = await gh.listWorkflowRuns(REF, 'repro.yml', { event: 'workflow_dispatch', createdAfter: Date.parse('2026-12-18T10:00:00.750Z') });
    assert.ok(result.ok);
    assert.deepEqual(result.value.map((r) => [r.id, r.status, r.conclusion]), [[4, 'completed', 'success'], [3, 'completed', 'success'], [2, 'in_progress', null], [1, 'completed', 'success']]);
    assert.equal('repository' in (result.value[0] ?? {}), false);
    assert.equal(result.value[3]?.name, null);
    const first = new URL(http.requests[0]?.url ?? '');
    assert.equal(first.pathname, '/repos/octo/hello-world/actions/workflows/repro.yml/runs');
    assert.deepEqual([...first.searchParams], [['per_page', '100'], ['event', 'workflow_dispatch'], ['created', '>=2026-12-18T10:00:00Z']]);
    assert.deepEqual(http.requests.slice(1).map((r) => r.url), [page(2), page(3)]);
  });

  it('lists runs without filters and takes a Date for createdAfter', async () => {
    const { http, gh } = setup([jsonResponse(200, { total_count: 0, workflow_runs: [] }), jsonResponse(200, { total_count: 0, workflow_runs: [] })]);
    assert.deepEqual(await gh.listWorkflowRuns(REF, 77), { ok: true, value: [] });
    assert.equal(http.requests[0]?.url, `${WORKFLOWS}/77/runs?per_page=100`);
    assert.ok((await gh.listWorkflowRuns(REF, 'ci.yml', { createdAfter: new Date('2026-12-18T10:00:00Z') })).ok);
    assert.equal(new URL(http.requests[1]?.url ?? '').searchParams.get('created'), '>=2026-12-18T10:00:00Z');
  });

  it('accepts createdAfter from 1970 to the end of 9999 as a four-digit-year time', async () => {
    const empty = () => jsonResponse(200, { total_count: 0, workflow_runs: [] });
    const { http, gh } = setup([empty(), empty()]);
    assert.ok((await gh.listWorkflowRuns(REF, 'ci.yml', { createdAfter: 0 })).ok);
    assert.ok((await gh.listWorkflowRuns(REF, 'ci.yml', { createdAfter: 253_402_300_799_999 })).ok);
    assert.deepEqual(http.requests.map((r) => new URL(r.url).searchParams.get('created')), ['>=1970-01-01T00:00:00Z', '>=9999-12-31T23:59:59Z']);
  });

  it('reports a workflow with more runs than maxPages pages as UPSTREAM, as documented', async () => {
    const next = { link: `<${API}/repositories/1/actions/workflows/9/runs?per_page=100&page=2>; rel="next"` };
    const page = jsonResponse(200, { total_count: 300, workflow_runs: [run(1)] }, next);
    const { http, gh } = setup([page, page], { maxPages: 2 });
    const result = await gh.listWorkflowRuns(REF, 'ci.yml');
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.match(result.error.message, /more than 2 pages/);
    assert.equal(http.requests.length, 2);
  });

  it('refuses bad run filters before sending', async () => {
    const { http, gh } = setup([]);
    const cases: [object, string][] = [
      [{ event: 'push&status=x' }, 'event'],
      [{ event: '' }, 'event'],
      [{ createdAfter: Number.NaN }, 'createdAfter'],
      [{ createdAfter: new Date('nope') }, 'createdAfter'],
      [{ createdAfter: '2026-12-18' }, 'createdAfter'],
      [{ createdAfter: -1 }, 'createdAfter'],
      [{ createdAfter: 253_402_300_800_000 }, 'createdAfter'],
      [{ createdAfter: 8.64e15 }, 'createdAfter'],
      [{ createdAfter: new Date('-000001-12-31T00:00:00Z') }, 'createdAfter'],
    ];
    for (const [options, field] of cases) {
      const result = await gh.listWorkflowRuns(REF, 'ci.yml', options as never);
      assert.ok(!result.ok, field);
      assert.equal(result.error.details['field'], field);
    }
    assert.equal(http.requests.length, 0);
  });

  it('reports a runs page that is not wrapped in workflow_runs as UPSTREAM', async () => {
    const { gh } = setup([jsonResponse(200, [run(1)])]);
    const result = await gh.listWorkflowRuns(REF, 'ci.yml');
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.match(result.error.message, /unexpected response shape/);
  });

  it('gets one run and retries it after a 5xx', async () => {
    const { http, gh } = setup([jsonResponse(503, {}), jsonResponse(200, run(42))]);
    const result = await gh.getWorkflowRun(REF, 42);
    assert.ok(result.ok);
    assert.deepEqual([result.value.id, result.value.display_title, result.value.html_url, result.value.created_at], [
      42,
      'repro 42',
      'https://github.com/octo/hello-world/actions/runs/42',
      '2026-12-18T10:00:05Z',
    ]);
    assert.deepEqual(http.requests.map((r) => r.url), [`${API}/repos/octo/hello-world/actions/runs/42`, `${API}/repos/octo/hello-world/actions/runs/42`]);
    const missing = await setup([jsonResponse(404, { message: 'Not Found' })]).gh.getWorkflowRun(REF, 42);
    assert.ok(!missing.ok);
    assert.equal(missing.error.code, 'NOT_FOUND');
    const bad = await gh.getWorkflowRun(REF, 0);
    assert.ok(!bad.ok);
    assert.equal(bad.error.code, 'INVALID_INPUT');
  });

  it('lists a run\'s jobs and steps across pages', async () => {
    const page2 = `${API}/repositories/1/actions/runs/42/jobs?per_page=100&page=2`;
    const { http, gh } = setup([
      jsonResponse(200, { total_count: 2, jobs: [job] }, { link: `<${page2}>; rel="next"` }),
      jsonResponse(200, { total_count: 2, jobs: [{ ...job, id: 502, name: 'lint', status: 'queued', conclusion: null, html_url: null, started_at: null, completed_at: null, steps: [] }] }),
    ]);
    const result = await gh.listRunJobs(REF, 42);
    assert.ok(result.ok);
    assert.deepEqual(result.value.map((j) => [j.id, j.name, j.status, j.conclusion]), [[501, 'build', 'completed', 'failure'], [502, 'lint', 'queued', null]]);
    assert.deepEqual(result.value[0]?.steps?.map((s) => [s.number, s.name, s.conclusion]), [[1, 'Set up job', 'success'], [2, 'Run tests', 'failure']]);
    assert.equal('runner_name' in (result.value[0] ?? {}), false);
    assert.deepEqual(http.requests.map((r) => r.url), [`${API}/repos/octo/hello-world/actions/runs/42/jobs?per_page=100`, page2]);
  });
});

describe('createGitHubRest pull request lists, issues and file contents', () => {
  const listItem = (number: number) => ({
    id: number,
    number,
    title: `PR ${number}`,
    body: null,
    state: 'closed',
    draft: false,
    html_url: `https://github.com/octo/hello-world/pull/${number}`,
    user,
    author_association: 'CONTRIBUTOR',
    labels: [{ id: 1, name: 'bug' }],
    merged_at: '2026-12-01T00:00:00Z',
    created_at: '2026-11-30T00:00:00Z',
    closed_at: '2026-12-01T00:00:00Z',
    head: { ref: 'fix', sha: 'aaa', repo: null },
    base: { ref: 'main', sha: 'bbb', repo: { full_name: 'octo/hello-world' } },
  });
  const page = (from: number, count: number, next?: string): FakeReply =>
    jsonResponse(200, Array.from({ length: count }, (_, i) => listItem(from + i)), next === undefined ? {} : { link: `<${next}>; rel="next"` });

  it('lists pull requests with the filters and keeps the fields products read', async () => {
    const { http, gh } = setup([page(1, 2)]);
    const result = await gh.listPullRequests(REF, { state: 'closed', base: 'main', sort: 'updated', direction: 'asc', limit: 10 });
    assert.ok(result.ok);
    assert.equal(result.value.length, 2);
    const first = result.value[0];
    assert.equal(first?.merged_at, '2026-12-01T00:00:00Z');
    assert.equal(first?.author_association, 'CONTRIBUTOR');
    assert.deepEqual(first?.labels, [{ name: 'bug' }]);
    assert.equal(first?.base.repo.full_name, 'octo/hello-world');
    assert.equal(http.requests[0]?.url, `${API}/repos/octo/hello-world/pulls?per_page=10&state=closed&sort=updated&direction=asc&base=main`);
  });

  it('stops paginating at the limit', async () => {
    const next = `${API}/repos/octo/hello-world/pulls?per_page=100&page=2`;
    const { http, gh } = setup([page(1, 100, next), page(101, 100, `${next}3`)]);
    const result = await gh.listPullRequests(REF, { state: 'all', limit: 150 });
    assert.ok(result.ok);
    assert.equal(result.value.length, 150);
    assert.equal(result.value.at(-1)?.number, 150);
    assert.equal(http.requests.length, 2);
    const small = setup([page(1, 3, next)]);
    const three = await small.gh.listPullRequests(REF, { limit: 3 });
    assert.ok(three.ok);
    assert.equal(three.value.length, 3);
    assert.equal(small.http.requests.length, 1, 'no page is read once the limit is reached');
    assert.match(small.http.requests[0]?.url ?? '', /per_page=3&state=open&sort=created&direction=desc$/);
  });

  it('refuses bad list options before sending', async () => {
    const { http, gh } = setup([]);
    for (const options of [{ limit: 0 }, { limit: 1.5 }, { limit: 5, state: 'merged' }, { limit: 5, sort: 'x' }, { limit: 5, direction: 'up' }, { limit: 5, base: 'a b' }, { limit: 5, base: '-x' }]) {
      const result = await gh.listPullRequests(REF, options as never);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_INPUT');
    }
    assert.equal(http.requests.length, 0);
  });

  it('reads an issue and says whether it is a pull request', async () => {
    const issue = { id: 3, number: 12, title: 'Crash', body: 'steps', state: 'open', html_url: 'https://github.com/octo/hello-world/issues/12', user, author_association: 'NONE', labels: [{ name: 'bug' }, { name: 'p1' }] };
    const { http, gh } = setup([jsonResponse(200, issue), jsonResponse(200, { ...issue, body: null, pull_request: { url: 'x' } })]);
    const plain = await gh.getIssue(REF, 12);
    assert.ok(plain.ok);
    assert.deepEqual(plain.value, {
      number: 12,
      title: 'Crash',
      body: 'steps',
      state: 'open',
      url: 'https://github.com/octo/hello-world/issues/12',
      user: { login: 'octocat', type: 'User' },
      authorAssociation: 'NONE',
      labels: ['bug', 'p1'],
      isPullRequest: false,
    });
    const pr = await gh.getIssue(REF, 12);
    assert.ok(pr.ok);
    assert.equal(pr.value.isPullRequest, true);
    assert.equal(pr.value.body, null);
    assert.equal(http.requests[0]?.url, `${API}/repos/octo/hello-world/issues/12`);
  });

  it('maps a missing issue or file to NOT_FOUND', async () => {
    const { gh } = setup([jsonResponse(404, { message: 'Not Found' }), jsonResponse(404, { message: 'Not Found' })]);
    const issue = await gh.getIssue(REF, 99);
    const file = await gh.getContent(REF, 'missing.md');
    assert.ok(!issue.ok && !file.ok);
    assert.equal(issue.error.code, 'NOT_FOUND');
    assert.equal(file.error.code, 'NOT_FOUND');
  });

  const fileJson = (text: string, extra: Record<string, unknown> = {}) => {
    const b64 = Buffer.from(text).toString('base64');
    // GitHub wraps base64 at 60 characters.
    const wrapped = b64.replace(/(.{60})/g, '$1\n');
    return { type: 'file', encoding: 'base64', size: Buffer.byteLength(text), name: 'x', path: 'docs/a b.md', sha: 'abc', content: wrapped, ...extra };
  };

  it('reads and decodes a file at a ref, encoding each path segment', async () => {
    const text = 'héllo\n'.repeat(30);
    const { http, gh } = setup([jsonResponse(200, fileJson(text))]);
    const result = await gh.getContent(REF, 'docs/a b.md', { gitRef: 'feature/x' });
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    assert.equal(result.value.text, text);
    assert.equal(result.value.size, Buffer.byteLength(text));
    assert.equal(result.value.bytes.byteLength, result.value.size);
    assert.equal(result.value.sha, 'abc');
    assert.equal(http.requests[0]?.url, `${API}/repos/octo/hello-world/contents/docs/a%20b.md?ref=feature%2Fx`);
  });

  it('returns the path GitHub reports, which is the target when GitHub followed a symlink', async () => {
    const { gh } = setup([jsonResponse(200, fileJson('real\n', { path: 'config/real.yml' }))]);
    const result = await gh.getContent(REF, 'link.yml');
    assert.ok(result.ok);
    assert.equal(result.value.path, 'config/real.yml');
    assert.equal(result.value.text, 'real\n');
  });

  it('refuses a directory, symlink or submodule where a file was expected', async () => {
    const { gh } = setup([jsonResponse(200, [{ type: 'file', name: 'a' }]), jsonResponse(200, { ...fileJson(''), type: 'symlink' })]);
    const dir = await gh.getContent(REF, 'docs');
    assert.ok(!dir.ok);
    assert.equal(dir.error.code, 'INVALID_INPUT');
    assert.equal(dir.error.details['type'], 'dir');
    const link = await gh.getContent(REF, 'link');
    assert.ok(!link.ok);
    assert.equal(link.error.details['type'], 'symlink');
  });

  it('refuses a file over the cap, one GitHub did not inline, and bad base64', async () => {
    const { gh } = setup([
      jsonResponse(200, fileJson('12345')),
      jsonResponse(200, { ...fileJson(''), size: 5_000_000, encoding: 'none', content: '' }),
      jsonResponse(200, fileJson('abc', { content: '!!notbase64!!' })),
      jsonResponse(200, fileJson('abc', { size: 4 })),
    ]);
    const over = await gh.getContent(REF, 'a', { maxBytes: 4 });
    assert.ok(!over.ok);
    assert.equal(over.error.code, 'BUDGET_EXCEEDED');
    const big = await gh.getContent(REF, 'a', { maxBytes: 10_000_000 });
    assert.ok(!big.ok);
    assert.equal(big.error.code, 'BUDGET_EXCEEDED');
    const bad = await gh.getContent(REF, 'a');
    assert.ok(!bad.ok);
    assert.equal(bad.error.code, 'UPSTREAM');
    const short = await gh.getContent(REF, 'a');
    assert.ok(!short.ok);
    assert.equal(short.error.code, 'UPSTREAM');
    assert.equal(DEFAULT_CONTENT_MAX_BYTES, 1024 * 1024);
  });

  it('refuses unsafe paths and refs before sending', async () => {
    const { http, gh } = setup([]);
    for (const path of ['', '/etc/passwd', '../secret', 'a/../b', 'a/./b', 'a//b', 'a/', 'a\\b', 'a\u0000b', 'a/\uD800b', 'x'.repeat(4097)]) {
      const result = await gh.getContent(REF, path);
      assert.ok(!result.ok, JSON.stringify(path));
      assert.equal(result.error.code, 'INVALID_INPUT');
      assert.equal(result.error.details['field'], 'path');
    }
    for (const gitRef of ['', '-x', 'a b', 'a:b']) {
      const result = await gh.getContent(REF, 'ok.md', { gitRef });
      assert.ok(!result.ok);
      assert.equal(result.error.details['field'], 'gitRef');
    }
    const cap = await gh.getContent(REF, 'ok.md', { maxBytes: 0 });
    assert.ok(!cap.ok);
    assert.equal(http.requests.length, 0);
  });
});

describe('createGitHubRest run artifacts', () => {
  const artifact = (id: number, name: string, expired = false) => ({
    id,
    node_id: 'x',
    name,
    size_in_bytes: 120,
    expired,
    archive_download_url: `${API}/repos/octo/hello-world/actions/artifacts/${id}/zip`,
    created_at: '2023-11-14T22:13:20Z',
    expires_at: '2024-02-12T22:13:20Z',
  });
  const zip = new Uint8Array([0x50, 0x4b, 0x05, 0x06]);
  const signed = 'https://pipelines.example.net/blob/a.zip?sig=SECRET';
  const redirect = (location: string): FakeReply => ({ status: 302, headers: { location }, body: '' });

  it('lists the artifacts of a run, following pagination', async () => {
    const { http, gh } = setup([
      jsonResponse(200, { total_count: 2, artifacts: [artifact(1, 'junit')] }, { link: `<${API}/repos/octo/hello-world/actions/runs/42/artifacts?per_page=100&page=2>; rel="next"` }),
      jsonResponse(200, { total_count: 2, artifacts: [artifact(2, 'logs', true)] }),
    ]);
    const result = await gh.listRunArtifacts(REF, 42);
    assert.ok(result.ok);
    assert.deepEqual(result.value.map((a) => [a.id, a.name, a.expired]), [[1, 'junit', false], [2, 'logs', true]]);
    assert.equal(http.requests[0]?.url, `${API}/repos/octo/hello-world/actions/runs/42/artifacts?per_page=100`);
  });

  it('downloads an artifact from the signed redirect without the token', async () => {
    const { http, gh } = setup([redirect(signed), bytesResponse(200, zip)]);
    const result = await gh.downloadArtifact(REF, 9, { maxBytes: 100 });
    assert.ok(result.ok);
    assert.deepEqual(result.value, zip);
    const [api, blob] = http.requests;
    assert.equal(api?.url, `${API}/repos/octo/hello-world/actions/artifacts/9/zip`);
    assert.equal(api?.headers?.['authorization'], 'Bearer ghs_test');
    assert.equal(blob?.url, signed);
    assert.equal(blob?.responseType, 'bytes');
    assert.equal(blob?.maxResponseBytes, 100);
    assert.ok(!Object.keys(blob?.headers ?? {}).some((name) => name.toLowerCase() === 'authorization'));
  });

  it('uses the default cap when none is given', async () => {
    const { http, gh } = setup([redirect(signed), bytesResponse(200, zip)]);
    assert.ok((await gh.downloadArtifact(REF, 9)).ok);
    assert.equal(http.requests[1]?.maxResponseBytes, DEFAULT_ARTIFACT_MAX_BYTES);
  });

  for (const [label, location] of [
    ['http', 'http://pipelines.example.net/a.zip?sig=SECRET'],
    ['relative', '/a.zip'],
    ['credentials', 'https://user:pw@pipelines.example.net/a.zip'],
    ['missing', ''],
  ] as const) {
    it(`refuses a ${label} redirect location without fetching it`, async () => {
      const { http, gh } = setup([redirect(location)]);
      const result = await gh.downloadArtifact(REF, 9);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'UPSTREAM');
      assert.doesNotMatch(result.error.message, /SECRET|pw/);
      assert.equal(http.requests.length, 1);
    });
  }

  it('does not follow a second redirect', async () => {
    const { http, gh } = setup([redirect(signed), redirect('https://elsewhere.example/b.zip')]);
    const result = await gh.downloadArtifact(REF, 9);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.match(result.error.message, /further redirect is not followed/);
    assert.doesNotMatch(result.error.message, /SECRET/);
    assert.equal(http.requests.length, 2);
  });

  it('maps an expired artifact (410) to NOT_FOUND', async () => {
    const { gh } = setup([jsonResponse(410, { message: 'Artifact has expired' })]);
    const result = await gh.downloadArtifact(REF, 9);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'NOT_FOUND');
  });

  it('refuses a body over the cap even from a client that ignores it', async () => {
    const { gh } = setup([redirect(signed), bytesResponse(200, new Uint8Array(101))]);
    const result = await gh.downloadArtifact(REF, 9, { maxBytes: 100 });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(result.error.details['limit'], 'maxResponseBytes');
  });

  it('refuses a bad cap or id before sending', async () => {
    const { http, gh } = setup([]);
    for (const result of [await gh.downloadArtifact(REF, 9, { maxBytes: 0 }), await gh.downloadArtifact(REF, -1)]) {
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_INPUT');
    }
    assert.equal(http.requests.length, 0);
  });
});

describe('errorFromResponse', () => {
  const where = 'GET https://api.github.com/x';
  it('reads an HTTP-date retry-after and strips control characters from the message', () => {
    const now = Date.parse('2026-11-30T10:00:00Z');
    const error = errorFromResponse(
      jsonResponse(429, { message: 'line1\n\u001b[31mred\u0007' + 'x'.repeat(500) }, { 'retry-after': 'Mon, 30 Nov 2026 10:00:05 GMT' }),
      where,
      now,
    );
    assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.retryAfterMs, 5000);
    const message = String(error.details['githubMessage']);
    assert.equal(message.length, 200);
    assert.ok(message.startsWith('line1 [31mred x'));
    assert.equal(error.message, `${where} returned 429`);
  });

  it('defaults a secondary rate limit to a one-minute wait and handles a non-JSON body', () => {
    const error = errorFromResponse({ status: 429, headers: {}, body: 'Too Many Requests' }, where, 0);
    assert.equal(error.retryAfterMs, 60_000);
    assert.deepEqual(error.details, { status: 429 });
  });

  it('maps 5xx and unexpected statuses to UPSTREAM', () => {
    assert.equal(errorFromResponse(jsonResponse(500, {}), where, 0).code, 'UPSTREAM');
    assert.equal(errorFromResponse(jsonResponse(101, {}), where, 0).code, 'UPSTREAM');
  });

  it('maps redirects to NOT_FOUND and drops a relative or missing location', () => {
    const relative = errorFromResponse(jsonResponse(302, {}, { location: '/elsewhere' }), where, 0);
    assert.equal(relative.code, 'NOT_FOUND');
    assert.deepEqual(relative.details, { status: 302 });
    assert.equal(errorFromResponse(jsonResponse(307, {}), where, 0).retryable, false);
  });
});

describe('parseLinkHeader', () => {
  const cases: [string, Record<string, string>][] = [
    ['', {}],
    ['<https://a/?page=2>; rel="next"', { next: 'https://a/?page=2' }],
    ['<https://a/2>; rel="next", <https://a/9>; rel="last"', { next: 'https://a/2', last: 'https://a/9' }],
    ['<https://a/2>;rel=next', { next: 'https://a/2' }],
    ['<https://a/1>; rel="prev first"', { prev: 'https://a/1', first: 'https://a/1' }],
    ['garbage, <https://a/2>; title="x"', {}],
    ['<https://a/2>; rel="next", <https://a/3>; rel="next"', { next: 'https://a/2' }],
    ['<https://a/p>; rel="__proto__"', JSON.parse('{"__proto__":"https://a/p"}') as Record<string, string>],
    ['<https://a/search?q=a,b&page=2>; rel="next"', { next: 'https://a/search?q=a,b&page=2' }],
    // Found by the FC-044 fuzz test: a rel of only white space gave an empty "" key.
    ['<https://a/1>; rel="\u2029", <https://a/2>; rel=" \u00a0 next "', { next: 'https://a/2' }],
  ];
  for (const [header, expected] of cases) {
    it(JSON.stringify(header), () => assert.deepEqual(parseLinkHeader(header), expected));
  }
});
