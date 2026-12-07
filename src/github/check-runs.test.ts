import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkRunPayloads, type CheckRunAnnotation, type CreateCheckRunInput } from './check-runs.ts';
import { createGitHubRest } from './rest.ts';
import { FakeHttpClient, jsonResponse, type FakeReply } from '../http/fake.ts';
import { FakeClock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';

const REF = { owner: 'octo', repo: 'hello-world' };
const RUNS = 'https://api.github.com/repos/octo/hello-world/check-runs';
const SHA = 'a'.repeat(40);
const run = { id: 42, name: 'proof', head_sha: SHA, status: 'completed', conclusion: 'neutral', html_url: 'https://github.com/x', app: {} };

function setup(replies: FakeReply[] | ((index: number) => FakeReply)) {
  const http = new FakeHttpClient(typeof replies === 'function' ? (_r, i) => replies(i) : replies);
  const clock = new FakeClock({ start: 1_700_000_000_000, autoAdvance: true });
  return { http, gh: createGitHubRest({ http, token: 'ghs_test', clock, random: () => 0 }) };
}

const note = (i: number): CheckRunAnnotation => ({ path: `src/f${i}.ts`, startLine: i + 1, endLine: i + 1, level: 'warning', message: `m${i}` });
const output = (n: number) => ({ title: 'PRoof', summary: 'Sum', text: 'Details', annotations: Array.from({ length: n }, (_, i) => note(i)) });
const input = (n: number): CreateCheckRunInput => ({ name: 'proof', headSha: SHA, status: 'completed', conclusion: 'neutral', output: output(n) });
const bodies = (http: FakeHttpClient) => http.requests.map((r) => JSON.parse(r.body ?? 'null') as Record<string, any>);

describe('createCheckRun', () => {
  it('posts the run with GitHub field names', async () => {
    const { http, gh } = setup([jsonResponse(201, run)]);
    const created = await gh.createCheckRun(REF, {
      ...input(0),
      detailsUrl: 'https://proof.dev/r/1',
      externalId: 'r1',
      startedAt: '2026-12-07T00:00:00Z',
      output: { title: 'T', summary: 'S', annotations: [{ ...note(0), startColumn: 2, endColumn: 5, title: 'Why', rawDetails: 'raw' }] },
    });
    assert.ok(created.ok);
    assert.equal(created.value.id, 42);
    assert.equal('app' in created.value, false);
    assert.equal(http.requests[0]?.method, 'POST');
    assert.equal(http.requests[0]?.url, RUNS);
    assert.deepEqual(bodies(http)[0], {
      name: 'proof',
      head_sha: SHA,
      status: 'completed',
      conclusion: 'neutral',
      details_url: 'https://proof.dev/r/1',
      external_id: 'r1',
      started_at: '2026-12-07T00:00:00Z',
      output: {
        title: 'T',
        summary: 'S',
        annotations: [
          { path: 'src/f0.ts', start_line: 1, end_line: 1, start_column: 2, end_column: 5, annotation_level: 'warning', message: 'm0', title: 'Why', raw_details: 'raw' },
        ],
      },
    });
  });

  for (const [count, requests] of [[0, 1], [50, 1], [51, 2], [120, 3]] as const) {
    it(`sends ${count} annotations in ${requests} request(s) of at most 50`, async () => {
      const { http, gh } = setup(() => jsonResponse(200, run));
      assert.ok((await gh.createCheckRun(REF, input(count))).ok);
      assert.equal(http.requests.length, requests);
      const sent = bodies(http);
      assert.deepEqual(sent.map((b) => b['output']['annotations']?.length ?? 0), [50, 50, 20].slice(0, requests).map((n, i) => Math.min(n, count - 50 * i)));
      assert.deepEqual(sent.flatMap((b) => b['output']['annotations'] ?? []).map((a: any) => a.message), output(count).annotations.map((a) => a.message));
      for (const [i, request] of http.requests.slice(1).entries()) {
        assert.equal(request.method, 'PATCH');
        assert.equal(request.url, `${RUNS}/42`);
        assert.deepEqual(Object.keys(sent[i + 1] ?? {}), ['output'], 'follow-ups only add annotations');
        assert.equal(sent[i + 1]?.['output']['title'], 'PRoof');
        assert.equal(sent[i + 1]?.['output']['summary'], 'Sum');
      }
    });
  }

  it('reports the run id and annotations sent when a later batch fails, without retrying it', async () => {
    const { http, gh } = setup([jsonResponse(201, run), jsonResponse(200, run), jsonResponse(502, { message: 'boom' })]);
    const result = await gh.createCheckRun(REF, input(120));
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(result.error.details['checkRunId'], 42);
    assert.equal(result.error.details['annotationsSent'], 100);
    assert.equal(result.error.details['status'], 502);
    assert.equal(http.requests.length, 3, 'an append is not resent after a 5xx');
  });

  it('maps API errors and does not retry the create', async () => {
    const { http, gh } = setup([jsonResponse(422, { message: 'No commit found for SHA' })]);
    const result = await gh.createCheckRun(REF, input(0));
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_INPUT');
    assert.equal(result.error.details['githubMessage'], 'No commit found for SHA');
    assert.equal(http.requests.length, 1);
  });

  it('rejects a bad repository before sending anything', async () => {
    const { http, gh } = setup([]);
    const result = await gh.createCheckRun({ owner: 'octo', repo: '..' }, input(0));
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_INPUT');
    assert.equal(http.requests.length, 0);
  });
});

describe('updateCheckRun', () => {
  it('patches only the fields given', async () => {
    const { http, gh } = setup([jsonResponse(200, run)]);
    assert.ok((await gh.updateCheckRun(REF, 42, { status: 'in_progress' })).ok);
    assert.equal(http.requests[0]?.method, 'PATCH');
    assert.equal(http.requests[0]?.url, `${RUNS}/42`);
    assert.deepEqual(bodies(http)[0], { status: 'in_progress' });
  });

  it('retries a plain update but not one that appends annotations', async () => {
    const plain = setup([jsonResponse(502, {}), jsonResponse(200, run)]);
    assert.ok((await plain.gh.updateCheckRun(REF, 42, { conclusion: 'success' })).ok);
    assert.equal(plain.http.requests.length, 2);
    const appending = setup([jsonResponse(502, {})]);
    const result = await appending.gh.updateCheckRun(REF, 42, { output: output(3) });
    assert.ok(!result.ok);
    assert.equal(appending.http.requests.length, 1);
  });

  it('still retries an appending update that was rate limited, since GitHub did not act on it', async () => {
    const { http, gh } = setup([jsonResponse(429, {}, { 'retry-after': '1' }), jsonResponse(200, run)]);
    assert.ok((await gh.updateCheckRun(REF, 42, { output: output(3) })).ok);
    assert.equal(http.requests.length, 2);
  });

  it('batches annotations on update too', async () => {
    const { http, gh } = setup(() => jsonResponse(200, run));
    assert.ok((await gh.updateCheckRun(REF, 42, { output: output(51) })).ok);
    assert.deepEqual(http.requests.map((r) => `${r.method} ${r.url}`), [`PATCH ${RUNS}/42`, `PATCH ${RUNS}/42`]);
  });

  it('reports the run id and annotations sent when a later update batch fails, without retrying it', async () => {
    const { http, gh } = setup([jsonResponse(200, run), jsonResponse(504, { message: 'timeout' })]);
    const result = await gh.updateCheckRun(REF, 42, { output: output(75) });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(result.error.details['checkRunId'], 42);
    assert.equal(result.error.details['annotationsSent'], 50, 'the first PATCH carried 50');
    assert.equal(http.requests.length, 2);
    assert.deepEqual(http.requests.map((r) => r.method), ['PATCH', 'PATCH']);
  });

  it('rejects a bad check run id', async () => {
    const { gh } = setup([]);
    const result = await gh.updateCheckRun(REF, 0, { status: 'queued' });
    assert.ok(!result.ok && result.error instanceof ForgeError && result.error.code === 'INVALID_INPUT');
  });
});

describe('checkRunPayloads validation', () => {
  const long = 'x'.repeat(65_536);
  const cases: [string, Partial<CreateCheckRunInput> | Record<string, unknown>, RegExp][] = [
    ['short sha', { headSha: 'abc123' }, /headSha/],
    ['blank name', { name: '  ' }, /name/],
    ['unknown status', { status: 'done' }, /status/],
    ['unknown conclusion', { conclusion: 'stale' }, /conclusion/],
    ['completed without conclusion', { conclusion: undefined }, /needs a conclusion/],
    ['conclusion while in progress', { status: 'in_progress' }, /needs status completed/],
    ['action_required without url', { conclusion: 'action_required' }, /detailsUrl/],
    ['blank title', { output: { title: '', summary: 's' } }, /title/],
    ['empty summary', { output: { title: 't', summary: '' } }, /summary/],
    ['completedAt without conclusion', { status: 'in_progress', conclusion: undefined, completedAt: '2026-12-07T00:00:00Z' }, /completedAt needs a conclusion/],
    ['long summary', { output: { title: 't', summary: long } }, /summary is over 65535 bytes/],
    ['long text', { output: { title: 't', summary: 's', text: long } }, /text must be at most 65535 bytes/],
    ['summary over the limit in UTF-8 bytes', { output: { title: 't', summary: '検'.repeat(21_846) } }, /summary is over 65535 bytes/],
    ['text over the limit in UTF-8 bytes', { output: { title: 't', summary: 's', text: '😀'.repeat(16_384) } }, /text must be at most 65535 bytes/],
    ['message over the limit in UTF-8 bytes', { output: { title: 't', summary: 's', annotations: [{ ...note(0), message: 'é'.repeat(32_768) }] } }, /message of at most 65535 bytes/],
    ['raw details over the limit in UTF-8 bytes', { output: { title: 't', summary: 's', annotations: [{ ...note(0), rawDetails: '検'.repeat(21_846) }] } }, /rawDetails over 65535 bytes/],
    ['annotation without path', { output: { title: 't', summary: 's', annotations: [{ ...note(0), path: '' }] } }, /annotation 0 needs a path/],
    ['reversed lines', { output: { title: 't', summary: 's', annotations: [note(0), { ...note(1), startLine: 5, endLine: 4 }] } }, /annotation 1 .*startLine <= endLine/],
    ['columns over many lines', { output: { title: 't', summary: 's', annotations: [{ ...note(0), endLine: 3, startColumn: 1 }] } }, /one line/],
    ['end column before start', { output: { title: 't', summary: 's', annotations: [{ ...note(0), startColumn: 4, endColumn: 2 }] } }, /endColumn/],
    ['bad level', { output: { title: 't', summary: 's', annotations: [{ ...note(0), level: 'error' }] } }, /level/],
    ['long message', { output: { title: 't', summary: 's', annotations: [{ ...note(0), message: long }] } }, /message/],
    ['long annotation title', { output: { title: 't', summary: 's', annotations: [{ ...note(0), title: 'x'.repeat(256) }] } }, /title over 255/],
  ];
  for (const [label, change, pattern] of cases) {
    it(`rejects ${label}`, () => {
      const result = checkRunPayloads({ ...input(0), ...change } as CreateCheckRunInput);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_INPUT');
      assert.match(result.error.message, pattern);
    });
  }

  it('accepts a conclusion without a status and an uppercase sha', () => {
    const result = checkRunPayloads({ name: 'proof', headSha: SHA.toUpperCase(), conclusion: 'success' });
    assert.ok(result.ok);
    assert.deepEqual(result.value, { first: { name: 'proof', head_sha: SHA.toUpperCase(), conclusion: 'success' }, more: [] });
  });

  it('accepts output at exactly the byte limit', () => {
    const max = 'x'.repeat(65_535);
    assert.ok(checkRunPayloads({ ...input(0), output: { title: 't', summary: max, text: max } }).ok);
    const cjk = '検'.repeat(21_845); // 65,535 bytes
    const note0 = { ...note(0), message: cjk, rawDetails: cjk };
    assert.ok(checkRunPayloads({ ...input(0), output: { title: 't', summary: cjk, text: cjk, annotations: [note0] } }).ok);
  });

  it('accepts completedAt with a conclusion', () => {
    assert.ok(checkRunPayloads({ conclusion: 'success', completedAt: '2026-12-07T00:00:00Z' }).ok);
  });
});
