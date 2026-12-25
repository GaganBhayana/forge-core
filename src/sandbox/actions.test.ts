import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ACTIONS_RUN_NAME_PREFIX,
  CORRELATION_INPUT,
  DEFAULT_ACTIONS_TIMEOUT_MS,
  createActionsDispatchRunner,
  type ActionsDispatchRunnerOptions,
} from './actions.ts';
import { parseYaml, type YamlValue } from '../config/yaml.ts';
import { createGitHubRest } from '../github/rest.ts';
import { FakeHttpClient, bytesResponse, jsonResponse, type FakeReply } from '../http/fake.ts';
import { buildZip, type TestZipEntry } from '../../test/helpers/zip.ts';
import type { HttpRequest } from '../http/client.ts';
import { FakeClock } from '../util/clock.ts';

const START = 1_700_000_000_000;
const REPO = { owner: 'octo', repo: 'hello-world' };
const API = 'https://api.github.com/repos/octo/hello-world/actions';
const ID = 'corr-0001';

function runJson(id: number, title: string, status: string, conclusion: string | null = null) {
  return {
    id,
    name: 'forge-sandbox',
    display_title: title,
    status,
    conclusion,
    event: 'workflow_dispatch',
    head_branch: 'forge-sandbox',
    head_sha: 'abc123',
    run_attempt: 1,
    html_url: `https://github.com/octo/hello-world/actions/runs/${id}`,
    created_at: '2023-11-14T22:13:20Z',
  };
}

const jobsJson = (conclusion: string, failedStep?: number) => ({
  total_count: 1,
  jobs: [
    {
      id: 501,
      run_id: 77,
      name: 'run',
      status: 'completed',
      conclusion,
      html_url: 'https://github.com/octo/hello-world/actions/runs/77/job/501',
      steps: [1, 2, 3].map((number) => ({
        name: ['Set up job', 'Check out the commit under test', 'Run the command'][number - 1],
        number,
        status: 'completed',
        conclusion: number === failedStep ? 'failure' : 'success',
      })),
    },
  ],
});

/** What the fake GitHub does. Each reply list is used in order, then the last entry repeats. */
interface Script {
  readonly dispatch?: FakeReply;
  /** Replies to the run listing; a function gets the correlation id that was dispatched. */
  readonly list: readonly ((id: string) => FakeReply)[];
  readonly get?: readonly FakeReply[];
  /** One reply for every jobs read, or a list used in order like the others. */
  readonly jobs?: FakeReply | readonly FakeReply[];
  /** Replies to any other request (artifact listing and downloads); undefined means unexpected. */
  readonly other?: (request: HttpRequest) => FakeReply | undefined;
}

function fakeGitHub(script: Script, options: Partial<ActionsDispatchRunnerOptions> = {}) {
  const clock = new FakeClock({ start: START, autoAdvance: true });
  let dispatched = '';
  let lists = 0;
  let gets = 0;
  let jobReads = 0;
  const pick = <T>(replies: readonly T[], index: number): T => replies[Math.min(index, replies.length - 1)] as T;
  const http = new FakeHttpClient((request: HttpRequest) => {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname.endsWith('/actions/workflows/forge-sandbox.yml/dispatches')) {
      const body = JSON.parse(String(request.body)) as { inputs: Record<string, string> };
      dispatched = body.inputs[CORRELATION_INPUT] ?? '';
      return script.dispatch ?? { status: 204, headers: {}, body: '' };
    }
    if (request.method === 'GET' && url.pathname.endsWith('/actions/workflows/forge-sandbox.yml/runs')) {
      return pick(script.list, lists++)(dispatched);
    }
    if (request.method === 'GET' && /\/actions\/runs\/\d+\/jobs$/.test(url.pathname)) {
      const jobs = script.jobs ?? jsonResponse(200, jobsJson('success'));
      return Array.isArray(jobs) ? pick(jobs as readonly FakeReply[], jobReads++) : (jobReads++, jobs as FakeReply);
    }
    if (request.method === 'GET' && /\/actions\/runs\/\d+$/.test(url.pathname)) {
      return pick(script.get ?? [], gets++);
    }
    const reply = script.other?.(request);
    if (reply !== undefined) return reply;
    throw new Error(`unexpected request ${request.method} ${request.url}`);
  });
  // One attempt per request, so the runner's own handling of RATE_LIMITED is what the tests see.
  const github = createGitHubRest({ http, token: 'ghs_test', clock, maxAttempts: 1 });
  let next = 0;
  const runner = createActionsDispatchRunner({
    github,
    repo: REPO,
    workflowFile: 'forge-sandbox.yml',
    ref: 'forge-sandbox',
    clock,
    pollMs: 1_000,
    maxPollMs: 8_000,
    correlationId: () => (next++ === 0 ? ID : `corr-${String(next).padStart(4, '0')}`),
    ...options,
  });
  return { http, clock, runner, calls: () => ({ lists, gets }), jobReads: () => jobReads };
}

const runs = (...items: unknown[]) => jsonResponse(200, { total_count: items.length, workflow_runs: items });
const mine = (status: string, conclusion: string | null = null) => (id: string) =>
  runs(runJson(77, ACTIONS_RUN_NAME_PREFIX + id, status, conclusion));
const none = () => runs();
const rateLimited = (seconds: number): FakeReply =>
  jsonResponse(429, { message: 'You have exceeded a secondary rate limit' }, { 'retry-after': String(seconds) });

describe('createActionsDispatchRunner', () => {
  it('dispatches with a correlation id, finds the run, waits for it and returns jobs and steps', async () => {
    const { http, clock, runner, calls } = fakeGitHub({
      list: [none, mine('queued')],
      get: [jsonResponse(200, runJson(77, `sandbox ${ID}`, 'in_progress')), jsonResponse(200, runJson(77, `sandbox ${ID}`, 'completed', 'success'))],
    });
    const result = await runner.run({ inputs: { sha: 'def456', command: 'npm test' } });
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    assert.deepEqual(result.value, {
      correlationId: ID,
      runId: 77,
      url: 'https://github.com/octo/hello-world/actions/runs/77',
      conclusion: 'success',
      headSha: 'abc123',
      jobs: [
        {
          id: 501,
          name: 'run',
          status: 'completed',
          conclusion: 'success',
          url: 'https://github.com/octo/hello-world/actions/runs/77/job/501',
          steps: [
            { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success' },
            { number: 2, name: 'Check out the commit under test', status: 'completed', conclusion: 'success' },
            { number: 3, name: 'Run the command', status: 'completed', conclusion: 'success' },
          ],
        },
      ],
      durationMs: 2_000,
    });
    assert.deepEqual(calls(), { lists: 2, gets: 2 });
    assert.deepEqual(clock.sleeps, [1_000, 1_000]);

    const dispatch = http.requests[0];
    assert.equal(dispatch?.url, `${API}/workflows/forge-sandbox.yml/dispatches`);
    assert.deepEqual(JSON.parse(String(dispatch?.body)), {
      ref: 'forge-sandbox',
      inputs: { sha: 'def456', command: 'npm test', correlation_id: ID },
    });
    // Runs are listed from five minutes before the dispatch, cut to the second.
    const list = new URL(String(http.requests[1]?.url));
    assert.equal(list.searchParams.get('event'), 'workflow_dispatch');
    assert.equal(list.searchParams.get('created'), `>=${new Date(START - 300_000).toISOString().replace('.000Z', 'Z')}`);
  });

  it('returns a failed run with the failed step as a successful result', async () => {
    const { runner, calls } = fakeGitHub({
      list: [mine('completed', 'failure')],
      jobs: jsonResponse(200, jobsJson('failure', 3)),
    });
    const result = await runner.run();
    assert.ok(result.ok);
    assert.equal(result.value.conclusion, 'failure');
    assert.equal(result.value.jobs[0]?.conclusion, 'failure');
    assert.deepEqual(
      result.value.jobs[0]?.steps.map((step) => step.conclusion),
      ['success', 'success', 'failure'],
    );
    // The run was already complete when it was found, so it is not read again.
    assert.deepEqual(calls(), { lists: 1, gets: 0 });
  });

  it('times out naming the correlation id when the run never appears', async () => {
    const { clock, runner, calls } = fakeGitHub({ list: [none] });
    const result = await runner.run({ timeoutMs: 2_500 });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'TIMEOUT');
    assert.match(result.error.message, /corr-0001/);
    assert.match(result.error.message, /sandbox corr-0001/);
    assert.deepEqual(result.error.details, { correlationId: ID, stage: 'find', timeoutMs: 2_500 });
    // The last wait is cut to the time left, and the listing is checked once more at the deadline.
    assert.deepEqual(clock.sleeps, [1_000, 1_000, 500]);
    assert.deepEqual(calls(), { lists: 4, gets: 0 });
    assert.equal(clock.now(), START + 2_500);
  });

  it('ignores runs of another correlation id', async () => {
    const other = runJson(70, 'sandbox corr-9999', 'completed', 'success');
    const prefixed = runJson(71, `sandbox ${ID}-extra`, 'completed', 'success');
    const { http, runner } = fakeGitHub({
      list: [() => runs(other, prefixed), (id) => runs(runJson(77, `sandbox ${id}`, 'completed', 'success'), other, prefixed)],
    });
    const result = await runner.run();
    assert.ok(result.ok);
    assert.equal(result.value.runId, 77);
    assert.ok(http.requests.every((request) => !/\/runs\/7[01]/.test(request.url)));
  });

  it('ignores a run with the right title that was not started by workflow_dispatch', async () => {
    const pushed = { ...runJson(70, `sandbox ${ID}`, 'completed', 'success'), event: 'push' };
    const { runner } = fakeGitHub({
      list: [() => runs(pushed), (id) => runs(pushed, runJson(77, `sandbox ${id}`, 'completed', 'success'))],
    });
    const result = await runner.run();
    assert.ok(result.ok);
    assert.equal(result.value.runId, 77);
  });

  it('backs off while polls are rate limited and goes back to pollMs after a good poll', async () => {
    const { clock, runner } = fakeGitHub({
      list: [() => rateLimited(1), () => rateLimited(1), () => rateLimited(1), () => rateLimited(1), none, mine('in_progress')],
      get: [rateLimited(30), jsonResponse(200, runJson(77, `sandbox ${ID}`, 'completed', 'success'))],
    });
    const result = await runner.run();
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    // Doubling from 1 s, capped at maxPollMs (8 s); a good poll resets the wait; a
    // retry-after longer than maxPollMs is still honoured.
    assert.deepEqual(clock.sleeps, [2_000, 4_000, 8_000, 8_000, 1_000, 30_000]);
  });

  it('times out with the run id and URL when the run does not complete', async () => {
    const { runner } = fakeGitHub({
      list: [mine('queued')],
      get: [jsonResponse(200, runJson(77, `sandbox ${ID}`, 'in_progress'))],
    });
    const result = await runner.run({ timeoutMs: 5_000 });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'TIMEOUT');
    assert.match(result.error.message, /run 77 .*corr-0001/);
    assert.deepEqual(result.error.details, {
      correlationId: ID,
      runId: 77,
      url: 'https://github.com/octo/hello-world/actions/runs/77',
      stage: 'wait',
      status: 'in_progress',
      timeoutMs: 5_000,
    });
  });

  it('says so when a find timeout followed rate-limited polls', async () => {
    const { runner } = fakeGitHub({ list: [() => rateLimited(1)] });
    const result = await runner.run({ timeoutMs: 10_000 });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'TIMEOUT');
    assert.match(result.error.message, /appeared within 10000 ms .*; the last poll was RATE_LIMITED$/);
    assert.deepEqual(result.error.details, { correlationId: ID, stage: 'find', timeoutMs: 10_000, lastError: 'RATE_LIMITED' });
  });

  it('says so when a wait timeout followed a rate-limited poll, but not after a good one', async () => {
    const limited = fakeGitHub({ list: [mine('queued')], get: [rateLimited(1)] });
    const result = await limited.runner.run({ timeoutMs: 5_000 });
    assert.equal(result.ok, false);
    assert.equal(result.error.details['stage'], 'wait');
    assert.equal(result.error.details['lastError'], 'RATE_LIMITED');
    const recovered = fakeGitHub({ list: [() => rateLimited(1), none] });
    const after = await recovered.runner.run({ timeoutMs: 5_000 });
    assert.equal(after.ok, false);
    assert.equal(after.error.details['lastError'], undefined);
    assert.doesNotMatch(after.error.message, /last poll/);
  });

  it('retries a rate-limited jobs read of a completed run instead of losing its outcome', async () => {
    const { clock, runner, jobReads } = fakeGitHub({
      list: [mine('completed', 'failure')],
      jobs: [rateLimited(3), jsonResponse(200, jobsJson('failure', 3))],
    });
    // The run was found at the deadline: the jobs read still gets a backed-off retry.
    const result = await runner.run({ timeoutMs: 1 });
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    assert.equal(result.value.conclusion, 'failure');
    assert.equal(result.value.jobs[0]?.steps[2]?.conclusion, 'failure');
    assert.equal(jobReads(), 2);
    assert.deepEqual(clock.sleeps, [3_000]);
  });

  it('returns RATE_LIMITED with the conclusion when the jobs read stays rate limited', async () => {
    const { clock, runner, jobReads } = fakeGitHub({ list: [mine('completed', 'success')], jobs: rateLimited(1) });
    const result = await runner.run({ timeoutMs: 1 });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'RATE_LIMITED');
    assert.match(result.error.message, /^actions run jobs failed: /);
    assert.equal(result.error.details['stage'], 'jobs');
    assert.equal(result.error.details['runId'], 77);
    assert.equal(result.error.details['conclusion'], 'success');
    // At most maxPollMs (8 s) past the deadline: waits of 2, 4 and then the 2 s left.
    assert.deepEqual(clock.sleeps, [2_000, 4_000, 2_000]);
    assert.equal(jobReads(), 4);
  });

  it('refuses a correlation_id input before sending anything', async () => {
    const { http, runner } = fakeGitHub({ list: [none] });
    const result = await runner.run({ inputs: { correlation_id: 'mine' } });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'INVALID_INPUT');
    assert.equal(result.error.details['field'], 'inputs.correlation_id');
    assert.equal(http.requests.length, 0);
  });

  it('passes the REST client input checks through without sending', async () => {
    const { http, runner } = fakeGitHub({ list: [none] });
    const inputs = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`in_${i}`, 'x']));
    const result = await runner.run({ inputs });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'INVALID_INPUT');
    assert.equal(result.error.details['correlationId'], ID);
    assert.equal(http.requests.length, 0);
  });

  it('returns a failed dispatch once, with the correlation id to look for a run that may have started', async () => {
    const { http, runner } = fakeGitHub({ dispatch: jsonResponse(502, { message: 'Bad gateway' }), list: [none] });
    const result = await runner.run();
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.match(result.error.message, /^actions run dispatch failed: /);
    assert.equal(result.error.details['correlationId'], ID);
    assert.equal(result.error.details['stage'], 'dispatch');
    assert.equal(http.requests.length, 1);
  });

  it('ends on an error other than RATE_LIMITED while waiting, keeping the run id', async () => {
    const { runner } = fakeGitHub({
      list: [mine('queued')],
      get: [jsonResponse(404, { message: 'Not Found' })],
    });
    const result = await runner.run();
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'NOT_FOUND');
    assert.equal(result.error.details['stage'], 'wait');
    assert.equal(result.error.details['runId'], 77);
  });

  it('reports a failure to read the jobs with the run id', async () => {
    const { runner } = fakeGitHub({ list: [mine('completed', 'success')], jobs: jsonResponse(500, { message: 'oops' }) });
    const result = await runner.run();
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(result.error.details['stage'], 'jobs');
    assert.equal(result.error.details['runId'], 77);
    assert.equal(result.error.details['conclusion'], 'success');
  });

  it('makes a fresh UUID correlation id for every run by default', async () => {
    const seen: string[] = [];
    const { runner } = fakeGitHub(
      {
        list: [
          (id) => {
            seen.push(id);
            return runs(runJson(77, `sandbox ${id}`, 'completed', 'success'));
          },
        ],
      },
      { correlationId: undefined as unknown as () => string },
    );
    const first = await runner.run();
    const second = await runner.run();
    assert.ok(first.ok && second.ok);
    assert.match(first.value.correlationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.notEqual(first.value.correlationId, second.value.correlationId);
    assert.deepEqual(seen, [first.value.correlationId, second.value.correlationId]);
  });

  it('defaults to a 30 minute timeout', async () => {
    const { clock, runner } = fakeGitHub({ list: [none] }, { pollMs: 60_000, maxPollMs: 60_000 });
    const result = await runner.run();
    assert.equal(result.ok, false);
    assert.equal(result.error.details['timeoutMs'], DEFAULT_ACTIONS_TIMEOUT_MS);
    assert.equal(clock.now(), START + DEFAULT_ACTIONS_TIMEOUT_MS);
  });

  it('throws for invalid options', async () => {
    const { runner } = fakeGitHub({ list: [none] });
    const base = { github: createGitHubRest({ http: new FakeHttpClient([]), token: 't' }), repo: REPO, workflowFile: 'x.yml', ref: 'main' };
    assert.throws(() => createActionsDispatchRunner({ ...base, pollMs: 0 }), /pollMs must be a positive/);
    assert.throws(() => createActionsDispatchRunner({ ...base, pollMs: 5_000, maxPollMs: 1_000 }), /maxPollMs \(1000\) must be at least pollMs/);
    assert.throws(() => createActionsDispatchRunner({ ...base, ref: '' }), TypeError);
    assert.throws(
      () => createActionsDispatchRunner({ ...base, github: { ...base.github, listRunJobs: undefined } as never }),
      /github must have listRunJobs/,
    );
    await assert.rejects(runner.run({ timeoutMs: -1 }), /timeoutMs must be a positive/);
    await assert.rejects(runner.run({ timeoutMs: Number.NaN }), RangeError);
    const bad = createActionsDispatchRunner({ ...base, correlationId: () => 'has space' });
    await assert.rejects(bad.run(), /correlationId\(\) must return/);
  });
});

describe('createActionsDispatchRunner artifacts', () => {
  interface FakeArtifact {
    readonly id: number;
    readonly name: string;
    readonly expired?: boolean;
    readonly size?: number;
    /** The zip, or a reply for the signed URL. */
    readonly zip?: Uint8Array | FakeReply;
    /** Where the API redirects; defaults to a signed https URL. */
    readonly location?: string;
  }
  const zipOf = (...entries: TestZipEntry[]) => buildZip(entries);
  const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8');

  function withArtifacts(artifacts: readonly FakeArtifact[], listReply?: FakeReply) {
    return fakeGitHub({
      list: [mine('completed', 'success')],
      other: (request) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith('/actions/runs/77/artifacts')) {
          return (
            listReply ??
            jsonResponse(200, {
              total_count: artifacts.length,
              artifacts: artifacts.map((a) => ({ id: a.id, name: a.name, expired: a.expired ?? false, size_in_bytes: a.size ?? 100 })),
            })
          );
        }
        const api = /\/actions\/artifacts\/(\d+)\/zip$/.exec(url.pathname);
        if (api !== null) {
          const a = artifacts.find((x) => x.id === Number(api[1]));
          return { status: 302, headers: { location: a?.location ?? `https://blob.example/${a?.id}.zip?sig=SECRET` }, body: '' };
        }
        if (url.host === 'blob.example') {
          const a = artifacts.find((x) => url.pathname === `/${x.id}.zip`);
          const zip = a?.zip ?? zipOf();
          return zip instanceof Uint8Array ? bytesResponse(200, zip) : zip;
        }
        return undefined;
      },
    });
  }

  it('returns the files of each artifact, downloaded without the token', async () => {
    const { http, runner } = withArtifacts([
      { id: 1, name: 'junit', zip: zipOf({ name: 'reports/' }, { name: 'reports/a.xml', data: '<a/>' }) },
      { id: 2, name: 'logs', zip: zipOf({ name: 'run.log', data: 'ok', method: 8 }) },
    ]);
    const result = await runner.run({ collect: { maxFiles: 10, maxBytes: 1_000 } });
    assert.ok(result.ok, result.ok ? '' : result.error.message);
    assert.equal(result.value.conclusion, 'success');
    assert.deepEqual(
      result.value.artifacts?.map((f) => [f.artifact, f.path, text(f.bytes)]),
      [['junit', 'reports/a.xml', '<a/>'], ['logs', 'run.log', 'ok']],
    );
    assert.deepEqual(result.value.artifactReport, { listed: true, artifactsFound: 2, totalBytes: 6, skipped: [], limit: null });
    const blobs = http.requests.filter((r) => r.url.startsWith('https://blob.example/'));
    assert.equal(blobs.length, 2);
    for (const blob of blobs) assert.ok(!Object.keys(blob.headers ?? {}).some((h) => h.toLowerCase() === 'authorization'));
  });

  it('skips expired artifacts, refused zips, failed downloads and non-https redirects', async () => {
    const { http, runner } = withArtifacts([
      { id: 1, name: 'old', expired: true },
      { id: 2, name: 'evil', zip: zipOf({ name: '../escape', data: 'x' }) },
      { id: 3, name: 'plain', location: 'http://blob.example/3.zip' },
      { id: 4, name: 'gone', zip: jsonResponse(404, { message: 'nope' }) },
      { id: 5, name: 'good', zip: zipOf({ name: 'a.txt', data: 'a' }) },
    ]);
    const result = await runner.run({ collect: { maxFiles: 10, maxBytes: 100 } });
    assert.ok(result.ok);
    assert.deepEqual(result.value.artifacts?.map((f) => f.path), ['a.txt']);
    assert.deepEqual(result.value.artifactReport?.skipped, [
      { artifact: 'old', reason: 'expired' },
      { artifact: 'evil', reason: 'bad-zip', code: 'INVALID_INPUT' },
      { artifact: 'plain', reason: 'download-failed', code: 'UPSTREAM' },
      { artifact: 'gone', reason: 'download-failed', code: 'NOT_FOUND' },
    ]);
    assert.ok(!http.requests.some((r) => r.url.startsWith('http://')));
    assert.ok(!http.requests.some((r) => r.url.includes('/artifacts/1/zip')), 'an expired artifact is not downloaded');
  });

  it('stops at maxFiles mid-artifact and at maxBytes before an artifact that would pass it', async () => {
    const two = zipOf({ name: 'a', data: '12345' }, { name: 'b', data: '67890' });
    const files = withArtifacts([{ id: 1, name: 'x', zip: two }, { id: 2, name: 'y', zip: two }]);
    const byFiles = await files.runner.run({ collect: { maxFiles: 1, maxBytes: 1_000 } });
    assert.ok(byFiles.ok);
    assert.deepEqual(byFiles.value.artifacts?.map((f) => f.path), ['a']);
    assert.equal(byFiles.value.artifactReport?.limit, 'maxFiles');

    const bytes = withArtifacts([{ id: 1, name: 'x', zip: two }, { id: 2, name: 'y', zip: two }]);
    const byBytes = await bytes.runner.run({ collect: { maxFiles: 10, maxBytes: 15 } });
    assert.ok(byBytes.ok);
    assert.deepEqual(byBytes.value.artifacts?.map((f) => `${f.artifact}/${f.path}`), ['x/a', 'x/b']);
    assert.equal(byBytes.value.artifactReport?.totalBytes, 10);
    assert.equal(byBytes.value.artifactReport?.limit, 'maxBytes');
  });

  it('skips an artifact larger than maxArchiveBytes without downloading it, and caps the download', async () => {
    const { http, runner } = withArtifacts([
      { id: 1, name: 'huge', size: 5_000 },
      { id: 2, name: 'lying', size: 10, zip: zipOf({ name: 'a', data: 'x'.repeat(4_000) }) },
    ]);
    const result = await runner.run({ collect: { maxFiles: 10, maxBytes: 100_000, maxArchiveBytes: 1_000 } });
    assert.ok(result.ok);
    assert.deepEqual(result.value.artifactReport?.skipped.map((s) => [s.artifact, s.reason]), [['huge', 'too-large'], ['lying', 'too-large']]);
    assert.ok(!http.requests.some((r) => r.url.includes('/artifacts/1/zip')));
    assert.equal(http.requests.find((r) => r.url.startsWith('https://blob.example/2'))?.maxResponseBytes, 1_000);
  });

  it('keeps the run outcome when the artifacts cannot be listed', async () => {
    const { runner } = withArtifacts([], jsonResponse(403, { message: 'Resource not accessible by integration' }));
    const result = await runner.run({ collect: { maxFiles: 10, maxBytes: 100 } });
    assert.ok(result.ok);
    assert.equal(result.value.conclusion, 'success');
    assert.deepEqual(result.value.artifacts, []);
    assert.equal(result.value.artifactReport?.listed, false);
    assert.equal(result.value.artifactReport?.listError, 'UNAUTHORIZED');
  });

  it('leaves artifacts out unless collect is set, and throws for bad collect options', async () => {
    const plain = await withArtifacts([{ id: 1, name: 'x' }]).runner.run();
    assert.ok(plain.ok);
    assert.equal('artifacts' in plain.value, false);
    const { runner } = withArtifacts([]);
    await assert.rejects(runner.run({ collect: { maxFiles: -1, maxBytes: 1 } }), /collect.maxFiles must be a non-negative integer/);
    await assert.rejects(runner.run({ collect: { maxFiles: 1, maxBytes: 1, maxArchiveBytes: 0 } }), /collect.maxArchiveBytes must be a positive/);
    const base = { github: createGitHubRest({ http: new FakeHttpClient([]), token: 't' }), repo: REPO, workflowFile: 'x.yml', ref: 'main' };
    const noDownload = createActionsDispatchRunner({ ...base, github: { ...base.github, downloadArtifact: undefined } as never });
    await assert.rejects(noDownload.run({ collect: { maxFiles: 1, maxBytes: 1 } }), /listRunArtifacts and downloadArtifact/);
  });
});

describe('docs/actions-runner.md workflow', () => {
  const markdown = readFileSync(new URL('../../docs/actions-runner.md', import.meta.url), 'utf8');
  const fence = /```yaml\n([\s\S]*?)```/.exec(markdown)?.[1] ?? '';
  const parsed = parseYaml(fence);
  const workflow = (parsed.ok ? parsed.value : {}) as Record<string, YamlValue>;

  /** Every string in the workflow with its path, such as `jobs.run.steps.1.run`. */
  function strings(value: YamlValue, path: string[] = []): { path: string[]; text: string }[] {
    if (typeof value === 'string') return [{ path, text: value }];
    if (Array.isArray(value)) return value.flatMap((item, i) => strings(item, [...path, String(i)]));
    if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => strings(item, [...path, key]));
    return [];
  }

  it('parses and sets the run title from the correlation id', () => {
    assert.ok(parsed.ok, parsed.ok ? '' : parsed.error.message);
    assert.equal(workflow['run-name'], `${ACTIONS_RUN_NAME_PREFIX}\${{ inputs.correlation_id }}`);
    const on = workflow['on'] as { workflow_dispatch: { inputs: Record<string, { required: boolean; type: string }> } };
    assert.deepEqual(on.workflow_dispatch.inputs[CORRELATION_INPUT]?.required, true);
    assert.deepEqual(Object.keys(on), ['workflow_dispatch']);
  });

  it('passes inputs to the shell through env: only, never in a run: script', () => {
    const expressions = strings(workflow).filter(({ text }) => text.includes('${{'));
    assert.ok(expressions.length > 0);
    for (const { path, text } of expressions) {
      const where = path.join('.');
      assert.ok(path.at(-1) !== 'run', `${where} must not contain an expression`);
      if (/\binputs\b/.test(text)) {
        assert.ok(where === 'run-name' || path.at(-2) === 'env', `${where} uses inputs outside run-name and env:`);
      }
    }
    const steps = (workflow['jobs'] as Record<string, { steps: Record<string, YamlValue>[] }>)['run']?.steps ?? [];
    assert.ok(steps.some((step) => typeof step['run'] === 'string' && String(step['run']).includes('"$SANDBOX_COMMAND"')));
  });

  it('grants contents: read only, uses no secrets and does not persist credentials', () => {
    assert.deepEqual(workflow['permissions'], { contents: 'read' });
    assert.doesNotMatch(fence, /secrets\./);
    const jobs = workflow['jobs'] as Record<string, Record<string, YamlValue>>;
    for (const [name, job] of Object.entries(jobs)) {
      assert.equal(job['permissions'], undefined, `job ${name} must not widen permissions`);
      assert.equal(typeof job['timeout-minutes'], 'number', `job ${name} needs timeout-minutes`);
      for (const step of job['steps'] as Record<string, YamlValue>[]) {
        const uses = step['uses'];
        if (typeof uses !== 'string') continue;
        assert.match(uses, /@[0-9a-f]{40}$/, `${uses} must be pinned by commit`);
        if (uses.startsWith('actions/checkout@')) {
          assert.equal((step['with'] as Record<string, YamlValue>)['persist-credentials'], false);
        }
      }
    }
  });
});
