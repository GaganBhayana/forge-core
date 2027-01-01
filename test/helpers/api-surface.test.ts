import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createApiProgram, diffSurface, findUndocumented, readSurface, strayNamespaces } from './api-surface.ts';

const tsconfig = fileURLToPath(new URL('../../tsconfig.json', import.meta.url));
const entries = {
  '.': fileURLToPath(new URL('../fixtures/api-surface/entry.ts', import.meta.url)),
  './inner': fileURLToPath(new URL('../fixtures/api-surface/inner.ts', import.meta.url)),
};
const program = createApiProgram(tsconfig, Object.values(entries));

test('readSurface lists every export with its kind, types included', () => {
  assert.deepEqual(readSurface(program, entries), {
    '.': {
      Box: 'class',
      LIMIT: 'const',
      Pair: 'const+type',
      Thing: 'interface',
      documented: 'function',
      inner: 'namespace',
      stray: 'namespace',
      undocumented: 'function',
    },
    './inner': { Name: 'type' },
  });
});

test('findUndocumented reports an exported function and public methods and accessors without TSDoc', () => {
  assert.deepEqual(findUndocumented(program, entries), ['. Box.shake', '. Box.weight', '. Thing.write', '. undocumented']);
});

test('strayNamespaces reports a namespace export whose module is not an entry point', () => {
  // stray.ts has an undocumented function that findUndocumented cannot see, which is why this check exists.
  assert.deepEqual(strayNamespaces(program, entries), ['. stray']);
  assert.deepEqual(strayNamespaces(program, { ...entries, './stray': fileURLToPath(new URL('../fixtures/api-surface/stray.ts', import.meta.url)) }), []);
});

test('diffSurface reports added, removed and changed exports', () => {
  const before = { '.': { a: 'function', b: 'const', c: 'type' }, './old': { x: 'type' } };
  const after = { '.': { a: 'function', c: 'interface', d: 'class' }, './new': { y: 'const' } };
  assert.deepEqual(diffSurface(before, after), {
    added: ['. d', './new y'],
    removed: ['. b', './old x'],
    changed: ['. c: type -> interface'],
  });
  assert.deepEqual(diffSurface(after, after), { added: [], removed: [], changed: [] });
});
