import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_COMMIT_FILES, checkCommitFiles, isBranchName, isPullHead, refName } from './git-data.ts';
import { createGitHubRest, type GitHubRestOptions } from './rest.ts';
import { FakeHttpClient, jsonResponse, type FakeReply } from '../http/fake.ts';
import type { HttpRequest } from '../http/client.ts';
import { FakeClock } from '../util/clock.ts';
import { ForgeError } from '../util/errors.ts';

const REF = { owner: 'octo', repo: 'hello-world' };
const REPO = 'https://api.github.com/repos/octo/hello-world';
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const BASE_TREE = 'c'.repeat(40);
const NEW_TREE = 'd'.repeat(40);
const NEW_COMMIT = 'e'.repeat(40);

function setup(replies: FakeReply[], options: Partial<GitHubRestOptions> = {}) {
  const http = new FakeHttpClient(replies);
  const clock = new FakeClock({ start: 1_700_000_000_000, autoAdvance: true });
  const gh = createGitHubRest({ http, token: 'ghs_test', clock, random: () => 0, ...options });
  return { http, gh };
}

const refBody = (name: string, sha: string) => ({ ref: `refs/${name}`, node_id: 'x', object: { sha, type: 'commit', url: 'u' } });
const repoReply = (defaultBranch = 'main') => jsonResponse(200, { id: 1, default_branch: defaultBranch });
const headReply = (sha = HEAD) => jsonResponse(200, refBody('heads/fix', sha));
const parentReply = () => jsonResponse(200, { sha: HEAD, tree: { sha: BASE_TREE }, html_url: `https://github.com/octo/hello-world/commit/${HEAD}` });
const blobReply = (n: number) => jsonResponse(201, { sha: String(n).repeat(40), url: 'u' });
const treeReply = (sha = NEW_TREE) => jsonResponse(201, { sha, tree: [] });
const commitReply = () => jsonResponse(201, { sha: NEW_COMMIT, tree: { sha: NEW_TREE }, html_url: `https://github.com/octo/hello-world/commit/${NEW_COMMIT}` });
const SRC_TREE = '1a'.repeat(20);
const BIN_TREE = '2b'.repeat(20);
const OLD_TREE = '3c'.repeat(20);
type Item = [name: string, mode: string, type: string, sha?: string];
const listing = (items: Item[], truncated = false) =>
  jsonResponse(200, { sha: 'f'.repeat(40), truncated, tree: items.map(([path, mode, type, sha = '9'.repeat(40)]) => ({ path, mode, type, sha, url: 'u' })) });
const rootListing = () => listing([['src', '040000', 'tree', SRC_TREE], ['bin', '040000', 'tree', BIN_TREE], ['old', '040000', 'tree', OLD_TREE], ['README.md', '100644', 'blob']]);
/** The base-tree listings `input`'s three paths read: the root, then src, bin and old. */
const lookups = () => [rootListing(), listing([['a.ts', '100644', 'blob']]), listing([['run', '100755', 'blob']]), listing([['gone.ts', '100644', 'blob']])];
type CommitFileList = { path: string; content: string | null; mode?: '100644' | '100755' }[];
const bodyOf = (request: HttpRequest | undefined): unknown => JSON.parse(request?.body ?? 'null');
const route = (request: HttpRequest | undefined) => `${request?.method} ${request?.url.replace(REPO, '')}`;

const input = {
  branch: 'fix',
  message: 'fix: adapt to the new API',
  expectedHeadSha: HEAD,
  files: [
    { path: 'src/a.ts', content: 'export const a = 1;\n' },
    { path: 'bin/run', content: new Uint8Array([0, 1, 2]), mode: '100755' as const },
    { path: 'old/gone.ts', content: null },
  ],
};

describe('git ref and path checks', () => {
  it('accepts branch names git accepts and refuses the rest', () => {
    for (const name of ['main', 'claude/fc-037-x', 'release-1.2', 'a.b/c_d', 'renovate/@types-node-22.x']) assert.equal(isBranchName(name), true, name);
    for (const name of ['', '@', '-x', 'refs/heads/x', 'a..b', 'a/.b', 'a.lock', 'a/b.lock/c', 'a//b', 'a/', 'a.', 'a b', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[', 'a\\b', 'a@{1}', 'x\u0000', '\ud800', 'x'.repeat(256), 7]) {
      assert.equal(isBranchName(name), false, String(name));
    }
  });

  it('reads heads/ and tags/ names and drops a leading refs/', () => {
    assert.deepEqual(refName('heads/main'), { ok: true, value: 'heads/main' });
    assert.deepEqual(refName('refs/tags/v1.0.0'), { ok: true, value: 'tags/v1.0.0' });
    for (const name of ['main', 'remotes/origin/main', 'heads/', 'heads/a..b', 'refs/refs/heads/x', 'tags/-x']) assert.equal(refName(name).ok, false, name);
  });

  it('checks a pull request head', () => {
    assert.equal(isPullHead('fix'), true);
    assert.equal(isPullHead('some-user:fix/thing'), true);
    for (const head of ['', 'a:b:c', ':fix', 'bad_owner!:fix', 'user:', 'user:a..b']) assert.equal(isPullHead(head), false, head);
  });

  it('refuses untrusted commit paths', () => {
    const paths = ['', '/etc/passwd', '../x', 'a/../b', 'a/./b', 'a//b', 'a/', '.git/config', 'sub/.GIT/hooks/pre-commit', 'a\\b', 'a\u0007b', 'a\u0085b', 'x\udc00', 'x'.repeat(4097)];
    for (const path of paths) {
      const result = checkCommitFiles([{ path, content: 'x' }]);
      assert.ok(!result.ok, JSON.stringify(path));
      assert.equal(result.error.code, 'INVALID_INPUT');
      assert.equal(result.error.details['field'], 'files');
      assert.ok(!result.error.message.includes('passwd'), 'the path is not quoted');
    }
    assert.equal(checkCommitFiles([{ path: '.github/workflows/ci.yml', content: 'x' }]).ok, true, '.github is not .git');
  });

  it('refuses the NTFS and HFS+ spellings of .git that git refuses', () => {
    // git update-index refuses each of these as "Invalid path" (is_ntfs_dotgit / is_hfs_dotgit).
    const aliases = ['.git.', '.git ', '.git. .', 'GIT~1/config', 'a/.git./x', '.git::$INDEX_ALLOCATION/x', '.g\u200cit/config', '\ufeff.GIT/hooks/x', '.gi\u206at'];
    for (const path of aliases) {
      const result = checkCommitFiles([{ path, content: 'x' }]);
      assert.ok(!result.ok, JSON.stringify(path));
      assert.equal(result.error.details['field'], 'files');
    }
    for (const path of ['.gitx', 'git~2', '.git-blame-ignore-revs', 'x.git', 'git']) assert.equal(checkCommitFiles([{ path, content: 'x' }]).ok, true, path);
    assert.equal(checkCommitFiles([{ path: 'a.gitignore', content: 'x' }, { path: '.gitignore', content: 'x' }]).ok, true);
  });

  it('refuses repeated paths, a file inside another, bad modes, bad content and too many files', () => {
    const cases: unknown[] = [
      [],
      'a',
      [{ path: 'a', content: 'x' }, { path: 'A', content: null }],
      [{ path: 'a/b', content: 'x' }, { path: 'a/b/c', content: 'y' }],
      [{ path: 'a/b/c', content: 'y' }, { path: 'a', content: null }],
      [{ path: 'a', content: 'x', mode: '120000' }],
      [{ path: 'a', content: 5 }],
      [{ path: 'a' }],
      [{ path: 'a', content: 'x\ud800' }],
      [null],
      Array.from({ length: MAX_COMMIT_FILES + 1 }, (_, i) => ({ path: `f${i}`, content: 'x' })),
    ];
    for (const files of cases) assert.equal(checkCommitFiles(files).ok, false, JSON.stringify(files).slice(0, 80));
    const many = checkCommitFiles(Array.from({ length: MAX_COMMIT_FILES }, (_, i) => ({ path: `f${i}`, content: 'x' })));
    assert.ok(many.ok);
  });

  it('encodes content as base64 and keeps a Uint8Array view to its own bytes', () => {
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9]);
    const result = checkCommitFiles([{ path: 'a', content: 'héllo' }, { path: 'b', content: backing.subarray(2, 5) }, { path: 'c', content: null }]);
    assert.ok(result.ok);
    assert.equal(Buffer.from(result.value[0]?.base64 ?? '', 'base64').toString('utf8'), 'héllo');
    assert.deepEqual([...Buffer.from(result.value[1]?.base64 ?? '', 'base64')], [1, 2, 3]);
    assert.equal(result.value[2]?.base64, null);
    assert.equal(result.value[0]?.mode, undefined, 'no mode given: the base tree decides');
  });
});

describe('createGitHubRest getRef and createRef', () => {
  it('reads a branch ref by its exact name, encoding each segment', async () => {
    const { http, gh } = setup([jsonResponse(200, refBody('heads/claude/fix', HEAD))]);
    const result = await gh.getRef(REF, 'heads/claude/fix');
    assert.deepEqual(result, { ok: true, value: { name: 'heads/claude/fix', sha: HEAD, type: 'commit' } });
    assert.equal(http.requests[0]?.url, `${REPO}/git/ref/heads/claude/fix`);
    assert.equal(http.requests[0]?.method, 'GET');
  });

  it('treats a missing ref, or an answer for another ref, as NOT_FOUND', async () => {
    const missing = setup([jsonResponse(404, { message: 'Not Found' })]);
    const r1 = await missing.gh.getRef(REF, 'heads/nope');
    assert.ok(!r1.ok);
    assert.equal(r1.error.code, 'NOT_FOUND');
    const other = setup([jsonResponse(200, refBody('heads/fix-2', HEAD))]);
    const r2 = await other.gh.getRef(REF, 'heads/fix');
    assert.ok(!r2.ok);
    assert.equal(r2.error.code, 'NOT_FOUND');
  });

  it('refuses a bad ref name before sending', async () => {
    const { http, gh } = setup([]);
    for (const name of ['main', 'heads/../x', 'heads/a b', '']) {
      const result = await gh.getRef(REF, name);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_INPUT');
    }
    const bad = await gh.createRef(REF, { name: 'heads/x', sha: 'abc' });
    assert.ok(!bad.ok);
    assert.equal(bad.error.details['field'], 'sha');
    assert.equal(http.requests.length, 0);
  });

  it('creates a branch and reports one that already exists as CONFLICT', async () => {
    const { http, gh } = setup([
      jsonResponse(201, refBody('heads/new', HEAD)),
      jsonResponse(422, { message: 'Reference already exists' }),
    ]);
    const created = await gh.createRef(REF, { name: 'heads/new', sha: HEAD });
    assert.deepEqual(created, { ok: true, value: { name: 'heads/new', sha: HEAD, type: 'commit' } });
    assert.equal(route(http.requests[0]), 'POST /git/refs');
    assert.deepEqual(bodyOf(http.requests[0]), { ref: 'refs/heads/new', sha: HEAD });
    const again = await gh.createRef(REF, { name: 'refs/heads/new', sha: HEAD });
    assert.ok(!again.ok);
    assert.equal(again.error.code, 'CONFLICT');
    assert.equal(again.error.details['reason'], 'exists');
    assert.equal(again.error.retryable, false);
  });

  it('does not retry createRef after a 5xx', async () => {
    const { http, gh } = setup([jsonResponse(502, {})]);
    const result = await gh.createRef(REF, { name: 'tags/v1.0.0', sha: HEAD });
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'UPSTREAM');
    assert.equal(http.requests.length, 1);
  });
});

describe('createGitHubRest createCommit', () => {
  it('commits changed and deleted files and moves the branch without force', async () => {
    const { http, gh } = setup([repoReply(), headReply(), parentReply(), ...lookups(), blobReply(1), blobReply(2), treeReply(), commitReply(), jsonResponse(200, refBody('heads/fix', NEW_COMMIT))]);
    const result = await gh.createCommit(REF, input);
    assert.deepEqual(result, {
      ok: true,
      value: { sha: NEW_COMMIT, treeSha: NEW_TREE, changed: true, url: `https://github.com/octo/hello-world/commit/${NEW_COMMIT}` },
    });
    assert.deepEqual(http.requests.map(route), [
      'GET ',
      'GET /git/ref/heads/fix',
      `GET /git/commits/${HEAD}`,
      `GET /git/trees/${BASE_TREE}`,
      `GET /git/trees/${SRC_TREE}`,
      `GET /git/trees/${BIN_TREE}`,
      `GET /git/trees/${OLD_TREE}`,
      'POST /git/blobs',
      'POST /git/blobs',
      'POST /git/trees',
      'POST /git/commits',
      'PATCH /git/refs/heads/fix',
    ]);
    assert.deepEqual(bodyOf(http.requests[7]), { content: Buffer.from('export const a = 1;\n').toString('base64'), encoding: 'base64' });
    assert.deepEqual(bodyOf(http.requests[8]), { content: 'AAEC', encoding: 'base64' });
    assert.deepEqual(bodyOf(http.requests[9]), {
      base_tree: BASE_TREE,
      tree: [
        { path: 'src/a.ts', mode: '100644', type: 'blob', sha: '1'.repeat(40) },
        { path: 'bin/run', mode: '100755', type: 'blob', sha: '2'.repeat(40) },
        { path: 'old/gone.ts', mode: '100644', type: 'blob', sha: null },
      ],
    });
    assert.deepEqual(bodyOf(http.requests[10]), { message: input.message, tree: NEW_TREE, parents: [HEAD] });
    assert.deepEqual(bodyOf(http.requests[11]), { sha: NEW_COMMIT, force: false });
  });

  it('writes nothing when the files already match the head', async () => {
    const { http, gh } = setup([repoReply(), headReply(), parentReply(), rootListing(), listing([['a.ts', '100644', 'blob']]), blobReply(1), treeReply(BASE_TREE)]);
    const result = await gh.createCommit(REF, { ...input, files: [{ path: 'src/a.ts', content: 'same' }] });
    assert.ok(result.ok);
    assert.deepEqual(result.value, { sha: HEAD, treeSha: BASE_TREE, changed: false, url: `https://github.com/octo/hello-world/commit/${HEAD}` });
    assert.equal(http.requests.length, 7, 'no commit and no ref update');
  });

  it('keeps the mode of a file that exists and makes a new file 100644', async () => {
    const { http, gh } = setup([
      repoReply(), headReply(), parentReply(), rootListing(), listing([['run', '100755', 'blob']]), blobReply(1), blobReply(2),
      treeReply(), commitReply(), jsonResponse(200, refBody('heads/fix', NEW_COMMIT)),
    ]);
    const files = [{ path: 'bin/run', content: '#!/bin/sh\n' }, { path: 'docs/new.md', content: 'x' }];
    const result = await gh.createCommit(REF, { ...input, files });
    assert.ok(result.ok);
    const tree = bodyOf(http.requests.find((request) => request.url.endsWith('/git/trees'))) as { tree: { path: string; mode: string }[] };
    assert.deepEqual(tree.tree.map(({ path, mode }) => [path, mode]), [['bin/run', '100755'], ['docs/new.md', '100644']]);
    assert.equal(http.requests.filter((request) => request.url.includes('/git/trees/')).length, 2, 'docs is not in the root, so it is not listed');
  });

  it('refuses to write over a directory, submodule, path under a file or symbolic link, before writing anything', async () => {
    const root = () => listing([['src', '040000', 'tree', SRC_TREE], ['vendor', '160000', 'commit'], ['README.md', '100644', 'blob'], ['link', '120000', 'blob']]);
    const cases: CommitFileList[] = [
      [{ path: 'src', content: 'x' }],
      [{ path: 'vendor', content: null }],
      [{ path: 'vendor/lib.ts', content: 'x' }],
      [{ path: 'README.md/x', content: 'x' }],
      [{ path: 'link', content: 'x' }],
    ];
    for (const files of cases) {
      const { http, gh } = setup([repoReply(), headReply(), parentReply(), root()]);
      const result = await gh.createCommit(REF, { ...input, files });
      assert.ok(!result.ok, String(files[0]?.path));
      assert.equal(result.error.code, 'INVALID_INPUT');
      assert.deepEqual(result.error.details, { field: 'files', index: 0, reason: 'not-a-file' });
      assert.ok(http.requests.every((request) => request.method === 'GET'), 'nothing written');
    }
    const replaced = setup([repoReply(), headReply(), parentReply(), root(), blobReply(1), treeReply(), commitReply(), jsonResponse(200, refBody('heads/fix', NEW_COMMIT))]);
    const result = await replaced.gh.createCommit(REF, { ...input, files: [{ path: 'link', content: 'x', mode: '100644' }] });
    assert.ok(result.ok, 'a mode replaces a symbolic link on purpose');
  });

  it('deletes an entry with its own mode and skips a file that is not there', async () => {
    const root = () => listing([['link', '120000', 'blob'], ['run', '100755', 'blob']]);
    const { http, gh } = setup([repoReply(), headReply(), parentReply(), root(), treeReply(), commitReply(), jsonResponse(200, refBody('heads/fix', NEW_COMMIT))]);
    const files = [{ path: 'link', content: null }, { path: 'run', content: null }, { path: 'nope.ts', content: null }, { path: 'gone/x.ts', content: null }];
    const result = await gh.createCommit(REF, { ...input, files });
    assert.ok(result.ok);
    assert.deepEqual(bodyOf(http.requests[4]), {
      base_tree: BASE_TREE,
      tree: [{ path: 'link', mode: '120000', type: 'blob', sha: null }, { path: 'run', mode: '100755', type: 'blob', sha: null }],
    });

    const nothing = setup([repoReply(), headReply(), parentReply(), root()]);
    const none = await nothing.gh.createCommit(REF, { ...input, files: [{ path: 'nope.ts', content: null }] });
    assert.deepEqual(none, { ok: true, value: { sha: HEAD, treeSha: BASE_TREE, changed: false, url: `https://github.com/octo/hello-world/commit/${HEAD}` } });
    assert.equal(nothing.http.requests.length, 4, 'no tree, commit or ref update');
  });

  it('falls back to 100644 and a plain delete when a listing is truncated, and names a failed listing', async () => {
    const { http, gh } = setup([repoReply(), headReply(), parentReply(), listing([], true), blobReply(1), treeReply(), commitReply(), jsonResponse(200, refBody('heads/fix', NEW_COMMIT))]);
    const result = await gh.createCommit(REF, { ...input, files: [{ path: 'a', content: 'x' }, { path: 'b', content: null }] });
    assert.ok(result.ok);
    assert.deepEqual((bodyOf(http.requests[5]) as { tree: unknown }).tree, [
      { path: 'a', mode: '100644', type: 'blob', sha: '1'.repeat(40) },
      { path: 'b', mode: '100644', type: 'blob', sha: null },
    ]);
    const failing = setup([repoReply(), headReply(), parentReply(), jsonResponse(404, { message: 'Not Found' })]);
    const failed = await failing.gh.createCommit(REF, input);
    assert.ok(!failed.ok);
    assert.equal(failed.error.details['stage'], 'base-tree');
  });

  it('returns CONFLICT without writing when the head already moved', async () => {
    const { http, gh } = setup([repoReply(), headReply(OTHER)]);
    const result = await gh.createCommit(REF, input);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'CONFLICT');
    assert.deepEqual(result.error.details, { reason: 'head-moved', branch: 'fix', expectedHeadSha: HEAD, headSha: OTHER, stage: 'ref' });
    assert.ok(http.requests.every((request) => request.method === 'GET'));
  });

  it('returns CONFLICT when the branch moves during the call (not a fast-forward)', async () => {
    const { http, gh } = setup([
      repoReply(), headReply(), parentReply(), ...lookups(), blobReply(1), blobReply(2), treeReply(), commitReply(),
      jsonResponse(422, { message: 'Update is not a fast forward' }),
    ]);
    const result = await gh.createCommit(REF, input);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'CONFLICT');
    assert.equal(result.error.details['reason'], 'head-moved');
    assert.equal(result.error.details['stage'], 'update-ref');
    assert.equal(http.requests.length, 12, 'the ref update is not retried');
  });

  it('refuses the default branch unless allowed', async () => {
    const refused = setup([repoReply('fix')]);
    const result = await refused.gh.createCommit(REF, input);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_INPUT');
    assert.deepEqual(result.error.details, { field: 'branch', reason: 'default-branch' });
    assert.equal(refused.http.requests.length, 1, 'only the repository was read');

    const allowed = setup([repoReply('fix'), headReply(), parentReply(), ...lookups(), blobReply(1), blobReply(2), treeReply(), commitReply(), jsonResponse(200, refBody('heads/fix', NEW_COMMIT))]);
    const ok = await allowed.gh.createCommit(REF, { ...input, allowDefaultBranch: true });
    assert.ok(ok.ok);
  });

  it('refuses bad input before sending anything', async () => {
    const { http, gh } = setup([]);
    const cases: [Record<string, unknown>, string][] = [
      [{ branch: 'refs/heads/fix' }, 'branch'],
      [{ branch: 'a..b' }, 'branch'],
      [{ message: '  ' }, 'message'],
      [{ expectedHeadSha: 'abc123' }, 'expectedHeadSha'],
      [{ expectedHeadSha: HEAD.toUpperCase() }, 'expectedHeadSha'],
      [{ allowDefaultBranch: 'yes' }, 'allowDefaultBranch'],
      [{ files: [{ path: '../escape', content: 'x' }] }, 'files'],
      [{ files: [{ path: '.git/hooks/post-checkout', content: 'x' }] }, 'files'],
      [{ files: [] }, 'files'],
    ];
    for (const [change, field] of cases) {
      const result = await gh.createCommit(REF, { ...input, ...change } as never);
      assert.ok(!result.ok, JSON.stringify(change));
      assert.equal(result.error.code, 'INVALID_INPUT');
      assert.equal(result.error.details['field'], field);
    }
    const badRepo = await gh.createCommit({ owner: 'o', repo: '..' }, input);
    assert.ok(!badRepo.ok);
    assert.equal(http.requests.length, 0);
  });

  it('does not retry a write after a 5xx or a timeout, and names the step', async () => {
    const steps: [FakeReply[], string, number][] = [
      [[repoReply(), headReply(), parentReply(), ...lookups(), jsonResponse(500, {})], 'blob', 8],
      [[repoReply(), headReply(), parentReply(), ...lookups(), blobReply(1), blobReply(2), new ForgeError('TIMEOUT', 'timed out')], 'tree', 10],
      [[repoReply(), headReply(), parentReply(), ...lookups(), blobReply(1), blobReply(2), treeReply(), jsonResponse(503, {})], 'commit', 11],
      [[repoReply(), headReply(), parentReply(), ...lookups(), blobReply(1), blobReply(2), treeReply(), commitReply(), jsonResponse(502, {}), headReply()], 'update-ref', 13],
    ];
    for (const [replies, stage, count] of steps) {
      const { http, gh } = setup(replies);
      const result = await gh.createCommit(REF, input);
      assert.ok(!result.ok, stage);
      assert.equal(result.error.details['stage'], stage);
      assert.equal(http.requests.length, count, `${stage}: one attempt only`);
    }
    const lastStep = setup(steps[3]?.[0] ?? []);
    const failed = await lastStep.gh.createCommit(REF, input);
    assert.ok(!failed.ok);
    assert.equal(failed.error.details['commitSha'], NEW_COMMIT, 'the unreferenced commit is named');
    const blobStep = setup(steps[0]?.[0] ?? []);
    const blob = await blobStep.gh.createCommit(REF, input);
    assert.ok(!blob.ok);
    assert.equal(blob.error.details['path'], 'src/a.ts');
  });

  it('reads the branch back after a lost ref update and reports success when it moved to the new commit', async () => {
    const steps = () => [repoReply(), headReply(), parentReply(), ...lookups(), blobReply(1), blobReply(2), treeReply(), commitReply()];
    const applied = setup([...steps(), new ForgeError('TIMEOUT', 'timed out'), jsonResponse(200, refBody('heads/fix', NEW_COMMIT))]);
    const result = await applied.gh.createCommit(REF, input);
    assert.deepEqual(result, {
      ok: true,
      value: { sha: NEW_COMMIT, treeSha: NEW_TREE, changed: true, url: `https://github.com/octo/hello-world/commit/${NEW_COMMIT}` },
    });
    assert.deepEqual(applied.http.requests.slice(-2).map(route), ['PATCH /git/refs/heads/fix', 'GET /git/ref/heads/fix'], 'the PATCH is not sent again');

    const notApplied = setup([...steps(), jsonResponse(502, {}), headReply()]);
    const failed = await notApplied.gh.createCommit(REF, input);
    assert.ok(!failed.ok);
    assert.equal(failed.error.code, 'UPSTREAM');
    assert.equal(failed.error.details['stage'], 'update-ref');
    assert.equal(failed.error.details['commitSha'], NEW_COMMIT);

    const refusedNoRead = setup([...steps(), jsonResponse(422, { message: 'Protected branch update failed for refs/heads/fix.' })]);
    const refused = await refusedNoRead.gh.createCommit(REF, input);
    assert.ok(!refused.ok);
    assert.equal(refusedNoRead.http.requests.at(-1)?.method, 'PATCH', 'a refusal is final: no read-back');
  });

  it('retries a write only after a rate limit, and retries reads after a 5xx', async () => {
    const { http, gh } = setup([
      repoReply(), jsonResponse(502, {}), headReply(), parentReply(),
      ...lookups(), jsonResponse(429, { message: 'slow down' }, { 'retry-after': '1' }), blobReply(1), blobReply(2), treeReply(), commitReply(),
      jsonResponse(200, refBody('heads/fix', NEW_COMMIT)),
    ]);
    const result = await gh.createCommit(REF, input);
    assert.ok(result.ok);
    assert.equal(http.requests.length, 14);
  });

  it('passes on a missing branch and a protected branch refusal', async () => {
    const missing = setup([repoReply(), jsonResponse(404, { message: 'Not Found' })]);
    const r1 = await missing.gh.createCommit(REF, input);
    assert.ok(!r1.ok);
    assert.equal(r1.error.code, 'NOT_FOUND');
    assert.equal(r1.error.details['stage'], 'ref');
    const protectedBranch = setup([
      repoReply(), headReply(), parentReply(), ...lookups(), blobReply(1), blobReply(2), treeReply(), commitReply(),
      jsonResponse(422, { message: 'Protected branch update failed for refs/heads/fix.' }),
    ]);
    const r2 = await protectedBranch.gh.createCommit(REF, input);
    assert.ok(!r2.ok);
    assert.equal(r2.error.code, 'INVALID_INPUT');
    assert.equal(r2.error.details['stage'], 'update-ref');
  });
});

describe('createGitHubRest createPullRequest', () => {
  const pull = {
    id: 1, number: 12, title: 'Upgrade x', body: 'why', state: 'open', draft: true,
    html_url: 'https://github.com/octo/hello-world/pull/12', user: { login: 'bot', type: 'Bot' },
    head: { ref: 'fix', sha: HEAD, repo: { full_name: 'octo/hello-world' } }, base: { ref: 'main', sha: OTHER },
  };

  it('opens a pull request', async () => {
    const { http, gh } = setup([jsonResponse(201, pull)]);
    const result = await gh.createPullRequest(REF, { head: 'fix', base: 'main', title: 'Upgrade x', body: 'why', draft: true, maintainerCanModify: false });
    assert.ok(result.ok);
    assert.equal(result.value.number, 12);
    assert.equal(route(http.requests[0]), 'POST /pulls');
    assert.deepEqual(bodyOf(http.requests[0]), { head: 'fix', base: 'main', title: 'Upgrade x', body: 'why', draft: true, maintainer_can_modify: false });
  });

  it('reports an existing pull request as CONFLICT and other validation errors as INVALID_INPUT', async () => {
    const { gh } = setup([
      jsonResponse(422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: 'A pull request already exists for octo:fix.' }] }),
      jsonResponse(422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: 'No commits between main and fix' }] }),
    ]);
    const exists = await gh.createPullRequest(REF, { head: 'fix', base: 'main', title: 't', body: '' });
    assert.ok(!exists.ok);
    assert.equal(exists.error.code, 'CONFLICT');
    assert.equal(exists.error.details['reason'], 'exists');
    const empty = await gh.createPullRequest(REF, { head: 'fix', base: 'main', title: 't', body: '' });
    assert.ok(!empty.ok);
    assert.equal(empty.error.code, 'INVALID_INPUT');
    assert.equal(empty.error.details['githubMessage'], 'Validation Failed: No commits between main and fix');
  });

  it('refuses bad input before sending and never retries after a 5xx', async () => {
    const { http, gh } = setup([jsonResponse(500, {})]);
    const cases: [Record<string, unknown>, string][] = [
      [{ head: 'a b' }, 'head'], [{ head: 'x:y:z' }, 'head'], [{ base: '' }, 'base'], [{ title: ' ' }, 'title'],
      [{ body: undefined }, 'body'], [{ draft: 'no' }, 'draft'], [{ maintainerCanModify: 1 }, 'maintainerCanModify'],
    ];
    for (const [change, field] of cases) {
      const result = await gh.createPullRequest(REF, { head: 'fix', base: 'main', title: 't', body: 'b', ...change } as never);
      assert.ok(!result.ok);
      assert.equal(result.error.details['field'], field);
    }
    assert.equal(http.requests.length, 0);
    const failed = await gh.createPullRequest(REF, { head: 'user:fix', base: 'main', title: 't', body: 'b' });
    assert.ok(!failed.ok);
    assert.equal(failed.error.code, 'UPSTREAM');
    assert.equal(http.requests.length, 1);
  });
});
