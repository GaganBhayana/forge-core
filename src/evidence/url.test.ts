import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { httpHref } from './url.ts';

test('httpHref keeps absolute http(s) URLs and drops the rest', () => {
  assert.equal(httpHref('https://example.com/a b'), 'https://example.com/a%20b');
  assert.equal(httpHref('HTTP://EXAMPLE.COM'), 'http://example.com/');
  assert.equal(httpHref('https://\u00e1.'), 'https://xn--1ca./');
  for (const url of [undefined, '', 'not a url', '/relative', 'javascript:alert(1)', 'ftp://example.com/', 'mailto:a@b.example', 'http://[::1']) {
    assert.equal(httpHref(url), undefined, String(url));
  }
});

test('httpHref gives the same answer on every call, even once optimised', () => {
  const answers = new Set<string | undefined>();
  for (let i = 0; i < 20_000; i++) answers.add(httpHref('http://x.ex\u00e1%2e%2e'));
  assert.deepEqual([...answers], ['http://x.xn--ex-nia../']);
});

test('no source file calls URL.canParse, whose optimised answer can differ from new URL', () => {
  const root = new URL('../', import.meta.url);
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'));
  assert.ok(files.length > 20);
  const callers = files.filter((file) => readFileSync(new URL(file, root), 'utf8').includes('URL.canParse('));
  assert.deepEqual(callers, []);
});
