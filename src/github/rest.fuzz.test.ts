import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fuzz, type FuzzCorpus } from '../../test/helpers/fuzz.ts';
import { parseLinkHeader } from './rest.ts';

const api = 'https://api.github.com/repositories/1/pulls?per_page=100';
const seeds = [
  `<${api}&page=2>; rel="next", <${api}&page=9>; rel="last"`,
  `<${api}&page=1>; rel="first", <${api}&page=3>; rel="prev"`,
  `<https://a.example/x,y;z>; rel=next; title="a, b; c"`,
  `</relative?page=2>;rel="next prev"`,
  `<https://a.example/1>; REL = "Next" ; type="text/html"`,
  `<https://a.example/1>; rel="__proto__", <https://a.example/2>; rel=constructor`,
  `<https://a.example/1>; rel="next", <https://a.example/2>; rel="next"`,
  `<>; rel=""; rel=next`,
  `${'<'.repeat(200)}${'>'.repeat(200)}; rel=next`,
  `<https://a.example/${';'.repeat(300)}>; ${' '.repeat(500)}rel${' '.repeat(500)}=${' '.repeat(500)}next`,
  '',
];

const corpus: FuzzCorpus = {
  seeds,
  tokens: ['<', '>', '; ', ';', ', ', ',', 'rel=', 'rel="', '"next"', 'next', 'last', 'REL', '=', '"', `<${api}>`, ' '.repeat(64), ';'.repeat(64)],
  maxLength: 16_384,
};

test('fuzz: parseLinkHeader never throws, stays fast and returns only rels and URLs from the header', () => {
  const reached = new Set<string>();
  const report = fuzz({
    ...corpus,
    name: 'parseLinkHeader',
    iterations: 4000,
    seed: 1257,
    timeLimitMs: 100,
    target: (header) => {
      const links = parseLinkHeader(header);
      if (Object.getPrototypeOf(links) !== Object.prototype) return 'not a plain object';
      const probe: Record<string, unknown> = {};
      if (probe['polluted'] !== undefined || Object.keys(Object.prototype).length > 0) return 'Object.prototype was changed';
      const entries = Object.entries(links);
      reached.add(entries.length === 0 ? 'none' : entries.length === 1 ? 'one' : 'several');
      for (const [rel, url] of entries) {
        if (rel === '' || /\s/.test(rel) || /[";,]/.test(rel)) return `a rel that is not one token: ${JSON.stringify(rel.slice(0, 40))}`;
        if (!header.includes(rel)) return 'a rel that is not in the header';
        if (typeof url !== 'string' || !header.includes(`<${url}>`)) return 'a URL that is not a <…> target in the header';
        if (rel === 'next') reached.add('next');
        if (rel === '__proto__') reached.add('__proto__');
      }
      return undefined;
    },
  });
  assert.equal(report.failure, undefined);
  assert.deepEqual([...reached].sort(), ['__proto__', 'next', 'none', 'one', 'several']);
});
