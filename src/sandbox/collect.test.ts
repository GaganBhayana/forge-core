import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_COLLECT_DEPTH,
  MAX_COLLECT_ENTRIES,
  MAX_SKIPPED_LISTED,
  assertCollectOptions,
  collectArtifacts,
  type CollectOptions,
  type RunArtifact,
} from './collect.ts';

const POSIX = process.platform !== 'win32';
let base = '';
let count = 0;

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'forge-collect-')));
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

/** A fresh work directory with the given files (path → text) written into it. */
async function workdir(files: Readonly<Record<string, string>> = {}): Promise<string> {
  const cwd = join(base, `job-${++count}`);
  await mkdir(cwd);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(cwd, path, '..'), { recursive: true });
    await writeFile(join(cwd, path), text);
  }
  return cwd;
}

function opts(dir: string, maxFiles = 100, maxBytes = 1_000_000): CollectOptions {
  return { dir, maxFiles, maxBytes };
}

function texts(artifacts: readonly RunArtifact[]): Record<string, string> {
  return Object.fromEntries(artifacts.map((a) => [a.path, Buffer.from(a.bytes).toString('utf8')]));
}

describe('collectArtifacts', () => {
  it('reads nested regular files in code-unit order with / paths', async () => {
    const cwd = await workdir({ 'out/b.txt': 'bee', 'out/a.txt': 'ay', 'out/logs/Z.log': 'zed', 'out/logs/a.log': '', 'other.txt': 'no' });
    const { artifacts, report } = await collectArtifacts(cwd, opts('out'));
    assert.deepEqual(
      artifacts.map((a) => a.path),
      ['a.txt', 'b.txt', 'logs/Z.log', 'logs/a.log'],
    );
    assert.deepEqual(texts(artifacts), { 'a.txt': 'ay', 'b.txt': 'bee', 'logs/Z.log': 'zed', 'logs/a.log': '' });
    assert.deepEqual(report, { dirFound: true, totalBytes: 8, skipped: [], skippedCount: 0, limit: null });
  });

  it('returns exact-length copies, not slices of a shared pool', async () => {
    const cwd = await workdir({ 'out/small': 'x' });
    const [artifact] = (await collectArtifacts(cwd, opts('out'))).artifacts;
    assert.ok(artifact);
    assert.ok(artifact.bytes instanceof Uint8Array);
    assert.equal(artifact.bytes.byteOffset, 0);
    assert.equal(artifact.bytes.buffer.byteLength, 1);
  });

  it('reads a nested dir and the whole cwd for "."', async () => {
    const cwd = await workdir({ 'reports/junit/r.xml': '<x/>', 'top.txt': 't' });
    assert.deepEqual(texts((await collectArtifacts(cwd, opts('reports/junit'))).artifacts), { 'r.xml': '<x/>' });
    assert.deepEqual(Object.keys(texts((await collectArtifacts(cwd, opts('.'))).artifacts)), ['reports/junit/r.xml', 'top.txt']);
  });

  it('gives no files for an empty directory', async () => {
    const cwd = await workdir();
    await mkdir(join(cwd, 'out'));
    const { artifacts, report } = await collectArtifacts(cwd, opts('out'));
    assert.deepEqual(artifacts, []);
    assert.deepEqual(report, { dirFound: true, totalBytes: 0, skipped: [], skippedCount: 0, limit: null });
  });

  it('reports a missing directory as dirFound: false', async () => {
    const cwd = await workdir({ 'out.txt': 'not a dir' });
    assert.equal((await collectArtifacts(cwd, opts('missing'))).report.dirFound, false);
    // A path through a file is missing too.
    assert.equal((await collectArtifacts(cwd, opts('out.txt/x'))).report.dirFound, false);
  });

  it('reports a cwd that no longer exists as dirFound: false, with nothing skipped', async () => {
    const cwd = await workdir({ 'out/a.txt': 'a' });
    await rm(cwd, { recursive: true });
    for (const dir of ['out', '.']) {
      assert.deepEqual(await collectArtifacts(cwd, opts(dir)), {
        artifacts: [],
        report: { dirFound: false, totalBytes: 0, skipped: [], skippedCount: 0, limit: null },
      });
    }
  });

  it('skips a collect path that is a file', async () => {
    const cwd = await workdir({ 'out.txt': 'x' });
    const { artifacts, report } = await collectArtifacts(cwd, opts('out.txt'));
    assert.deepEqual(artifacts, []);
    assert.deepEqual(report.skipped, [{ path: '.', reason: 'special' }]);
  });
});

describe('collectArtifacts caps', () => {
  it('stops at maxFiles', async () => {
    const cwd = await workdir({ 'out/1': 'a', 'out/2': 'b', 'out/3': 'c' });
    const { artifacts, report } = await collectArtifacts(cwd, opts('out', 2));
    assert.deepEqual(artifacts.map((a) => a.path), ['1', '2']);
    assert.equal(report.limit, 'maxFiles');
    assert.equal(report.totalBytes, 2);
  });

  it('does not report a cap when the files fit exactly', async () => {
    const cwd = await workdir({ 'out/1': 'ab', 'out/2': 'cd' });
    const { artifacts, report } = await collectArtifacts(cwd, opts('out', 2, 4));
    assert.equal(artifacts.length, 2);
    assert.equal(report.limit, null);
  });

  it('stops at the first file that would pass maxBytes', async () => {
    const cwd = await workdir({ 'out/1': 'abc', 'out/2': 'defg', 'out/3': 'h' });
    const { artifacts, report } = await collectArtifacts(cwd, opts('out', 10, 6));
    assert.deepEqual(texts(artifacts), { '1': 'abc' });
    assert.equal(report.limit, 'maxBytes');
    assert.equal(report.totalBytes, 3);
  });

  it('still returns empty files with maxBytes 0, and nothing with maxFiles 0', async () => {
    const cwd = await workdir({ 'out/empty': '', 'out/full': 'x' });
    const zeroBytes = await collectArtifacts(cwd, opts('out', 10, 0));
    assert.deepEqual(texts(zeroBytes.artifacts), { empty: '' });
    assert.equal(zeroBytes.report.limit, 'maxBytes');
    const zeroFiles = await collectArtifacts(cwd, opts('out', 0, 10));
    assert.deepEqual(zeroFiles.artifacts, []);
    assert.equal(zeroFiles.report.limit, 'maxFiles');
  });

  it(`stops after ${MAX_COLLECT_ENTRIES} entries`, async () => {
    const cwd = await workdir();
    const out = join(cwd, 'out');
    await mkdir(out);
    const names = Array.from({ length: MAX_COLLECT_ENTRIES + 1 }, (_, i) => String(i).padStart(6, '0'));
    for (let i = 0; i < names.length; i += 500) {
      await Promise.all(names.slice(i, i + 500).map((name) => writeFile(join(out, name), '')));
    }
    const { artifacts, report } = await collectArtifacts(cwd, opts('out', MAX_COLLECT_ENTRIES + 10));
    assert.equal(artifacts.length, MAX_COLLECT_ENTRIES);
    assert.equal(report.limit, 'maxEntries');
  });

  it(`stops at depth ${MAX_COLLECT_DEPTH}`, async () => {
    const cwd = await workdir();
    const deep = Array.from({ length: MAX_COLLECT_DEPTH + 1 }, () => 'd');
    await mkdir(join(cwd, 'out', ...deep), { recursive: true });
    await writeFile(join(cwd, 'out', ...deep.slice(0, -1), 'last.txt'), 'ok');
    await writeFile(join(cwd, 'out', ...deep, 'hidden.txt'), 'no');
    const { artifacts, report } = await collectArtifacts(cwd, opts('out'));
    assert.deepEqual(artifacts.map((a) => a.path), [`${deep.slice(0, -1).join('/')}/last.txt`]);
    assert.deepEqual(report.skipped, [{ path: deep.join('/'), reason: 'too-deep' }]);
  });
});

describe('collectArtifacts skips what it must not read', { skip: !POSIX && 'symlinks and FIFOs need POSIX' }, () => {
  it('skips symlinks to files and directories, even ones inside the collect dir', async () => {
    const cwd = await workdir({ 'secret.txt': 'top secret', 'out/real.txt': 'real', 'out/sub/inner.txt': 'inner' });
    await symlink(join(cwd, 'secret.txt'), join(cwd, 'out', 'abs-link'));
    await symlink('../secret.txt', join(cwd, 'out', 'rel-link'));
    await symlink('real.txt', join(cwd, 'out', 'inside-link'));
    await symlink('..', join(cwd, 'out', 'up'));
    await symlink('sub', join(cwd, 'out', 'sub-link'));
    const { artifacts, report } = await collectArtifacts(cwd, opts('out'));
    assert.deepEqual(texts(artifacts), { 'real.txt': 'real', 'sub/inner.txt': 'inner' });
    assert.deepEqual(report.skipped, [
      { path: 'abs-link', reason: 'symlink' },
      { path: 'inside-link', reason: 'symlink' },
      { path: 'rel-link', reason: 'symlink' },
      { path: 'sub-link', reason: 'symlink' },
      { path: 'up', reason: 'symlink' },
    ]);
    assert.ok(!artifacts.some((a) => Buffer.from(a.bytes).toString() === 'top secret'));
  });

  it('skips a collect dir that a run turned into a ../ escape', async () => {
    const cwd = await workdir({ 'secret.txt': 'top secret' });
    const outside = await workdir({ 'outside.txt': 'outside' });
    await symlink('..', join(cwd, 'out'));
    await symlink(outside, join(cwd, 'abs'));
    for (const dir of ['out', 'abs']) {
      const { artifacts, report } = await collectArtifacts(cwd, opts(dir));
      assert.deepEqual(artifacts, [], dir);
      assert.deepEqual(report.skipped, [{ path: '.', reason: 'outside' }], dir);
    }
  });

  it('skips a collect dir reached through a symlink that stays inside cwd', async () => {
    const cwd = await workdir({ 'build/a.txt': 'a' });
    await symlink('build', join(cwd, 'out'));
    const { artifacts, report } = await collectArtifacts(cwd, opts('out'));
    assert.deepEqual(artifacts, []);
    assert.deepEqual(report.skipped, [{ path: '.', reason: 'symlink' }]);
  });

  it('skips a parent directory that is a symlink', async () => {
    const cwd = await workdir();
    const outside = await workdir({ 'x/file.txt': 'outside' });
    await symlink(outside, join(cwd, 'link'));
    const { artifacts, report } = await collectArtifacts(cwd, opts('link/x'));
    assert.deepEqual(artifacts, []);
    assert.deepEqual(report.skipped, [{ path: '.', reason: 'outside' }]);
  });

  it('skips FIFOs without blocking on them', async (t) => {
    const cwd = await workdir({ 'out/z.txt': 'z' });
    try {
      execFileSync('mkfifo', [join(cwd, 'out', 'pipe')]);
    } catch {
      t.skip('mkfifo is not available');
      return;
    }
    const { artifacts, report } = await collectArtifacts(cwd, opts('out'));
    assert.deepEqual(texts(artifacts), { 'z.txt': 'z' });
    assert.deepEqual(report.skipped, [{ path: 'pipe', reason: 'special' }]);
  });

  it('skips names with control characters and shows them without the characters', async () => {
    const cwd = await workdir({ 'out/ok.txt': 'ok', 'out/bad\nname': 'x', 'out/esc\u001b[31m': 'y' });
    const { artifacts, report } = await collectArtifacts(cwd, opts('out'));
    assert.deepEqual(texts(artifacts), { 'ok.txt': 'ok' });
    assert.deepEqual(report.skipped, [
      { path: 'bad\ufffdname', reason: 'bad-name' },
      { path: 'esc\ufffd[31m', reason: 'bad-name' },
    ]);
  });

  it(`lists at most ${MAX_SKIPPED_LISTED} skipped entries and counts the rest`, async () => {
    const cwd = await workdir();
    await mkdir(join(cwd, 'out'));
    const total = MAX_SKIPPED_LISTED + 5;
    await Promise.all(Array.from({ length: total }, (_, i) => symlink('nowhere', join(cwd, 'out', `l${String(i).padStart(3, '0')}`))));
    const { report } = await collectArtifacts(cwd, opts('out'));
    assert.equal(report.skipped.length, MAX_SKIPPED_LISTED);
    assert.equal(report.skippedCount, total);
  });
});

describe('assertCollectOptions', () => {
  it('accepts relative paths and "."', () => {
    for (const dir of ['.', 'out', 'a/b/c', '.hidden', 'a..b']) assertCollectOptions(opts(dir, 0, 0));
  });

  it('throws for paths that are not plain relative paths under cwd', () => {
    for (const dir of ['', '..', '../x', 'a/../b', '/abs', 'a//b', 'a/./b', './a', 'a/', 'a\\b', 'a\nb', 'a\ufffd']) {
      assert.throws(() => assertCollectOptions(opts(dir)), TypeError, JSON.stringify(dir));
    }
    assert.throws(() => assertCollectOptions({ maxFiles: 1, maxBytes: 1 } as unknown as CollectOptions), TypeError);
    assert.throws(() => assertCollectOptions(null as unknown as CollectOptions), TypeError);
  });

  it('throws for caps that are not non-negative integers', () => {
    for (const [maxFiles, maxBytes] of [[-1, 1], [1, -1], [1.5, 1], [1, Number.NaN], [Number.POSITIVE_INFINITY, 1]] as const) {
      assert.throws(() => assertCollectOptions(opts('out', maxFiles, maxBytes)), RangeError);
    }
  });

  it('is checked by collectArtifacts too', async () => {
    await assert.rejects(collectArtifacts(base, opts('../x')), TypeError);
  });
});
