import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiProgram, diffSurface, findUndocumented, readSurface, strayNamespaces, type ApiSurface } from '../test/helpers/api-surface.ts';

// The public API is what package.json `exports` reaches. Its names are committed in
// test/fixtures/api-surface.json so that adding, removing or retyping an export is a
// deliberate change: after one, review it, add a CHANGELOG line and regenerate the snapshot with
// UPDATE_API_SURFACE=1 npm test.

const root = fileURLToPath(new URL('../', import.meta.url));
const snapshotPath = join(root, 'test/fixtures/api-surface.json');

async function entryFiles(): Promise<Record<string, string>> {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { exports: Record<string, unknown> };
  const entries: Record<string, string> = {};
  for (const [name, target] of Object.entries(pkg.exports)) {
    // Only package.json itself may be a plain path; every code entry needs its source condition.
    if (name === './package.json') continue;
    assert.ok(typeof target === 'object' && target !== null, `${name} has conditional targets`);
    const source = (target as Record<string, unknown>)['forge-core-source'];
    assert.equal(typeof source, 'string', `${name} has a forge-core-source target`);
    entries[name] = join(root, source as string);
  }
  return entries;
}

const entries = await entryFiles();
const program = createApiProgram(join(root, 'tsconfig.json'), Object.values(entries));

test('every module entry point is in the surface snapshot', () => {
  assert.deepEqual(Object.keys(entries).sort(), ['.', './config', './evidence', './github', './http', './llm', './queue', './sandbox', './schema', './util']);
});

test('exported names match the committed API surface snapshot', async () => {
  const actual = readSurface(program, entries);
  if (process.env.UPDATE_API_SURFACE === '1') {
    await writeFile(snapshotPath, `${JSON.stringify(actual, null, 2)}\n`);
  }
  const expected = JSON.parse(await readFile(snapshotPath, 'utf8')) as ApiSurface;
  const diff = diffSurface(expected, actual);
  const lines = [
    ...diff.added.map((name) => `added: ${name}`),
    ...diff.removed.map((name) => `removed: ${name}`),
    ...diff.changed.map((name) => `changed: ${name}`),
  ];
  assert.deepEqual(
    lines,
    [],
    `The public API changed. If this is deliberate, add a CHANGELOG line (a removal or change is breaking) and run UPDATE_API_SURFACE=1 npm test.\n${lines.join('\n')}`,
  );
  assert.deepEqual(actual, expected, 'the snapshot is sorted and formatted as the test writes it');
});

test('every namespace export is an entry point of its own, so its names are pinned and checked', () => {
  assert.deepEqual(strayNamespaces(program, entries), []);
});

test('every exported name and public method has a TSDoc comment', () => {
  assert.deepEqual(findUndocumented(program, entries), []);
});
