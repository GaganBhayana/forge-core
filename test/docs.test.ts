import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES } from '../src/util/errors.ts';
import { checkLinks, extractLinks, formatBrokenLinks } from './helpers/links.ts';

const root = fileURLToPath(new URL('../', import.meta.url));

/** `README.md` and every Markdown file under `docs/`, as paths relative to the repository root. */
async function docFiles(): Promise<string[]> {
  const pages = (await readdir(join(root, 'docs/'), { recursive: true })).filter((name) => name.endsWith('.md'));
  return ['README.md', ...pages.map((name) => `docs/${name}`).sort()];
}

/** The module pages under `docs/modules/`, without its index. */
async function modulePages(): Promise<string[]> {
  const names = await readdir(join(root, 'docs/modules/'));
  return names.filter((name) => name.endsWith('.md') && name !== 'README.md').sort();
}

test('every relative link and anchor in the README and docs/ resolves', async () => {
  const files = await docFiles();
  assert.ok(files.length >= 5);
  const broken = checkLinks(root, files);
  assert.equal(broken.length, 0, `broken links:\n${formatBrokenLinks(broken)}`);
});

test('every module page is linked from the README and from the module index', async () => {
  const readmeTargets = extractLinks(await readFile(join(root, 'README.md'), 'utf8')).map((link) => link.target);
  const indexTargets = extractLinks(await readFile(join(root, 'docs/modules/README.md'), 'utf8')).map((link) => link.target);
  const pages = await modulePages();
  assert.ok(pages.length >= 6);
  for (const page of pages) {
    assert.ok(readmeTargets.includes(`docs/modules/${page}`), `README.md does not link docs/modules/${page}`);
    assert.ok(indexTargets.includes(page), `docs/modules/README.md does not link ${page}`);
  }
});

test('every module page names its entry point and has main calls, errors and an example', async () => {
  const exportsMap = (JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { exports: Record<string, unknown> }).exports;
  for (const page of await modulePages()) {
    const text = await readFile(join(root, `docs/modules/${page}`), 'utf8');
    const entry = /^# (forge-core(?:\/[a-z-]+)?)\n/.exec(text)?.[1];
    assert.ok(entry !== undefined, `${page} must start with "# forge-core/<entry point>"`);
    assert.ok(Object.hasOwn(exportsMap, entry.replace(/^forge-core/, '.')), `${page} documents ${entry}, which package.json does not export`);
    for (const heading of ['## Main calls', '## Errors', '## Example']) {
      assert.match(text, new RegExp(`^${heading}\\n`, 'm'), `${page} has no "${heading}" section`);
    }
    assert.match(text, /```ts\n\/\/ examples\/[\w-]+\.ts\n/, `${page} shows no example file`);
  }
});

/** The string members of `export type <name> = | 'a' | 'b' ...;` in a source file. */
async function unionMembers(file: string, name: string): Promise<string[]> {
  const source = await readFile(join(root, file), 'utf8');
  const body = new RegExp(`export type ${name} =([^;]*);`).exec(source)?.[1];
  assert.ok(body !== undefined, `${file} has no type ${name}`);
  return [...body.matchAll(/'([a-z_]+)'/g)].map((match) => match[1] ?? '');
}

test('the module pages name every error and issue code the source defines', async () => {
  const pages: [string, string[]][] = [
    ['util.md', [...ERROR_CODES]],
    ['schema.md', await unionMembers('src/schema/schema.ts', 'SchemaIssueCode')],
    ['config.md', await unionMembers('src/config/yaml.ts', 'YamlErrorCode')],
  ];
  for (const [page, codes] of pages) {
    assert.ok(codes.length >= 8, `${page}: found only ${codes.length} codes`);
    const text = await readFile(join(root, `docs/modules/${page}`), 'utf8');
    const missing = codes.filter((code) => !text.includes(`\`${code}\``));
    assert.deepEqual(missing, [], `${page} does not name ${missing.join(', ')}`);
  }
});
