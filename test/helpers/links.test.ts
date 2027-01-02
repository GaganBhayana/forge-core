import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { anchorsOf, checkLinks, extractLinks, formatBrokenLinks, headingSlug, stripCode } from './links.ts';

test('extractLinks finds inline links, images, angle-bracket targets and reference definitions', () => {
  const markdown = [
    'See [the plan](docs/PLAN.md) and ![a chart](img/chart.png "Chart").',
    'A [spaced target](<docs/my page.md>) and [`a[0]`](#arrays).',
    '',
    '[ref]: ../other.md#top',
    'A [parenthesised](docs/a(b).md "T") target and [after](c.md).',
  ].join('\n');
  assert.deepEqual(extractLinks(markdown), [
    { target: 'docs/PLAN.md', line: 1 },
    { target: 'img/chart.png', line: 1 },
    { target: 'docs/my page.md', line: 2 },
    { target: '#arrays', line: 2 },
    { target: '../other.md#top', line: 4 },
    { target: 'docs/a(b).md', line: 5 },
    { target: 'c.md', line: 5 },
  ]);
});

test('extractLinks skips footnote definitions but keeps links inside them', () => {
  const markdown = ['A claim.[^1] Another.[^note]', '', '[^1]: See the spec.', '[^note]: Details in [the guide](docs/guide.md).'].join('\n');
  assert.deepEqual(extractLinks(markdown), [{ target: 'docs/guide.md', line: 4 }]);
});

test('extractLinks ignores links inside fenced code and inline code', () => {
  const markdown = [
    'Real [one](a.md).',
    '```md',
    '[fenced](nope.md)',
    '```',
    '~~~~',
    '```',
    '[still fenced](nope.md)',
    '~~~~',
    'Inline `[code](nope.md)` and ``[double](nope.md)``, then [two](b.md).',
  ].join('\n');
  assert.deepEqual(
    extractLinks(markdown).map((link) => link.target),
    ['a.md', 'b.md'],
  );
});

test('stripCode keeps the line count so reported lines stay right', () => {
  const markdown = 'a\n```\nb\n```\nc';
  assert.equal(stripCode(markdown).split('\n').length, 5);
});

test('headingSlug follows GitHub: lower case, punctuation dropped, spaces to hyphens', () => {
  assert.equal(headingSlug('Model providers'), 'model-providers');
  assert.equal(headingSlug('`createApp` and `retry()`'), 'createapp-and-retry');
  assert.equal(headingSlug('Errors: `INVALID_INPUT`, `NOT_FOUND`'), 'errors-invalid_input-not_found');
  assert.equal(headingSlug('See [the docs](x.md) now'), 'see-the-docs-now');
  assert.equal(headingSlug('Trust model <a id="x"></a>'), 'trust-model');
  assert.equal(headingSlug('Caps & limits / what holds'), 'caps--limits--what-holds');
  assert.equal(headingSlug('Überblick'), 'überblick');
});

test('anchorsOf numbers repeated headings and reads HTML ids, but not headings in code', () => {
  const markdown = ['# Errors', '## Errors', '```', '# Not a heading', '```', '<a id="custom-anchor"></a>', '### Errors ##'].join('\n');
  assert.deepEqual([...anchorsOf(markdown)].sort(), ['custom-anchor', 'errors', 'errors-1', 'errors-2']);
});

test('checkLinks reports missing files, missing anchors and links leaving the repository', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'forge-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs'));
  await mkdir(join(root, 'examples'));
  await writeFile(join(root, 'examples', 'a.ts'), 'export {};\n');
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide\n\n## Set up\n\nBack to [the README](../README.md#install).\n');
  await writeFile(
    join(root, 'README.md'),
    [
      '# Project',
      '',
      '## Install',
      '',
      '- [guide](docs/guide.md) and [its setup](docs/guide.md#set-up)',
      '- [here](#install), [the examples](examples/), [a line](examples/a.ts#L1)',
      '- [web](https://example.com/missing.md#nope), [mail](mailto:a@example.com)',
      '- [missing](docs/missing.md)',
      '- [bad anchor](docs/guide.md#setup)',
      '- [bad local anchor](#instal)',
      '- [outside](../secret.md)',
      '- [empty]()',
    ].join('\n'),
  );
  const broken = checkLinks(root, ['README.md', 'docs/guide.md']);
  assert.equal(
    formatBrokenLinks(broken),
    [
      'README.md:8: docs/missing.md: no such file docs/missing.md',
      'README.md:9: docs/guide.md#setup: no anchor #setup in docs/guide.md',
      'README.md:10: #instal: no anchor #instal in README.md',
      'README.md:11: ../secret.md: points outside the repository',
      'README.md:12: : empty link',
    ].join('\n'),
  );
});

test('checkLinks decodes percent-encoded paths and anchors', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'forge-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'my page.md'), '# Über uns\n');
  await writeFile(join(root, 'README.md'), '[a](my%20page.md#%C3%BCber-uns) [b](my%20page.md#%E0%A4%A)\n');
  assert.deepEqual(
    checkLinks(root, ['README.md']).map((b) => b.reason),
    ['bad percent-encoding'],
  );
});
