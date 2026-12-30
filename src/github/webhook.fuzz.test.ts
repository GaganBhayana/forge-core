import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { fuzz, type FuzzCorpus } from '../../test/helpers/fuzz.ts';
import type { ForgeError } from '../util/errors.ts';
import type { Result } from '../util/result.ts';
import { signBody, verifySignature } from './webhook.ts';

// A marker planted in bodies and headers; error messages must never contain any part of it.
const MARKER = 'QXZJ';
const MARKER_PARTS = /QX|XZ|ZJ/;
const SECRET = `fuzz secret ${MARKER}`;
const REASONS = new Set(['missing', 'malformed', 'mismatch']);

const fixture = (name: string): string =>
  readFileSync(new URL(`../../test/fixtures/webhooks/${name}`, import.meta.url), 'utf8');

// Each input is a header value, a line break, then the body.
const signed = (body: string, header: string = signBody(SECRET, body)): string => `${header}\n${body}`;
const small = `{"zen":"${MARKER}","hook_id":30}`;
const seeds = [
  signed(fixture('ping.json')),
  signed(fixture('push.json')),
  signed(small),
  signed(small, `  ${signBody(SECRET, small).toUpperCase().replace('SHA256=', 'sha256=')}\t`),
  signed(`{"text":"\u00e9\u{1f600}\ud800${MARKER}"}`),
  // The prefix is case-sensitive: the right digest after an upper-case prefix is malformed.
  signed(small, signBody(SECRET, small).replace('sha256=', 'SHA256=')),
  // Blanks count towards the 256-character cap: the right digest padded to 256 is ok, to 257 is not.
  signed(small, signBody(SECRET, small).padEnd(256, ' ')),
  signed(small, signBody(SECRET, small).padEnd(257, ' ')),
  signed(small, `sha1=${'0'.repeat(40)}`),
  signed(small, ''),
  signed('', signBody(SECRET, '')),
];

const corpus: FuzzCorpus = { seeds, tokens: [MARKER, 'sha256=', 'SHA256=', '0', 'f', 'F', 'g', ' '.repeat(64)], maxLength: 8192 };

function split(input: string): [header: string, body: string] {
  const at = input.indexOf('\n');
  return at === -1 ? [input, ''] : [input.slice(0, at), input.slice(at + 1)];
}

/** True when `value` is `expected` (`sha256=<lower-case hex>`) with the hex in any case. */
const isDigest = (value: string, expected: string): boolean =>
  value.startsWith('sha256=') && value.slice(7).toLowerCase() === expected.slice(7);

const verdict = (result: Result<true, ForgeError>): string => (result.ok ? 'ok' : String(result.error.details['reason']));

test('fuzz: verifySignature never throws, accepts exactly the right digest and never quotes the header', () => {
  const reached = new Set<string>();
  const report = fuzz({
    ...corpus,
    name: 'verifySignature',
    iterations: 4000,
    seed: 3011,
    timeLimitMs: 250,
    target: (input) => {
      const [header, body] = split(input);
      const result = verifySignature(SECRET, body, header);
      const outcome = verdict(result);
      reached.add(outcome);
      // The oracle: a header within the length cap whose trimmed value is the digest, the prefix
      // exactly `sha256=` and the hex in either case.
      const right = header.length <= 256 && isDigest(header.trim(), signBody(SECRET, body));
      if (header.length > 256 && isDigest(header.trim(), signBody(SECRET, body))) reached.add('right but too long');
      if (result.ok !== right) return `${outcome} for a header that is ${right ? 'right' : 'wrong'}`;
      if (!result.ok) {
        const error = result.error;
        if (error.code !== 'UNAUTHORIZED' || !REASONS.has(outcome)) return `unexpected ${error.code} ${outcome}`;
        if (MARKER_PARTS.test(error.message) || !/^[\x20-\x7e]{1,200}$/.test(error.message)) {
          return `error message may quote the header: ${JSON.stringify(error.message.slice(0, 200))}`;
        }
      }
      // A string body is its UTF-8 bytes; one header in an array is that header; two are refused.
      if (verdict(verifySignature(SECRET, Buffer.from(body, 'utf8'), header)) !== outcome) return 'the body as bytes gave another result';
      if (verdict(verifySignature(SECRET, body, [header])) !== outcome) return 'a one-element header array gave another result';
      if (verdict(verifySignature(SECRET, body, [header, header])) !== 'malformed') return 'a repeated header was not refused';
      return undefined;
    },
  });
  assert.equal(report.failure, undefined);
  assert.deepEqual([...reached].sort(), ['malformed', 'mismatch', 'missing', 'ok', 'right but too long']);
});
