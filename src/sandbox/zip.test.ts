import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { crc32, deflateRawSync } from 'node:zlib';
import { DEFAULT_ZIP_LIMITS, readZip, type ZipArchive, type ZipLimits, type ZipProblem } from './zip.ts';
import { buildZip, dataOffset, localRecord, type TestZipEntry, type TestZipOptions } from '../../test/helpers/zip.ts';
import type { ForgeError } from '../util/errors.ts';
import type { Result } from '../util/result.ts';

const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('utf8');

function accepted(result: Result<ZipArchive, ForgeError>): ZipArchive {
  assert.ok(result.ok, result.ok ? '' : `expected the archive to be read, got ${result.error.message}`);
  return result.value;
}

function refused(result: Result<ZipArchive, ForgeError>, code: string): ForgeError {
  assert.ok(!result.ok, 'expected the archive to be refused');
  assert.equal(result.error.code, code, result.error.message);
  return result.error;
}

/** Entry names and contents, in order. */
function contents(archive: ZipArchive): [string, string][] {
  return archive.entries.map((entry) => [entry.name, text(entry.bytes)]);
}

describe('readZip accepts', () => {
  const cases: { name: string; entries: TestZipEntry[]; options?: TestZipOptions; expect: [string, string][] }[] = [
    { name: 'a stored file', entries: [{ name: 'a.txt', data: 'hello' }], expect: [['a.txt', 'hello']] },
    { name: 'a deflated file', entries: [{ name: 'a.txt', data: 'hello '.repeat(50), method: 8 }], expect: [['a.txt', 'hello '.repeat(50)]] },
    {
      name: 'a directory and a file under it',
      entries: [{ name: 'dir/' }, { name: 'dir/b.txt', data: 'b' }],
      expect: [['dir/', ''], ['dir/b.txt', 'b']],
    },
    { name: 'no entries', entries: [], expect: [] },
    {
      name: 'empty files, stored and deflated',
      entries: [{ name: 'a' }, { name: 'b', method: 8 }],
      expect: [['a', ''], ['b', '']],
    },
    {
      name: 'a data descriptor with its signature (local CRC and sizes zero)',
      entries: [{ name: 'a.txt', data: 'streamed', method: 8, descriptor: {} }, { name: 'b.txt', data: 'next' }],
      expect: [['a.txt', 'streamed'], ['b.txt', 'next']],
    },
    {
      name: 'a data descriptor without its signature',
      entries: [{ name: 'a.txt', data: 'streamed', method: 8, descriptor: { signature: false } }],
      expect: [['a.txt', 'streamed']],
    },
    {
      name: 'a ZIP64 data descriptor',
      entries: [{ name: 'a.txt', data: 'streamed', method: 8, descriptor: { wide: true }, zip64: true }],
      expect: [['a.txt', 'streamed']],
    },
    {
      name: 'a data descriptor with the real values also in the local header',
      entries: [{ name: 'a.txt', data: 'x', descriptor: {}, local: { crc: crc32('x'), size: 1, compressedSize: 1 } }],
      expect: [['a.txt', 'x']],
    },
    {
      name: 'ZIP64 entries and end records',
      entries: [{ name: 'a.txt', data: 'sixty-four', zip64: true, method: 8 }, { name: 'b.txt', data: 'b', zip64: true }],
      options: { zip64: true },
      expect: [['a.txt', 'sixty-four'], ['b.txt', 'b']],
    },
    { name: 'a trailing comment', entries: [{ name: 'a', data: '1' }], options: { comment: 'built by a test' }, expect: [['a', '1']] },
    {
      name: 'a comment holding an end record signature that does not end the archive',
      entries: [{ name: 'a', data: '1' }],
      options: { comment: Buffer.concat([Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(30)]) },
      expect: [['a', '1']],
    },
    { name: 'a comment of the full 65,535 bytes', entries: [{ name: 'a', data: '1' }], options: { comment: 'c'.repeat(0xffff) }, expect: [['a', '1']] },
    {
      name: 'UTF-8 names with and without the UTF-8 flag',
      entries: [{ name: 'café/naïve.txt', data: '1' }, { name: '日本.txt', data: '2', flags: 0 }],
      expect: [['café/naïve.txt', '1'], ['日本.txt', '2']],
    },
    { name: 'dots inside a segment', entries: [{ name: 'a..b/..c/d..', data: '1' }], expect: [['a..b/..c/d..', '1']] },
    { name: 'an executable file', entries: [{ name: 'run.sh', data: '#!/bin/sh', mode: 0o100755 }], expect: [['run.sh', '#!/bin/sh']] },
    { name: 'a file with no Unix type bits', entries: [{ name: 'a', data: '1', mode: 0 }], expect: [['a', '1']] },
    {
      name: 'symlink mode bits from a non-Unix host (not a Unix mode)',
      entries: [{ name: 'a', data: '1', madeBy: 0x0014, mode: 0o120777 }],
      expect: [['a', '1']],
    },
    {
      name: 'a local extra field the central record does not have (alignment padding)',
      entries: [{ name: 'a', data: '1', localExtra: Buffer.from([0x35, 0x23, 2, 0, 0, 0]) }],
      expect: [['a', '1']],
    },
    {
      name: 'Windows-only aliases (documented as not refused)',
      entries: [{ name: 'a', data: '1' }, { name: 'a.', data: '2' }, { name: 'b ', data: '3' }, { name: 'x/c:d', data: '4' }, { name: 'CON', data: '5' }],
      expect: [['a', '1'], ['a.', '2'], ['b ', '3'], ['x/c:d', '4'], ['CON', '5']],
    },
    {
      name: 'names that differ in more than case',
      entries: [{ name: 'a/b' }, { name: 'a/c' }, { name: 'A/d' }],
      expect: [['a/b', ''], ['a/c', ''], ['A/d', '']],
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const archive = accepted(readZip(buildZip(c.entries, c.options)));
      assert.deepEqual(contents(archive), c.expect);
      assert.equal(archive.totalBytes, c.expect.reduce((sum, [, data]) => sum + Buffer.byteLength(data), 0));
    });
  }

  it('reports each entry with its method, sizes and CRC-32', () => {
    const archive = accepted(readZip(buildZip([{ name: 'd/' }, { name: 'd/a', data: 'aaaaaaaaaa', method: 8 }])));
    const [dir, file] = archive.entries;
    assert.deepEqual({ ...dir, bytes: [...dir!.bytes] }, {
      name: 'd/', directory: true, method: 'stored', size: 0, compressedSize: 0, crc32: 0, bytes: [],
    });
    assert.equal(file!.directory, false);
    assert.equal(file!.method, 'deflate');
    assert.equal(file!.size, 10);
    assert.equal(file!.compressedSize, deflateRawSync('aaaaaaaaaa').length);
    assert.equal(file!.crc32, crc32('aaaaaaaaaa'));
  });

  it('returns copies that do not share memory with the input', () => {
    const zip = buildZip([{ name: 'a', data: 'abc' }]);
    const archive = accepted(readZip(zip));
    zip.fill(0);
    assert.equal(text(archive.entries[0]!.bytes), 'abc');
  });

  it('gives each entry an ArrayBuffer of exactly its own bytes, deflated or stored', () => {
    const archive = accepted(readZip(buildZip([{ name: 'a', data: 'hi', method: 8 }, { name: 'b', data: 'hi' }, { name: 'c', method: 8 }])));
    for (const entry of archive.entries) {
      assert.equal(entry.bytes.byteOffset, 0, entry.name);
      assert.equal(entry.bytes.buffer.byteLength, entry.bytes.length, entry.name);
    }
  });

  it('keeps memory to the extracted bytes for many small deflated entries', () => {
    const zip = buildZip(Array.from({ length: 200 }, (_, i) => ({ name: `f${i}`, data: 'x', method: 8 })));
    const archive = accepted(readZip(zip));
    assert.equal(archive.entries.reduce((sum, entry) => sum + entry.bytes.buffer.byteLength, 0), archive.totalBytes);
  });

  it('reads an archive from a subarray of a larger buffer', () => {
    const zip = buildZip([{ name: 'a', data: 'abc' }]);
    const padded = Buffer.concat([Buffer.alloc(7, 1), zip, Buffer.alloc(5, 1)]);
    assert.deepEqual(contents(accepted(readZip(padded.subarray(7, 7 + zip.length)))), [['a', 'abc']]);
  });

  it('accepts entries, sizes and totals exactly at the caps', () => {
    const zip = buildZip([{ name: 'a', data: '12345' }, { name: 'b', data: '123', method: 8 }]);
    accepted(readZip(zip, { maxEntries: 2, maxEntryBytes: 5, maxTotalBytes: 8 }));
  });
});

describe('readZip refuses', () => {
  const cases: { name: string; entries: TestZipEntry[]; options?: TestZipOptions; reason: ZipProblem }[] = [
    { name: 'an encrypted entry', entries: [{ name: 'a', data: '1', flags: 0x0801 }], reason: 'encrypted' },
    { name: 'strong encryption', entries: [{ name: 'a', data: '1', flags: 0x0841 }], reason: 'encrypted' },
    { name: 'an AES entry (method 99)', entries: [{ name: 'a', data: '1', method: 99 }], reason: 'encrypted' },
    { name: 'a masked central directory', entries: [{ name: 'a', data: '1', flags: 0x2800 }], reason: 'encrypted' },
    { name: 'encryption flagged only in the local header', entries: [{ name: 'a', data: '1', local: { flags: 0x0801 } }], reason: 'encrypted' },
    { name: 'bzip2 (method 12)', entries: [{ name: 'a', data: '1', method: 12 }], reason: 'unsupported-method' },
    { name: 'an absolute name', entries: [{ name: '/etc/passwd', data: 'x' }], reason: 'unsafe-name' },
    { name: 'a leading .. segment', entries: [{ name: '../evil', data: 'x' }], reason: 'unsafe-name' },
    { name: 'a .. segment inside', entries: [{ name: 'a/../../b', data: 'x' }], reason: 'unsafe-name' },
    { name: 'a trailing .. segment', entries: [{ name: 'a/../' }], reason: 'unsafe-name' },
    { name: 'a backslash', entries: [{ name: 'a\\..\\b', data: 'x' }], reason: 'unsafe-name' },
    { name: 'a NUL', entries: [{ name: 'a\0.txt', data: 'x' }], reason: 'unsafe-name' },
    { name: 'a control character', entries: [{ name: 'a\nb', data: 'x' }], reason: 'unsafe-name' },
    { name: 'a C1 control character', entries: [{ name: 'a\u009bb', data: 'x' }], reason: 'unsafe-name' },
    { name: 'a drive letter', entries: [{ name: 'C:/x', data: 'x' }], reason: 'unsafe-name' },
    { name: 'a relative drive letter', entries: [{ name: 'c:x', data: 'x' }], reason: 'unsafe-name' },
    { name: 'an empty segment', entries: [{ name: 'a//b', data: 'x' }], reason: 'unsafe-name' },
    { name: 'a . segment', entries: [{ name: 'a/./b', data: 'x' }], reason: 'unsafe-name' },
    { name: 'a leading . segment', entries: [{ name: './a', data: 'x' }], reason: 'unsafe-name' },
    { name: 'an empty name', entries: [{ name: '' }], reason: 'unsafe-name' },
    { name: 'a lone slash', entries: [{ name: '/' }], reason: 'unsafe-name' },
    { name: 'a name that is not UTF-8', entries: [{ name: Buffer.from([0x61, 0xff, 0x62]), data: 'x' }], reason: 'bad-name' },
    { name: 'exact duplicate names', entries: [{ name: 'a', data: '1' }, { name: 'a', data: '2' }], reason: 'duplicate-name' },
    { name: 'names that differ only in case', entries: [{ name: 'README', data: '1' }, { name: 'readme', data: '2' }], reason: 'duplicate-name' },
    {
      name: 'names that differ only in Unicode normalisation',
      entries: [{ name: 'caf\u00e9', data: '1' }, { name: 'cafe\u0301', data: '2' }],
      reason: 'duplicate-name',
    },
    { name: 'a file and a directory of the same name', entries: [{ name: 'a', data: '1' }, { name: 'a/' }], reason: 'duplicate-name' },
    { name: 'duplicate directories', entries: [{ name: 'a/' }, { name: 'a/' }], reason: 'duplicate-name' },
    { name: 'an entry under a file', entries: [{ name: 'a', data: '1' }, { name: 'a/b', data: '2' }], reason: 'path-conflict' },
    { name: 'a file over earlier entries', entries: [{ name: 'a/b/c', data: '1' }, { name: 'A/B', data: '2' }], reason: 'path-conflict' },
    { name: 'a symlink', entries: [{ name: 'link', data: '/etc/passwd', mode: 0o120777 }], reason: 'symlink' },
    { name: 'a symlink from macOS', entries: [{ name: 'link', data: '/etc', mode: 0o120755, madeBy: 0x1314 }], reason: 'symlink' },
    { name: 'a FIFO', entries: [{ name: 'fifo', mode: 0o010644 }], reason: 'special-file' },
    { name: 'a device', entries: [{ name: 'dev', mode: 0o020644 }], reason: 'special-file' },
    { name: 'a directory mode on a file name', entries: [{ name: 'a', mode: 0o040755 }], reason: 'mode-mismatch' },
    { name: 'a file mode on a directory name', entries: [{ name: 'a/', mode: 0o100644 }], reason: 'mode-mismatch' },
    { name: 'a directory holding data', entries: [{ name: 'a/', data: 'x' }], reason: 'directory-with-data' },
    { name: 'a different local name', entries: [{ name: 'a.txt', data: '1', local: { name: 'b.txt' } }], reason: 'header-mismatch' },
    { name: 'a different local method', entries: [{ name: 'a', data: '1', local: { method: 8 } }], reason: 'header-mismatch' },
    { name: 'a different local CRC', entries: [{ name: 'a', data: '1', local: { crc: 1 } }], reason: 'header-mismatch' },
    { name: 'a different local size', entries: [{ name: 'a', data: 'abc', method: 8, local: { size: 2 } }], reason: 'header-mismatch' },
    {
      name: 'a different local compressed size',
      entries: [{ name: 'a', data: 'abc', method: 8, local: { compressedSize: 1 } }],
      reason: 'header-mismatch',
    },
    {
      name: 'a data descriptor flagged only in the local header',
      entries: [{ name: 'a', data: '1', local: { flags: 0x0808, crc: 0, size: 0, compressedSize: 0 } }],
      reason: 'header-mismatch',
    },
    {
      name: 'non-zero local values that differ with a data descriptor',
      entries: [{ name: 'a', data: '1', descriptor: {}, local: { crc: 7 } }],
      reason: 'header-mismatch',
    },
    { name: 'a local header offset past the end', entries: [{ name: 'a', data: '1', centralOnlyAt: 1_000_000 }], reason: 'header-mismatch' },
    { name: 'a local header offset at no header', entries: [{ name: 'a', data: '1' }, { name: 'b', centralOnlyAt: 3 }], reason: 'header-mismatch' },
    { name: 'a data descriptor with the wrong CRC', entries: [{ name: 'a', data: 'x', descriptor: { crc: 5 } }], reason: 'bad-data-descriptor' },
    { name: 'a CRC mismatch', entries: [{ name: 'a', data: 'hello', crc: 0x12345678 }], reason: 'crc-mismatch' },
    { name: 'a CRC mismatch in deflate data', entries: [{ name: 'a', data: 'hello', method: 8, crc: 1 }], reason: 'crc-mismatch' },
    { name: 'a stored entry whose sizes differ', entries: [{ name: 'a', data: 'abc', size: 4 }], reason: 'size-mismatch' },
    { name: 'deflate data short of its declared size', entries: [{ name: 'a', data: 'abc', method: 8, size: 4 }], reason: 'size-mismatch' },
    { name: 'deflate data past its declared size', entries: [{ name: 'a', data: 'abcd', method: 8, size: 3 }], reason: 'size-mismatch' },
    { name: 'corrupt deflate data', entries: [{ name: 'a', method: 8, raw: Buffer.from([0xff, 0xff, 0xff]), size: 3 }], reason: 'bad-data' },
    {
      name: 'truncated deflate data',
      entries: [{ name: 'a', method: 8, raw: deflateRawSync(Buffer.alloc(1000, 7)).subarray(0, 4), size: 1000 }],
      reason: 'bad-data',
    },
    { name: 'a second disk', entries: [{ name: 'a', data: '1' }], options: { end: { disk: 1 } }, reason: 'multi-disk' },
    { name: 'entries on other disks', entries: [{ name: 'a', data: '1' }], options: { end: { entriesOnDisk: 0 } }, reason: 'multi-disk' },
    { name: 'an entry starting on another disk', entries: [{ name: 'a', data: '1', diskStart: 1 }], reason: 'multi-disk' },
    { name: 'a ZIP64 second disk', entries: [{ name: 'a', data: '1' }], options: { zip64: true, end: { disk: 2 } }, reason: 'multi-disk' },
    { name: 'more entries declared than present', entries: [{ name: 'a', data: '1' }], options: { end: { entries: 2 } }, reason: 'bad-central-directory' },
    { name: 'fewer entries declared than present', entries: [{ name: 'a' }, { name: 'b' }], options: { end: { entries: 1 } }, reason: 'bad-central-directory' },
    { name: 'a central directory size too small', entries: [{ name: 'a', data: '1' }], options: { end: { centralSize: 40 } }, reason: 'bad-central-directory' },
    { name: 'a central directory size too large', entries: [{ name: 'a', data: '1' }], options: { end: { centralSize: 500 } }, reason: 'truncated' },
    { name: 'a central directory offset past the end', entries: [{ name: 'a', data: '1' }], options: { end: { centralOffset: 9_999 } }, reason: 'truncated' },
    { name: 'a central directory offset at no record', entries: [{ name: 'a', data: '1' }], options: { end: { centralOffset: 0 } }, reason: 'bad-central-directory' },
    { name: 'a ZIP64 central directory offset past the end', entries: [{ name: 'a' }], options: { zip64: true, end: { centralOffset: 2 ** 60 } }, reason: 'truncated' },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const error = refused(readZip(buildZip(c.entries, c.options)), 'INVALID_INPUT');
      assert.equal(error.details.reason, c.reason, error.message);
    });
  }

  it('names the entry by index and clipped name, never quoting the name in the message', () => {
    const name = `${'x'.repeat(300)}/../secret`;
    const error = refused(readZip(buildZip([{ name: 'ok', data: '1' }, { name, data: '2' }])), 'INVALID_INPUT');
    assert.equal(error.details.entry, 1);
    assert.equal(error.details.name, name.slice(0, 200));
    assert.equal(error.details.problem, '.. segment');
    assert.doesNotMatch(error.message, /xxx|secret/);
  });

  it('overlapping entries (one entry stored inside another)', () => {
    const inner: TestZipEntry = { name: 'b', data: 'inner' };
    const outer: TestZipEntry = { name: 'a', data: localRecord(inner) };
    const zip = buildZip([outer, { ...inner, centralOnlyAt: dataOffset(outer) }]);
    const error = refused(readZip(zip), 'INVALID_INPUT');
    assert.equal(error.details.reason, 'overlapping-entries');
  });

  it('two central records sharing one local header', () => {
    const zip = buildZip([{ name: 'a', data: '1' }, { name: 'b', data: '1', centralOnlyAt: 0 }]);
    assert.equal(refused(readZip(zip), 'INVALID_INPUT').details.reason, 'header-mismatch');
  });

  it('a forged end record inside the comment that also ends the archive', () => {
    const forged = Buffer.concat([Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(16), Buffer.from([0, 0])]);
    const error = refused(readZip(buildZip([{ name: 'a', data: '1' }], { comment: forged })), 'INVALID_INPUT');
    assert.equal(error.details.reason, 'ambiguous-end-record');
  });

  it('an end record further back than the longest comment', () => {
    const zip = Buffer.from(buildZip([{ name: 'a', data: '1' }], { comment: 'c'.repeat(0xffff) }));
    const error = refused(readZip(Buffer.concat([zip, Buffer.from('!')])), 'INVALID_INPUT');
    assert.equal(error.details.reason, 'missing-end-record');
  });

  it('ZIP64 markers with no ZIP64 locator', () => {
    const zip = Buffer.from(buildZip([{ name: 'a', data: '1' }]));
    zip.writeUInt16LE(0xffff, zip.length - 12);
    assert.equal(refused(readZip(zip), 'INVALID_INPUT').details.reason, 'bad-zip64');
  });

  it('a ZIP64 locator pointing at no ZIP64 record', () => {
    const zip = Buffer.from(buildZip([{ name: 'a', data: '1' }], { zip64: true }));
    zip.writeBigUInt64LE(0n, zip.length - 22 - 20 + 8);
    assert.equal(refused(readZip(zip), 'INVALID_INPUT').details.reason, 'bad-zip64');
  });

  it('ZIP64-marked entry sizes with no ZIP64 extra field', () => {
    const zip = Buffer.from(buildZip([{ name: 'a', data: '1' }]));
    const central = zip.indexOf(Buffer.from('PK\x01\x02', 'latin1'));
    zip.writeUInt32LE(0xffffffff, central + 24);
    assert.equal(refused(readZip(zip), 'INVALID_INPUT').details.reason, 'bad-zip64');
  });

  for (const [name, bytes] of [
    ['empty input', new Uint8Array(0)],
    ['text that is not a zip', Buffer.from('just some text, not an archive at all')],
    ['a lone local header', localRecord({ name: 'a', data: '1' })],
  ] as const) {
    it(name, () => {
      assert.equal(refused(readZip(bytes), 'INVALID_INPUT').details.reason, 'missing-end-record');
    });
  }
});

describe('readZip limits', () => {
  it('stops a zip bomb (a high compression ratio) with maxTotalBytes before inflating anything', () => {
    const mib = Buffer.alloc(1024 * 1024);
    const zip = buildZip(Array.from({ length: 8 }, (_, i) => ({ name: `zeros-${i}`, data: mib, method: 8 })));
    assert.ok((8 * mib.length) / zip.length > 500, `ratio ${(8 * mib.length) / zip.length}`);
    const error = refused(readZip(zip, { maxEntryBytes: mib.length, maxTotalBytes: 4 * mib.length }), 'BUDGET_EXCEEDED');
    assert.equal(error.details.limit, 'maxTotalBytes');
    assert.equal(error.details.max, 4 * mib.length);
    assert.equal(error.details.entry, 4);
  });

  it('stops a zip bomb that understates its size at the declared size', () => {
    const zip = buildZip([{ name: 'bomb', method: 8, data: Buffer.alloc(16 * 1024 * 1024), size: 100 }]);
    const error = refused(readZip(zip), 'INVALID_INPUT');
    assert.equal(error.details.reason, 'size-mismatch');
  });

  it('says "more" when an empty entry inflates to one byte', () => {
    const zip = buildZip([{ name: 'a', method: 8, raw: deflateRawSync('x'), size: 0, crc: 0 }]);
    const error = refused(readZip(zip), 'INVALID_INPUT');
    assert.equal(error.details.reason, 'size-mismatch');
    assert.match(error.message, /inflates to more bytes than its declared size/);
  });

  it('says "fewer" when deflate data stops short of its declared size', () => {
    const error = refused(readZip(buildZip([{ name: 'a', data: 'abc', method: 8, size: 4 }])), 'INVALID_INPUT');
    assert.match(error.message, /inflates to fewer bytes than its declared size/);
  });

  it('refuses more entries than maxEntries before reading any', () => {
    const zip = buildZip([{ name: 'a' }, { name: 'b' }, { name: 'c' }]);
    const error = refused(readZip(zip, { maxEntries: 2 }), 'BUDGET_EXCEEDED');
    assert.deepEqual(error.details, { limit: 'maxEntries', value: 3, max: 2 });
  });

  it('refuses a ZIP64 entry count past maxEntries', () => {
    const error = refused(readZip(buildZip([{ name: 'a' }], { zip64: true, end: { entries: 2 ** 40 } })), 'BUDGET_EXCEEDED');
    assert.equal(error.details.limit, 'maxEntries');
  });

  it('refuses an entry larger than maxEntryBytes', () => {
    const error = refused(readZip(buildZip([{ name: 'big', data: 'x'.repeat(11) }]), { maxEntryBytes: 10 }), 'BUDGET_EXCEEDED');
    assert.deepEqual(error.details, { limit: 'maxEntryBytes', value: 11, max: 10, entry: 0, name: 'big' });
  });

  it('refuses a ZIP64 entry size past maxEntryBytes', () => {
    const zip = buildZip([{ name: 'a', data: '1', method: 8, zip64: true, size: 2 ** 56 }], { zip64: true });
    const error = refused(readZip(zip), 'BUDGET_EXCEEDED');
    assert.equal(error.details.limit, 'maxEntryBytes');
  });

  it('uses the default limits when none are given', () => {
    const zip = buildZip([{ name: 'a', method: 8, data: Buffer.alloc(DEFAULT_ZIP_LIMITS.maxEntryBytes + 1) }]);
    assert.equal(refused(readZip(zip), 'BUDGET_EXCEEDED').details.limit, 'maxEntryBytes');
  });

  it('refuses every non-empty archive with maxEntries 0', () => {
    accepted(readZip(buildZip([]), { maxEntries: 0 }));
    refused(readZip(buildZip([{ name: 'a' }]), { maxEntries: 0 }), 'BUDGET_EXCEEDED');
  });

  for (const limits of [{ maxEntries: -1 }, { maxEntryBytes: 1.5 }, { maxTotalBytes: Number.NaN }, { maxEntries: Infinity }] as ZipLimits[]) {
    it(`throws a RangeError for ${JSON.stringify(limits)}`, () => {
      assert.throws(() => readZip(buildZip([]), limits), RangeError);
    });
  }

  it('throws a TypeError when bytes is not a Uint8Array', () => {
    assert.throws(() => readZip('PK' as unknown as Uint8Array), TypeError);
    assert.throws(() => readZip(new ArrayBuffer(22) as unknown as Uint8Array), TypeError);
  });
});

describe('readZip on damaged archives', () => {
  const zip = Buffer.from(
    buildZip(
      [
        { name: 'dir/' },
        { name: 'dir/a.txt', data: 'alpha '.repeat(20), method: 8 },
        { name: 'b.txt', data: 'bravo', descriptor: {} },
      ],
      { comment: 'note' },
    ),
  );

  it('refuses the archive truncated at every length', () => {
    for (let length = 0; length < zip.length; length += 1) {
      const result = readZip(zip.subarray(0, length));
      assert.ok(!result.ok, `length ${length} was accepted`);
      assert.equal(result.error.code, 'INVALID_INPUT', `length ${length}`);
    }
  });

  it('refuses the archive with bytes cut from the middle', () => {
    const cut = Buffer.concat([zip.subarray(0, 40), zip.subarray(60)]);
    refused(readZip(cut), 'INVALID_INPUT');
  });

  it('never throws on any single damaged byte', () => {
    for (let at = 0; at < zip.length; at += 1) {
      for (const change of [(b: number) => b ^ 0x01, (b: number) => b ^ 0x80, () => 0xff, () => 0]) {
        const damaged = Buffer.from(zip);
        damaged[at] = change(damaged[at]!);
        const result = readZip(damaged);
        if (!result.ok) assert.ok(['INVALID_INPUT', 'BUDGET_EXCEEDED'].includes(result.error.code));
      }
    }
  });
});
