import { crc32, inflateRawSync } from 'node:zlib';
import { ForgeError } from '../util/errors.ts';
import { err, ok, type Err, type Result } from '../util/result.ts';

/**
 * Caps for reading one archive. Each is a non-negative integer; a cap that is left out
 * takes its value from {@link DEFAULT_ZIP_LIMITS}.
 */
export interface ZipLimits {
  /** Most entries, directories included. */
  readonly maxEntries?: number;
  /** Most bytes one entry may hold once extracted. */
  readonly maxEntryBytes?: number;
  /** Most bytes all entries may hold together once extracted. */
  readonly maxTotalBytes?: number;
}

/** The caps used for any field a {@link ZipLimits} leaves out. */
export const DEFAULT_ZIP_LIMITS: Readonly<Required<ZipLimits>> = Object.freeze({
  maxEntries: 1_000,
  maxEntryBytes: 16 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
});

/** One extracted entry. */
export interface ZipEntry {
  /** The entry's path inside the archive, `/`-separated; directory names end with `/`. */
  readonly name: string;
  /** True for a directory entry (its name ends with `/`); its `bytes` are empty. */
  readonly directory: boolean;
  /** How the entry was stored in the archive. */
  readonly method: 'stored' | 'deflate';
  /** Extracted size in bytes. */
  readonly size: number;
  /** Size in bytes inside the archive. */
  readonly compressedSize: number;
  /** The CRC-32 of the extracted bytes, checked against the archive. */
  readonly crc32: number;
  /** The extracted bytes, in an `ArrayBuffer` of exactly their length that nothing else shares. */
  readonly bytes: Uint8Array;
}

/** A whole archive read by {@link readZip}. */
export interface ZipArchive {
  /** Entries in central directory order. */
  readonly entries: readonly ZipEntry[];
  /** Extracted bytes of all entries together. */
  readonly totalBytes: number;
}

/** Why an archive was refused with `INVALID_INPUT`, as `details.reason`. */
export type ZipProblem =
  | 'missing-end-record'
  | 'ambiguous-end-record'
  | 'multi-disk'
  | 'bad-zip64'
  | 'truncated'
  | 'bad-central-directory'
  | 'encrypted'
  | 'unsupported-method'
  | 'bad-name'
  | 'unsafe-name'
  | 'duplicate-name'
  | 'path-conflict'
  | 'symlink'
  | 'special-file'
  | 'mode-mismatch'
  | 'directory-with-data'
  | 'header-mismatch'
  | 'bad-data-descriptor'
  | 'overlapping-entries'
  | 'size-mismatch'
  | 'bad-data'
  | 'crc-mismatch';

const EOCD_SIG = 0x06054b50;
const EOCD_SIZE = 22;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_LOCATOR_SIZE = 20;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_EOCD_SIZE = 56;
const CENTRAL_SIG = 0x02014b50;
const CENTRAL_SIZE = 46;
const LOCAL_SIG = 0x04034b50;
const LOCAL_SIZE = 30;
const DESCRIPTOR_SIG = 0x08074b50;
const ZIP64_EXTRA_ID = 0x0001;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
/** Bit 0 (encrypted), bit 6 (strong encryption), bit 13 (masked central directory). */
const ENCRYPTION_FLAGS = 0x0001 | 0x0040 | 0x2000;
const DESCRIPTOR_FLAG = 0x0008;
const AES_METHOD = 99;
const METHODS: Readonly<Record<number, ZipEntry['method']>> = { 0: 'stored', 8: 'deflate' };
/** Hosts whose external attributes hold a Unix mode in the high 16 bits: Unix and macOS. */
const UNIX_HOSTS = new Set([3, 19]);
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const MAX_DETAIL_NAME = 200;

/** Where the central directory is, from the end of central directory record. */
interface EndRecord {
  readonly disk: number;
  readonly centralDisk: number;
  readonly entriesOnDisk: number;
  readonly entries: number;
  readonly centralSize: number;
  readonly centralOffset: number;
  /** Offset of the (ZIP64) end record; the central directory must end before it. */
  readonly recordStart: number;
}

/** One central directory entry after its checks. */
interface CentralEntry {
  readonly index: number;
  readonly name: string;
  readonly nameBytes: Uint8Array;
  readonly directory: boolean;
  readonly methodCode: number;
  readonly flags: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly localOffset: number;
}

/** Where an entry's data starts and where its local record (data descriptor included) ends. */
interface LocalSpan {
  readonly start: number;
  readonly dataStart: number;
  readonly end: number;
  readonly index: number;
}

/**
 * Lists and extracts the entries of a zip archive held in memory. Nothing is written
 * to disk. The central directory is the source of truth: every entry's local header
 * must agree with it, entries may not overlap each other or the central directory, and
 * each entry's size and CRC-32 are checked after extraction.
 *
 * Supports stored and deflate entries, data descriptors and ZIP64 records. Entry names
 * are read as UTF-8 whatever the UTF-8 flag says (legacy CP437 names that are not valid
 * UTF-8 are refused) and must be safe relative paths: not empty or absolute, no drive
 * letter, backslash, NUL or other control character, no `..`, `.` or empty segment.
 * Two names that are equal after Unicode NFC and lower-casing are duplicates, and no
 * entry may lie under a file entry, so names cannot collide on a case-insensitive or
 * normalizing file system. Windows-only aliases are not refused: a segment ending in
 * `.` or a space (`a.` is `a`), a `:` other than a leading drive letter (`x/a:b` is an
 * NTFS stream of `x/a`) and device names such as `CON`; check names before writing them
 * to a Windows file system.
 *
 * Refused with `INVALID_INPUT` and `details.reason` (a {@link ZipProblem}), plus
 * `details.entry` (the central directory index) and a clipped `details.name` when one
 * entry is at fault; messages never quote a name. Caps are checked on the declared
 * sizes before anything is inflated, and inflation stops at the declared size, so a
 * zip bomb costs at most the caps: a cap passed is `BUDGET_EXCEEDED` with
 * `details.limit`. A `bytes` that is not a `Uint8Array` throws a `TypeError`, and
 * invalid limits throw a `RangeError` naming the value.
 */
export function readZip(bytes: Uint8Array, limits: ZipLimits = {}): Result<ZipArchive, ForgeError> {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('readZip: bytes must be a Uint8Array');
  const caps = checkLimits(limits);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = readEndRecord(view);
  if (!end.ok) return end;
  const central = readCentralDirectory(view, bytes, end.value, caps);
  if (!central.ok) return central;
  const names = checkNameSet(central.value);
  if (!names.ok) return names;
  const spans: LocalSpan[] = [];
  for (const entry of central.value) {
    const span = readLocalRecord(view, bytes, entry);
    if (!span.ok) return span;
    spans.push(span.value);
  }
  const layout = checkLayout(spans, end.value.centralOffset);
  if (!layout.ok) return layout;
  const entries: ZipEntry[] = [];
  let totalBytes = 0;
  for (const [i, entry] of central.value.entries()) {
    const data = extract(bytes, entry, spans[i]!.dataStart);
    if (!data.ok) return data;
    totalBytes += data.value.length;
    entries.push({
      name: entry.name,
      directory: entry.directory,
      method: METHODS[entry.methodCode]!,
      size: entry.size,
      compressedSize: entry.compressedSize,
      crc32: entry.crc,
      bytes: data.value,
    });
  }
  return ok({ entries, totalBytes });
}

function checkLimits(limits: ZipLimits): Readonly<Required<ZipLimits>> {
  const caps = { ...DEFAULT_ZIP_LIMITS };
  for (const name of ['maxEntries', 'maxEntryBytes', 'maxTotalBytes'] as const) {
    const value = limits[name];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`readZip: ${name} must be a non-negative integer, got ${String(value)}`);
    }
    caps[name] = value;
  }
  return caps;
}

// ---- End of central directory ----

/** Finds the end record and, when it is marked as ZIP64, reads the ZIP64 record it points to. */
function readEndRecord(view: DataView): Result<EndRecord, ForgeError> {
  const at = findEndRecord(view);
  if (!at.ok) return at;
  const o = at.value;
  const disk = view.getUint16(o + 4, true);
  const centralDisk = view.getUint16(o + 6, true);
  const entriesOnDisk = view.getUint16(o + 8, true);
  const entries = view.getUint16(o + 10, true);
  const centralSize = view.getUint32(o + 12, true);
  const centralOffset = view.getUint32(o + 16, true);
  const marked = [disk, centralDisk, entriesOnDisk, entries].includes(MAX16) || [centralSize, centralOffset].includes(MAX32);
  const record = marked
    ? readZip64EndRecord(view, o)
    : ok({ disk, centralDisk, entriesOnDisk, entries, centralSize, centralOffset, recordStart: o });
  if (!record.ok) return record;
  const end = record.value;
  if (end.disk !== 0 || end.centralDisk !== 0 || end.entriesOnDisk !== end.entries) {
    return invalid('multi-disk', 'archives split over several disks are not supported');
  }
  if (!fits(view, end.centralOffset, end.centralSize) || end.centralOffset + end.centralSize > end.recordStart) {
    return invalid('truncated', 'the central directory lies outside the archive');
  }
  return ok(end);
}

/**
 * Scans back from the end for the end record, at most a full comment (65,535 bytes)
 * away. A candidate counts only when its comment runs exactly to the end of the input;
 * two such candidates (a forged record inside the comment) are refused as ambiguous.
 */
function findEndRecord(view: DataView): Result<number, ForgeError> {
  const last = view.byteLength - EOCD_SIZE;
  let found = -1;
  for (let at = last; at >= 0 && at >= last - MAX16; at -= 1) {
    if (view.getUint32(at, true) !== EOCD_SIG) continue;
    if (at + EOCD_SIZE + view.getUint16(at + 20, true) !== view.byteLength) continue;
    if (found !== -1) return invalid('ambiguous-end-record', 'more than one end of central directory record');
    found = at;
  }
  if (found === -1) return invalid('missing-end-record', 'not a zip archive, or truncated: no end of central directory record');
  return ok(found);
}

function readZip64EndRecord(view: DataView, eocd: number): Result<EndRecord, ForgeError> {
  const locator = eocd - ZIP64_LOCATOR_SIZE;
  if (locator < 0 || view.getUint32(locator, true) !== ZIP64_LOCATOR_SIG) {
    return invalid('bad-zip64', 'the ZIP64 end of central directory locator is missing');
  }
  if (view.getUint32(locator + 4, true) !== 0 || view.getUint32(locator + 16, true) > 1) {
    return invalid('multi-disk', 'archives split over several disks are not supported');
  }
  const at = readUint64(view, locator + 8);
  if (!fits(view, at, ZIP64_EOCD_SIZE) || at + ZIP64_EOCD_SIZE > locator || view.getUint32(at, true) !== ZIP64_EOCD_SIG) {
    return invalid('bad-zip64', 'the ZIP64 end of central directory record is missing or out of place');
  }
  return ok({
    disk: view.getUint32(at + 16, true),
    centralDisk: view.getUint32(at + 20, true),
    entriesOnDisk: readUint64(view, at + 24),
    entries: readUint64(view, at + 32),
    centralSize: readUint64(view, at + 40),
    centralOffset: readUint64(view, at + 48),
    recordStart: at,
  });
}

// ---- Central directory ----

function readCentralDirectory(
  view: DataView,
  bytes: Uint8Array,
  end: EndRecord,
  caps: Readonly<Required<ZipLimits>>,
): Result<CentralEntry[], ForgeError> {
  if (end.entries > caps.maxEntries) {
    return overLimit('maxEntries', `the archive has ${String(end.entries)} entries, more than ${caps.maxEntries}`, end.entries, caps.maxEntries);
  }
  const centralEnd = end.centralOffset + end.centralSize;
  const entries: CentralEntry[] = [];
  let at = end.centralOffset;
  let declaredTotal = 0;
  for (let index = 0; index < end.entries; index += 1) {
    const read = readCentralEntry(view, bytes, at, centralEnd, index);
    if (!read.ok) return read;
    const entry = read.value.entry;
    if (entry.size > caps.maxEntryBytes) {
      return overLimit('maxEntryBytes', `zip entry ${index} holds ${String(entry.size)} bytes, more than ${caps.maxEntryBytes}`, entry.size, caps.maxEntryBytes, entry);
    }
    declaredTotal += entry.size;
    if (declaredTotal > caps.maxTotalBytes) {
      return overLimit('maxTotalBytes', `the entries hold more than ${caps.maxTotalBytes} bytes together`, declaredTotal, caps.maxTotalBytes, entry);
    }
    entries.push(entry);
    at = read.value.next;
  }
  if (at !== centralEnd) return invalid('bad-central-directory', 'the central directory size does not match its entries');
  return ok(entries);
}

/** Reads the central directory record at `at` and checks everything it says on its own. */
function readCentralEntry(
  view: DataView,
  bytes: Uint8Array,
  at: number,
  centralEnd: number,
  index: number,
): Result<{ entry: CentralEntry; next: number }, ForgeError> {
  if (at + CENTRAL_SIZE > centralEnd || view.getUint32(at, true) !== CENTRAL_SIG) {
    return invalid('bad-central-directory', `central directory entry ${index} is malformed`, { entry: index });
  }
  const nameLength = view.getUint16(at + 28, true);
  const extraLength = view.getUint16(at + 30, true);
  const next = at + CENTRAL_SIZE + nameLength + extraLength + view.getUint16(at + 32, true);
  if (next > centralEnd) return invalid('bad-central-directory', `central directory entry ${index} is malformed`, { entry: index });
  const nameBytes = bytes.subarray(at + CENTRAL_SIZE, at + CENTRAL_SIZE + nameLength);
  const extra = bytes.subarray(at + CENTRAL_SIZE + nameLength, at + CENTRAL_SIZE + nameLength + extraLength);
  const sizes = centralSizes(view, at, extra, index);
  if (!sizes.ok) return sizes;
  const name = decodeName(nameBytes, index);
  if (!name.ok) return name;
  const entry: CentralEntry = {
    index,
    name: name.value,
    nameBytes,
    directory: name.value.endsWith('/'),
    methodCode: view.getUint16(at + 10, true),
    flags: view.getUint16(at + 8, true),
    crc: view.getUint32(at + 16, true),
    ...sizes.value,
  };
  const checked = checkCentralEntry(entry, view.getUint16(at + 4, true), view.getUint32(at + 38, true));
  return checked.ok ? ok({ entry, next }) : checked;
}

/** The sizes and local header offset of a central record, taking marked fields from its ZIP64 extra field. */
function centralSizes(
  view: DataView,
  at: number,
  extra: Uint8Array,
  index: number,
): Result<{ size: number; compressedSize: number; localOffset: number }, ForgeError> {
  const fields = [view.getUint32(at + 24, true), view.getUint32(at + 20, true), view.getUint32(at + 42, true)];
  const disk = view.getUint16(at + 34, true);
  const values = zip64Values(extra, fields, disk === MAX16);
  if (values === undefined) return invalid('bad-zip64', `zip entry ${index} lacks the ZIP64 sizes it is marked with`, { entry: index });
  const [size, compressedSize, localOffset, diskStart] = values as [number, number, number, number | undefined];
  if ((diskStart ?? disk) !== 0) return invalid('multi-disk', 'archives split over several disks are not supported', { entry: index });
  return ok({ size, compressedSize, localOffset });
}

/**
 * Replaces each field equal to 0xFFFFFFFF with the next 8-byte value of the ZIP64 extra
 * field, in order, then reads the 4-byte disk number when `wantDisk`. Undefined when a
 * marked value is missing.
 */
function zip64Values(extra: Uint8Array, fields: readonly number[], wantDisk: boolean): readonly (number | undefined)[] | undefined {
  const marked = fields.some((field) => field === MAX32);
  if (!marked && !wantDisk) return fields;
  const data = findExtraField(extra, ZIP64_EXTRA_ID);
  if (data === undefined) return undefined;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 0;
  const values: (number | undefined)[] = [];
  for (const field of fields) {
    if (field !== MAX32) {
      values.push(field);
      continue;
    }
    if (at + 8 > data.length) return undefined;
    values.push(readUint64(view, at));
    at += 8;
  }
  if (wantDisk) {
    if (at + 4 > data.length) return undefined;
    values.push(view.getUint32(at, true));
  }
  return values;
}

/** The body of the first extra field with this header ID; undefined when absent or the fields are malformed. */
function findExtraField(extra: Uint8Array, id: number): Uint8Array | undefined {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  for (let at = 0; at + 4 <= extra.length; ) {
    const size = view.getUint16(at + 2, true);
    if (at + 4 + size > extra.length) return undefined;
    if (view.getUint16(at, true) === id) return extra.subarray(at + 4, at + 4 + size);
    at += 4 + size;
  }
  return undefined;
}

function decodeName(nameBytes: Uint8Array, index: number): Result<string, ForgeError> {
  let name: string;
  try {
    name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(nameBytes);
  } catch {
    return invalid('bad-name', `zip entry ${index} has a name that is not valid UTF-8`, { entry: index });
  }
  const problem = nameProblem(name);
  if (problem !== undefined) {
    return invalid('unsafe-name', `zip entry ${index} has an unsafe name (${problem})`, { ...where({ index, name }), problem });
  }
  return ok(name);
}

/** Why a name is not a safe relative path, or undefined when it is one. */
function nameProblem(name: string): string | undefined {
  if (name === '') return 'empty';
  if (name.includes('\0')) return 'NUL';
  if (/[\u0001-\u001f\u007f-\u009f]/u.test(name)) return 'control character';
  if (name.includes('\\')) return 'backslash';
  if (name.startsWith('/')) return 'absolute';
  if (/^[A-Za-z]:/u.test(name)) return 'drive letter';
  for (const segment of (name.endsWith('/') ? name.slice(0, -1) : name).split('/')) {
    if (segment === '..') return '.. segment';
    if (segment === '.') return '. segment';
    if (segment === '') return 'empty segment';
  }
  return undefined;
}

/** Encryption, method, file type and directory checks on one central record. */
function checkCentralEntry(entry: CentralEntry, madeBy: number, externalAttrs: number): Result<void, ForgeError> {
  const at = where(entry);
  if ((entry.flags & ENCRYPTION_FLAGS) !== 0 || entry.methodCode === AES_METHOD) {
    return invalid('encrypted', `zip entry ${entry.index} is encrypted`, at);
  }
  if (METHODS[entry.methodCode] === undefined) {
    return invalid('unsupported-method', `zip entry ${entry.index} uses compression method ${entry.methodCode}`, { ...at, method: entry.methodCode });
  }
  if (entry.methodCode === 0 && entry.compressedSize !== entry.size) {
    return invalid('size-mismatch', `stored zip entry ${entry.index} has different sizes in and out of the archive`, at);
  }
  const typeProblem = unixTypeProblem(madeBy, externalAttrs, entry.directory);
  if (typeProblem !== undefined) return invalid(typeProblem, `zip entry ${entry.index} is not a plain file or directory (${typeProblem})`, at);
  if (entry.directory && entry.size !== 0) {
    return invalid('directory-with-data', `zip directory entry ${entry.index} holds data`, at);
  }
  return ok(undefined);
}

/** Checks the Unix file type in the external attributes, when the archive was made on Unix. */
function unixTypeProblem(madeBy: number, externalAttrs: number, directory: boolean): ZipProblem | undefined {
  if (!UNIX_HOSTS.has(madeBy >>> 8)) return undefined;
  const type = (externalAttrs >>> 16) & S_IFMT;
  if (type === 0) return undefined;
  if (type === S_IFLNK) return 'symlink';
  if (type === S_IFDIR) return directory ? undefined : 'mode-mismatch';
  if (type === S_IFREG) return directory ? 'mode-mismatch' : undefined;
  return 'special-file';
}

/** A trie node over lower-cased NFC name segments. */
interface NameNode {
  claimedBy: number | undefined;
  file: boolean;
  readonly children: Map<string, NameNode>;
}

/**
 * Refuses duplicate names (after NFC and lower-casing, with a trailing `/` ignored, so
 * `a` and `a/` collide) and entries under a file entry, such as `a` and `a/b`. Linear
 * in the total length of the names.
 */
function checkNameSet(entries: readonly CentralEntry[]): Result<void, ForgeError> {
  const root: NameNode = { claimedBy: undefined, file: false, children: new Map() };
  for (const entry of entries) {
    const key = entry.name.replace(/\/$/u, '').normalize('NFC').toLowerCase();
    let node = root;
    for (const segment of key.split('/')) {
      if (node.file) return invalid('path-conflict', `zip entry ${entry.index} lies under file entry ${node.claimedBy!}`, where(entry));
      let child = node.children.get(segment);
      if (child === undefined) {
        child = { claimedBy: undefined, file: false, children: new Map() };
        node.children.set(segment, child);
      }
      node = child;
    }
    if (node.claimedBy !== undefined) {
      return invalid('duplicate-name', `zip entries ${node.claimedBy} and ${entry.index} have the same name`, where(entry));
    }
    if (!entry.directory && node.children.size > 0) {
      return invalid('path-conflict', `zip file entry ${entry.index} has entries under it`, where(entry));
    }
    node.claimedBy = entry.index;
    node.file = !entry.directory;
  }
  return ok(undefined);
}

// ---- Local headers and layout ----

/** Checks the local header (and data descriptor) of an entry against its central record. */
function readLocalRecord(view: DataView, bytes: Uint8Array, entry: CentralEntry): Result<LocalSpan, ForgeError> {
  const at = entry.localOffset;
  const here = where(entry);
  if (!fits(view, at, LOCAL_SIZE) || view.getUint32(at, true) !== LOCAL_SIG) {
    return invalid('header-mismatch', `zip entry ${entry.index} has no local header at its offset`, here);
  }
  const flags = view.getUint16(at + 6, true);
  const nameLength = view.getUint16(at + 26, true);
  const extraStart = at + LOCAL_SIZE + nameLength;
  const dataStart = extraStart + view.getUint16(at + 28, true);
  if (!fits(view, at, dataStart - at + entry.compressedSize)) {
    return invalid('truncated', `zip entry ${entry.index} runs past the end of the archive`, here);
  }
  if ((flags & ENCRYPTION_FLAGS) !== 0) return invalid('encrypted', `zip entry ${entry.index} is encrypted`, here);
  const descriptor = (entry.flags & DESCRIPTOR_FLAG) !== 0;
  const agrees =
    (flags & DESCRIPTOR_FLAG) === (entry.flags & DESCRIPTOR_FLAG) &&
    view.getUint16(at + 8, true) === entry.methodCode &&
    sameBytes(bytes.subarray(at + LOCAL_SIZE, extraStart), entry.nameBytes) &&
    localSizesAgree(view, at, bytes.subarray(extraStart, dataStart), entry, descriptor);
  if (!agrees) return invalid('header-mismatch', `zip entry ${entry.index}: the local header disagrees with the central directory`, here);
  const dataEnd = dataStart + entry.compressedSize;
  const end = descriptor ? descriptorEnd(view, dataEnd, entry) : dataEnd;
  if (end === undefined) {
    return invalid('bad-data-descriptor', `zip entry ${entry.index}: the data descriptor is missing or disagrees with the central directory`, here);
  }
  return ok({ start: at, dataStart, end, index: entry.index });
}

/**
 * The local CRC and sizes must equal the central ones. With a data descriptor (bit 3)
 * they are usually zero, so zero is accepted too and the descriptor is checked instead.
 */
function localSizesAgree(view: DataView, at: number, extra: Uint8Array, entry: CentralEntry, descriptor: boolean): boolean {
  const values = zip64Values(extra, [view.getUint32(at + 22, true), view.getUint32(at + 18, true)], false);
  if (values === undefined) return false;
  const local = [view.getUint32(at + 14, true), values[1], values[0]];
  const central = [entry.crc, entry.compressedSize, entry.size];
  return local.every((value, i) => value === central[i] || (descriptor && value === 0));
}

/**
 * The end of the data descriptor after the data, which must repeat the central CRC and
 * sizes. Its signature is optional and its sizes are 4 or 8 bytes wide (ZIP64).
 */
function descriptorEnd(view: DataView, at: number, entry: CentralEntry): number | undefined {
  for (const signed of [true, false]) {
    for (const width of [4, 8]) {
      const start = signed ? at + 4 : at;
      const end = start + 4 + 2 * width;
      if (!fits(view, at, end - at) || (signed && view.getUint32(at, true) !== DESCRIPTOR_SIG)) continue;
      const read = (offset: number): number => (width === 8 ? readUint64(view, offset) : view.getUint32(offset, true));
      if (view.getUint32(start, true) === entry.crc && read(start + 4) === entry.compressedSize && read(start + 4 + width) === entry.size) {
        return end;
      }
    }
  }
  return undefined;
}

/** Refuses entries that share bytes with each other or reach into the central directory. */
function checkLayout(spans: readonly LocalSpan[], centralOffset: number): Result<void, ForgeError> {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  for (const [i, span] of sorted.entries()) {
    const previous = sorted[i - 1];
    const overlaps = (previous !== undefined && span.start < previous.end) || span.end > centralOffset;
    if (overlaps) return invalid('overlapping-entries', `zip entry ${span.index} overlaps another entry or the central directory`, { entry: span.index });
  }
  return ok(undefined);
}

// ---- Extraction ----

/** Copies or inflates an entry's data, stopping at its declared size, and checks size and CRC. */
function extract(bytes: Uint8Array, entry: CentralEntry, dataStart: number): Result<Uint8Array, ForgeError> {
  const raw = bytes.subarray(dataStart, dataStart + entry.compressedSize);
  let data: Uint8Array;
  if (entry.methodCode === 0) {
    data = new Uint8Array(raw);
  } else {
    try {
      const out = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) });
      // Small output is a slice of zlib's 16 KiB `allocUnsafe` chunk: copy it, so an entry
      // keeps only its own bytes alive and its `buffer` holds no stale memory.
      data = out.byteLength === out.buffer.byteLength ? new Uint8Array(out.buffer) : new Uint8Array(out);
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') {
        return invalid('size-mismatch', `zip entry ${entry.index} inflates to more than its declared size`, where(entry));
      }
      return invalid('bad-data', `zip entry ${entry.index} has corrupt or truncated deflate data`, where(entry));
    }
  }
  if (data.length !== entry.size) {
    const way = data.length < entry.size ? 'fewer' : 'more';
    return invalid('size-mismatch', `zip entry ${entry.index} inflates to ${way} bytes than its declared size`, where(entry));
  }
  if (crc32(data) >>> 0 !== entry.crc) return invalid('crc-mismatch', `zip entry ${entry.index} fails its CRC-32 check`, where(entry));
  return ok(data);
}

// ---- Helpers ----

/** True when `length` bytes from `offset` lie inside the view; false for non-finite values. */
function fits(view: DataView, offset: number, length: number): boolean {
  return offset >= 0 && length >= 0 && offset + length <= view.byteLength;
}

/** A little-endian 64-bit value; `Infinity` past `Number.MAX_SAFE_INTEGER`, so it fails every bound. */
function readUint64(view: DataView, offset: number): number {
  const value = view.getBigUint64(offset, true);
  return value <= MAX_SAFE ? Number(value) : Number.POSITIVE_INFINITY;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** The entry index and clipped name for error details. */
function where(entry: { readonly index: number; readonly name: string }): Record<string, unknown> {
  return { entry: entry.index, name: entry.name.slice(0, MAX_DETAIL_NAME) };
}

function invalid(reason: ZipProblem, message: string, details: Record<string, unknown> = {}): Err<ForgeError> {
  return err(new ForgeError('INVALID_INPUT', `invalid zip archive: ${message}`, { details: { reason, ...details } }));
}

function overLimit(
  limit: keyof ZipLimits,
  message: string,
  value: number,
  max: number,
  entry?: CentralEntry,
): Err<ForgeError> {
  return err(
    new ForgeError('BUDGET_EXCEEDED', `zip archive refused: ${message}`, {
      details: { limit, value, max, ...(entry === undefined ? {} : where(entry)) },
    }),
  );
}
