import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { crc32 } from 'node:zlib';
import { fuzz, type FuzzCorpus } from '../../test/helpers/fuzz.ts';
import { buildZip, dataOffset, localRecord, type TestZipEntry } from '../../test/helpers/zip.ts';
import type { ForgeError } from '../util/errors.ts';
import { readZip, type ZipArchive, type ZipLimits, type ZipProblem } from './zip.ts';

// A marker planted in entry names; error messages must never contain any part of it.
const MARKER = 'QXZJ';
const MARKER_PARTS = /QX|XZ|ZJ/;

// Small caps, so that seeds and mutations cross each of them.
const LIMITS: Required<ZipLimits> = { maxEntries: 8, maxEntryBytes: 4096, maxTotalBytes: 8192 };


// The fuzzer mutates text, so archives travel as one code unit per byte; the low byte is kept.
const asText = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');
function asBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}

const zeros = new Uint8Array(65_536);

/** A copy of `zip` with the 16-bit value at `fromEnd` bytes before its end set to `value`. */
function withUint16FromEnd(zip: Uint8Array, fromEnd: number, value: number): Uint8Array {
  const copy = Buffer.from(zip);
  copy.writeUInt16LE(value, copy.length - fromEnd);
  return copy;
}

const overlapInner: TestZipEntry = { name: `inner${MARKER}`, data: 'inner' };
const overlapOuter: TestZipEntry = { name: 'outer', data: localRecord(overlapInner) };
const forgedEnd = Buffer.concat([Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(16), Buffer.from([0, 0])]);

// One small archive per refusal, so the run reaches every one of them under any FUZZ_SEED and
// mutates around each; the zip.test.ts tables say why each is refused.
const refusals: Record<ZipProblem, Uint8Array> = {
  'missing-end-record': localRecord({ name: `${MARKER}.txt`, data: '1' }),
  'ambiguous-end-record': buildZip([{ name: 'a', data: '1' }], { comment: forgedEnd }),
  'multi-disk': buildZip([{ name: MARKER, data: '1', diskStart: 1 }]),
  'bad-zip64': withUint16FromEnd(buildZip([{ name: MARKER, data: '1' }]), 12, 0xffff),
  truncated: buildZip([{ name: MARKER, data: '1' }], { end: { centralOffset: 9_999 } }),
  'bad-central-directory': buildZip([{ name: MARKER }, { name: 'b' }], { end: { entries: 1 } }),
  encrypted: buildZip([{ name: MARKER, data: '1', flags: 0x0801 }]),
  'unsupported-method': buildZip([{ name: MARKER, data: '1', method: 12 }]),
  'bad-name': buildZip([{ name: Buffer.from(`${MARKER}\xff`, 'latin1'), data: 'x' }]),
  'unsafe-name': buildZip([{ name: `../${MARKER}`, data: 'x' }]),
  'duplicate-name': buildZip([{ name: `caf\u00e9${MARKER}`, data: '1' }, { name: `CAFE\u0301${MARKER}`, data: '2' }]),
  'path-conflict': buildZip([{ name: MARKER, data: '1' }, { name: `${MARKER}/b`, data: '2' }]),
  symlink: buildZip([{ name: `link${MARKER}`, data: '/etc/passwd', mode: 0o120777 }]),
  'special-file': buildZip([{ name: `fifo${MARKER}`, mode: 0o010644 }]),
  'mode-mismatch': buildZip([{ name: MARKER, mode: 0o040755 }]),
  'directory-with-data': buildZip([{ name: `${MARKER}/`, data: 'x' }]),
  'header-mismatch': buildZip([{ name: `${MARKER}.txt`, data: '1', local: { name: 'b.txt' } }]),
  'bad-data-descriptor': buildZip([{ name: MARKER, data: 'x', descriptor: { crc: 5 } }]),
  // The overlapping-files zip bomb: a second central record points inside the first entry's data.
  'overlapping-entries': buildZip([overlapOuter, { ...overlapInner, centralOnlyAt: dataOffset(overlapOuter) }]),
  'size-mismatch': buildZip([{ name: MARKER, data: 'abc', method: 8, size: 4 }]),
  'bad-data': buildZip([{ name: MARKER, method: 8, raw: Buffer.from([0xff, 0xff, 0xff]), size: 3 }]),
  'crc-mismatch': buildZip([{ name: MARKER, data: 'hello', crc: 0x12345678 }]),
};
const PROBLEMS: ReadonlySet<ZipProblem> = new Set(Object.keys(refusals) as ZipProblem[]);
const seeds = [
  buildZip([
    { name: `${MARKER}/` },
    { name: `${MARKER}/a.txt`, data: `hello ${MARKER}` },
    { name: 'b.txt', data: 'b '.repeat(300), method: 8 },
    { name: '__proto__/constructor', data: 'prototype' },
  ]),
  buildZip([{ name: `d/${MARKER}.bin`, data: 'descriptor', method: 8, descriptor: {} }, { name: 'e', data: 'e', descriptor: { signature: false } }]),
  buildZip([{ name: `z64/${MARKER}`, data: 'zip64 '.repeat(20), method: 8, zip64: true, descriptor: { wide: true } }], { zip64: true }),
  buildZip([{ name: 'note.txt', data: MARKER }], { comment: `comment ${MARKER} PK` }),
  buildZip([]),
  // A zip bomb: 64 KiB of zeros in about 100 bytes, declared truthfully and declared as 4000 bytes.
  buildZip([{ name: 'bomb', data: zeros, method: 8 }]),
  buildZip([{ name: 'bomb', data: zeros, method: 8, size: 4000 }]),
  // Three entries that fit the entry cap but not the total cap together.
  buildZip(['p', 'q', 'r'].map((name) => ({ name, data: name.repeat(3000), method: 8 }))),
  // One entry more than the entry cap.
  buildZip(Array.from({ length: 9 }, (_, i) => ({ name: `f${i}` }))),
  ...Object.values(refusals),
].map(asText);

const corpus: FuzzCorpus = {
  seeds,
  tokens: [
    MARKER, 'PK\x03\x04', 'PK\x01\x02', 'PK\x05\x06', 'PK\x06\x06', 'PK\x06\x07', 'PK\x07\x08', '\xff\xff', '\xff\xff\xff\xff',
    '\x00\x00', '\x00\x00\x00\x00', '\x08\x00', '\x63\x00', '\x01\x00', '../', '/', '\x00\xa0', '\xed\x41',
  ],
  maxLength: 8192,
};

/** Why a name that readZip accepted is unsafe, or undefined: the rules its TSDoc promises. */
function unsafeName(name: string): string | undefined {
  if (name === '' || name.startsWith('/') || /^[A-Za-z]:/.test(name)) return 'empty, absolute or drive-letter name';
  if (/[\u0000-\u001f\u007f-\u009f\\]/.test(name)) return 'control character or backslash in a name';
  const segments = (name.endsWith('/') ? name.slice(0, -1) : name).split('/');
  return segments.some((s) => s === '' || s === '.' || s === '..') ? 'empty, . or .. segment in a name' : undefined;
}

function checkArchive(archive: ZipArchive): string | undefined {
  if (archive.entries.length > LIMITS.maxEntries) return `${archive.entries.length} entries`;
  if (archive.totalBytes > LIMITS.maxTotalBytes) return `${archive.totalBytes} bytes in all`;
  const seen = new Set<string>();
  let total = 0;
  for (const entry of archive.entries) {
    const broken = unsafeName(entry.name);
    if (broken) return broken;
    const key = entry.name.replace(/\/$/, '').normalize('NFC').toLowerCase();
    if (seen.has(key)) return 'two entries with the same name';
    seen.add(key);
    if (entry.directory !== entry.name.endsWith('/') || (entry.directory && entry.size !== 0)) return 'a directory entry is wrong';
    if (entry.size > LIMITS.maxEntryBytes || entry.bytes.length !== entry.size) return `entry of ${entry.bytes.length} bytes, declared ${entry.size}`;
    if (entry.bytes.byteOffset !== 0 || entry.bytes.buffer.byteLength !== entry.size) return 'entry bytes share a larger buffer';
    if (crc32(entry.bytes) >>> 0 !== entry.crc32) return 'entry bytes fail the CRC';
    total += entry.size;
  }
  return total === archive.totalBytes ? undefined : 'totalBytes is not the sum of the entries';
}

function checkError(error: ForgeError): string | undefined {
  if (MARKER_PARTS.test(error.message) || !/^[\x20-\x7e]{1,300}$/.test(error.message)) {
    return `error message may quote a name: ${JSON.stringify(error.message.slice(0, 300))}`;
  }
  const { reason, limit, value, max, name } = error.details as Record<string, unknown>;
  if (typeof name === 'string' && name.length > 200) return 'details.name is not clipped';
  if (error.code === 'INVALID_INPUT') return PROBLEMS.has(reason as ZipProblem) ? undefined : `unknown reason ${String(reason)}`;
  if (error.code !== 'BUDGET_EXCEEDED') return `unexpected code ${error.code}`;
  const cap = LIMITS[limit as keyof ZipLimits];
  return cap === max && typeof value === 'number' && value > cap ? undefined : `bad over-limit details ${String(limit)}`;
}

test('fuzz: readZip never throws, holds its caps, extracts only safe checked entries and never quotes a name', () => {
  const reached = new Set<string>();
  const seedSet = new Set(seeds);
  let mutatedOk = 0;
  const report = fuzz({
    ...corpus,
    name: 'readZip',
    iterations: 3000,
    seed: 32,
    timeLimitMs: 250,
    target: (input) => {
      const result = readZip(asBytes(input), LIMITS);
      if (result.ok) {
        reached.add('ok');
        if (!seedSet.has(input)) mutatedOk += 1;
        return checkArchive(result.value);
      }
      const { reason, limit } = result.error.details as Record<string, unknown>;
      reached.add(String(reason ?? limit));
      return checkError(result.error);
    },
  });
  assert.equal(report.failure, undefined);
  assert.ok(mutatedOk > 0, 'some mutated archive was read');
  // Every cap, the zip bomb and every refusal were reached, whatever FUZZ_SEED is.
  assert.deepEqual([...reached].sort(), ['ok', 'maxEntries', 'maxEntryBytes', 'maxTotalBytes', ...PROBLEMS].sort());
});
