/**
 * A small zip writer for tests. It writes well-formed archives by default, and every
 * field can be overridden to build the hostile archives the reader must refuse.
 */
import { Buffer } from 'node:buffer';
import { crc32, deflateRawSync } from 'node:zlib';

/** One entry to write. Only `name` is required. */
export interface TestZipEntry {
  /** The name as text (UTF-8) or raw bytes. */
  readonly name: string | Uint8Array;
  /** The uncompressed content. Defaults to empty. */
  readonly data?: string | Uint8Array;
  /** Compression method code: 0 stored (default), 8 deflate, anything else as given. */
  readonly method?: number;
  /** The bytes written to the archive, in place of `data` stored or deflated. */
  readonly raw?: Uint8Array;
  /** General purpose flags. Defaults to the UTF-8 flag (bit 11); bit 3 is added for a descriptor. */
  readonly flags?: number;
  /** "Version made by"; the high byte is the host (3 = Unix, the default; 0 = MS-DOS). */
  readonly madeBy?: number;
  /** Unix mode in the external attributes. Defaults to 0o100644, or 0o040755 for a name ending with `/`. */
  readonly mode?: number;
  /** Declared CRC-32, size and compressed size, in both headers. Default: the real ones. */
  readonly crc?: number;
  readonly size?: number;
  readonly compressedSize?: number;
  /** Write a data descriptor after the data (and set bit 3, with zeros in the local header). */
  readonly descriptor?: { readonly signature?: boolean; readonly wide?: boolean; readonly crc?: number };
  /** Put the sizes and local header offset in a ZIP64 extra field, with 0xFFFFFFFF in the headers. */
  readonly zip64?: boolean;
  /** Extra field bytes for the local header only. */
  readonly localExtra?: Uint8Array;
  /** Overrides in the local header only. */
  readonly local?: {
    readonly name?: string;
    readonly method?: number;
    readonly flags?: number;
    readonly crc?: number;
    readonly size?: number;
    readonly compressedSize?: number;
  };
  /** The central record's "disk number start". */
  readonly diskStart?: number;
  /** Write the central record with this local header offset instead of writing a local record. */
  readonly centralOnlyAt?: number;
}

/** Archive-level options. */
export interface TestZipOptions {
  /** The archive comment. */
  readonly comment?: string | Uint8Array;
  /** Write ZIP64 end records, with 0xFFFF and 0xFFFFFFFF markers in the classic end record. */
  readonly zip64?: boolean;
  /** Overrides in the end record (the ZIP64 one when `zip64` is set). */
  readonly end?: {
    readonly disk?: number;
    readonly entriesOnDisk?: number;
    readonly entries?: number;
    readonly centralSize?: number;
    readonly centralOffset?: number;
  };
}

const encoder = new TextEncoder();

/** Text as UTF-8 bytes; bytes unchanged. */
export function bytesOf(value: string | Uint8Array): Uint8Array {
  return typeof value === 'string' ? encoder.encode(value) : value;
}

function u16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value);
  return out;
}

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value >>> 0);
  return out;
}

function u64(value: number | bigint): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
}

interface Prepared {
  readonly name: Uint8Array;
  readonly stored: Uint8Array;
  readonly method: number;
  readonly flags: number;
  readonly crc: number;
  readonly size: number;
  readonly compressedSize: number;
}

function prepare(entry: TestZipEntry): Prepared {
  const data = bytesOf(entry.data ?? '');
  const method = entry.method ?? 0;
  const stored = entry.raw ?? (method === 8 ? deflateRawSync(data) : data);
  return {
    name: bytesOf(entry.name),
    stored,
    method,
    flags: (entry.flags ?? 0x0800) | (entry.descriptor ? 0x0008 : 0),
    crc: entry.crc ?? crc32(data),
    size: entry.size ?? data.length,
    compressedSize: entry.compressedSize ?? stored.length,
  };
}

/** The local header, data and data descriptor of one entry. */
export function localRecord(entry: TestZipEntry): Uint8Array {
  const p = prepare(entry);
  const local = entry.local ?? {};
  const zero = entry.descriptor !== undefined;
  const crc = local.crc ?? (zero ? 0 : p.crc);
  const size = local.size ?? (zero ? 0 : p.size);
  const compressedSize = local.compressedSize ?? (zero ? 0 : p.compressedSize);
  const name = local.name === undefined ? p.name : bytesOf(local.name);
  const zip64Extra = entry.zip64 ? Buffer.concat([u16(1), u16(16), u64(size), u64(compressedSize)]) : Buffer.alloc(0);
  const extra = Buffer.concat([zip64Extra, entry.localExtra ?? Buffer.alloc(0)]);
  const header = Buffer.concat([
    u32(0x04034b50),
    u16(entry.zip64 ? 45 : 20),
    u16(local.flags ?? p.flags),
    u16(local.method ?? p.method),
    u16(0),
    u16(0x21),
    u32(crc),
    u32(entry.zip64 ? 0xffffffff : compressedSize),
    u32(entry.zip64 ? 0xffffffff : size),
    u16(name.length),
    u16(extra.length),
    name,
    extra,
  ]);
  return Buffer.concat([header, p.stored, descriptorBytes(entry, p)]);
}

function descriptorBytes(entry: TestZipEntry, p: Prepared): Buffer {
  const d = entry.descriptor;
  if (d === undefined) return Buffer.alloc(0);
  const sizes = d.wide ? [u64(p.compressedSize), u64(p.size)] : [u32(p.compressedSize), u32(p.size)];
  return Buffer.concat([d.signature === false ? Buffer.alloc(0) : u32(0x08074b50), u32(d.crc ?? p.crc), ...sizes]);
}

function centralRecord(entry: TestZipEntry, offset: number): Buffer {
  const p = prepare(entry);
  const directory = p.name[p.name.length - 1] === 0x2f;
  const mode = entry.mode ?? (directory ? 0o040755 : 0o100644);
  const extra = entry.zip64 ? Buffer.concat([u16(1), u16(24), u64(p.size), u64(p.compressedSize), u64(offset)]) : Buffer.alloc(0);
  return Buffer.concat([
    u32(0x02014b50),
    u16(entry.madeBy ?? 0x031e),
    u16(entry.zip64 ? 45 : 20),
    u16(p.flags),
    u16(p.method),
    u16(0),
    u16(0x21),
    u32(p.crc),
    u32(entry.zip64 ? 0xffffffff : p.compressedSize),
    u32(entry.zip64 ? 0xffffffff : p.size),
    u16(p.name.length),
    u16(extra.length),
    u16(0),
    u16(entry.diskStart ?? 0),
    u16(0),
    u32(mode * 0x10000),
    u32(entry.zip64 ? 0xffffffff : offset),
    p.name,
    extra,
  ]);
}

function endRecords(count: number, centralSize: number, centralOffset: number, options: TestZipOptions): Buffer {
  const e = options.end ?? {};
  const entries = e.entries ?? count;
  const onDisk = e.entriesOnDisk ?? entries;
  const size = e.centralSize ?? centralSize;
  const offset = e.centralOffset ?? centralOffset;
  const comment = bytesOf(options.comment ?? '');
  if (!options.zip64) {
    return Buffer.concat([
      u32(0x06054b50), u16(e.disk ?? 0), u16(0), u16(onDisk), u16(entries), u32(size), u32(offset), u16(comment.length), comment,
    ]);
  }
  const zip64At = centralOffset + centralSize;
  return Buffer.concat([
    u32(0x06064b50), u64(44), u16(45), u16(45), u32(e.disk ?? 0), u32(0), u64(onDisk), u64(entries), u64(size), u64(offset),
    u32(0x07064b50), u32(0), u64(zip64At), u32(1),
    u32(0x06054b50), u16(0xffff), u16(0xffff), u16(0xffff), u16(0xffff), u32(0xffffffff), u32(0xffffffff), u16(comment.length), comment,
  ]);
}

/** Writes an archive: the local records in order, the central directory, then the end records. */
export function buildZip(entries: readonly TestZipEntry[], options: TestZipOptions = {}): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    if (entry.centralOnlyAt !== undefined) {
      centrals.push(centralRecord(entry, entry.centralOnlyAt));
      continue;
    }
    const record = Buffer.from(localRecord(entry));
    centrals.push(centralRecord(entry, offset));
    locals.push(record);
    offset += record.length;
  }
  const central = Buffer.concat(centrals);
  return Buffer.concat([...locals, central, endRecords(entries.length, central.length, offset, options)]);
}

/** Offset of an entry's data in a record written by {@link localRecord}, for an entry with no extra fields. */
export function dataOffset(entry: TestZipEntry, recordOffset = 0): number {
  return recordOffset + 30 + bytesOf(entry.name).length;
}
