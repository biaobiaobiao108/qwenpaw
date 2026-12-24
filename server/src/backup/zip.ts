// Minimal ZIP reader/writer: DOS
// timestamps clamped to the representable range, data-descriptor
// local headers so entries stream, ZIP64 extras when sizes or
// offsets pass 4 GiB, UTF-8 filename flag. Reads verify CRC32.
import {
  createReadStream,
  createWriteStream,
  openSync,
  readSync,
  statSync,
  writeSync,
  closeSync,
} from "node:fs";
import { createInflateRaw } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Writable } from "node:stream";
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
export function crc32Update(crc: number, data: Uint8Array): number {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}
export function crc32(data: Uint8Array): number {
  return crc32Update(0, data);
}
const DOS_EPOCH = { year: 1980, month: 1, day: 1 };
function dosDateTime(date: Date): { time: number; day: number } {
  let year = date.getFullYear();
  let month = date.getMonth() + 1;
  let day = date.getDate();
  if (
    year < DOS_EPOCH.year ||
    (year === DOS_EPOCH.year &&
      (month < 1 || (month === DOS_EPOCH.month && day < 1)))
  ) {
    year = DOS_EPOCH.year;
    month = DOS_EPOCH.month;
    day = DOS_EPOCH.day;
  }
  if (year > 2107) {
    year = 2107;
    month = 12;
    day = 31;
  }
  const seconds = Math.min(59, date.getSeconds());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (seconds >> 1),
    day: ((year - 1980) << 9) | (month << 5) | day,
  };
}
function dateFromDos(time: number, day: number): Date {
  const year = ((day >> 9) & 0x7f) + 1980;
  const month = ((day >> 5) & 0x0f) - 1;
  const dateDay = day & 0x1f;
  const hours = (time >> 11) & 0x1f;
  const minutes = (time >> 5) & 0x3f;
  const seconds = (time & 0x1f) * 2;
  return new Date(year, month, dateDay, hours, minutes, seconds);
}
export interface ZipEntryInfo {
  name: string;
  isDir: boolean;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  externalAttr: number;
  dosTime: number;
  dosDay: number;
  date: Date;
}
export class ZipWriterEntry {
  name: string;
  isDir: boolean;
  externalAttr: number;
  dosTime: number;
  dosDay: number;
  sourcePath: string | null;
  constructor(
    name: string,
    opts: {
      isDir?: boolean;
      externalAttr?: number;
      date?: Date;
      sourcePath?: string | null;
    },
  ) {
    this.name = name;
    this.isDir = opts.isDir ?? false;
    this.externalAttr =
      opts.externalAttr ?? (opts.isDir ? 0o40755 : 0o100644) << 16;
    const stamp = dosDateTime(opts.date ?? new Date(1980, 0, 1));
    this.dosTime = stamp.time;
    this.dosDay = stamp.day;
    this.sourcePath = opts.sourcePath ?? null;
  }
}
interface CentralRecord {
  info: ZipEntryInfo;
  versionNeeded: number;
  flags: number;
}
export class ZipWriter {
  readonly entries: ZipWriterEntry[] = [];
  private fd: number;
  private records: CentralRecord[] = [];
  private closed = false;
  offset = 0;
  constructor(path: string) {
    this.fd = openSync(path, "w");
  }
  private write(data: Uint8Array): void {
    let written = 0;
    while (written < data.length) {
      written += writeSync(this.fd, data, written, data.length - written);
    }
    this.offset += data.length;
  }
  private localHeader(entry: ZipWriterEntry, zip64: boolean): Uint8Array {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const extra = zip64 ? zip64ExtraLocal() : new Uint8Array(0);
    const buf = Buffer.alloc(30);
    buf.writeUInt32LE(0x04034b50, 0);
    buf.writeUInt16LE(zip64 ? 45 : 20, 4);
    buf.writeUInt16LE(0x0808, 6);
    buf.writeUInt16LE(8, 8);
    buf.writeUInt16LE(entry.dosTime, 10);
    buf.writeUInt16LE(entry.dosDay, 12);
    buf.writeUInt32LE(0xffffffff, 14);
    buf.writeUInt32LE(0xffffffff, 18);
    buf.writeUInt16LE(nameBytes.length, 26);
    buf.writeUInt16LE(extra.length, 28);
    return Buffer.concat([buf, nameBytes, extra]);
  }
  private descriptor(
    crc: number,
    compressed: number,
    uncompressed: number,
    zip64: boolean,
  ): Uint8Array {
    if (zip64) {
      const buf = Buffer.alloc(24);
      buf.writeUInt32LE(0x08074b50, 0);
      buf.writeUInt32LE(crc >>> 0, 4);
      buf.writeBigUInt64LE(BigInt(compressed), 8);
      buf.writeBigUInt64LE(BigInt(uncompressed), 16);
      return buf;
    }
    const buf = Buffer.alloc(16);
    buf.writeUInt32LE(0x08074b50, 0);
    buf.writeUInt32LE(crc >>> 0, 4);
    buf.writeUInt32LE(compressed >>> 0, 8);
    buf.writeUInt32LE(uncompressed >>> 0, 12);
    return buf;
  }
  private register(
    entry: ZipWriterEntry,
    crc: number,
    compressed: number,
    uncompressed: number,
    localOffset: number,
    zip64: boolean,
  ): void {
    this.entries.push(entry);
    this.records.push({
      info: {
        name: entry.name,
        isDir: entry.isDir,
        method: 8,
        crc,
        compressedSize: compressed,
        uncompressedSize: uncompressed,
        localHeaderOffset: localOffset,
        externalAttr: entry.externalAttr,
        dosTime: entry.dosTime,
        dosDay: entry.dosDay,
        date: dateFromDos(entry.dosTime, entry.dosDay),
      },
      versionNeeded: zip64 ? 45 : 20,
      flags: 0x0808,
    });
  }
  async addFile(
    fsPath: string,
    arcname: string,
    opts: { date?: Date; externalAttr?: number } = {},
  ): Promise<ZipWriterEntry> {
    const stat = statSync(fsPath);
    const entry = new ZipWriterEntry(arcname, {
      externalAttr: opts.externalAttr ?? (stat.mode & 0xffff) << 16,
      date: opts.date ?? new Date(stat.mtimeMs),
    });
    const zip64 = stat.size >= 0xffffffff || this.offset >= 0xffffffff;
    const localOffset = this.offset;
    this.write(this.localHeader(entry, zip64));
    const { Transform } = await import("node:stream");
    const { createDeflateRaw } = await import("node:zlib");
    let crc = 0;
    let uncompressed = 0;
    const counter = new Transform({
      transform: (chunk: Buffer, _enc, cb) => {
        crc = crc32Update(crc, chunk);
        uncompressed += chunk.length;
        cb(null, chunk);
      },
    });
    let compressed = 0;
    const sink = new Writable({
      write: (chunk: Buffer, _enc, cb) => {
        compressed += chunk.length;
        this.write(chunk);
        cb();
      },
    });
    await pipeline(
      createReadStream(fsPath),
      counter,
      createDeflateRaw({ level: 6 }),
      sink,
    );
    this.write(this.descriptor(crc, compressed, uncompressed, zip64));
    this.register(entry, crc, compressed, uncompressed, localOffset, zip64);
    return entry;
  }
  async addBytes(
    arcname: string,
    data: Uint8Array,
    opts: { date?: Date; externalAttr?: number } = {},
  ): Promise<ZipWriterEntry> {
    const entry = new ZipWriterEntry(arcname, {
      ...(opts.externalAttr !== undefined
        ? { externalAttr: opts.externalAttr }
        : {}),
      ...(opts.date !== undefined ? { date: opts.date } : {}),
    });
    const zip64 = data.length >= 0xffffffff || this.offset >= 0xffffffff;
    const localOffset = this.offset;
    this.write(this.localHeader(entry, zip64));
    const { deflateRawSync } = await import("node:zlib");
    const compressedData = deflateRawSync(Buffer.from(data), {
      level: 6,
    }) as Buffer;
    this.write(compressedData);
    const crc = crc32(data);
    this.write(this.descriptor(crc, compressedData.length, data.length, zip64));
    this.register(
      entry,
      crc,
      compressedData.length,
      data.length,
      localOffset,
      zip64,
    );
    return entry;
  }
  async addDir(
    arcname: string,
    opts: { date?: Date; externalAttr?: number } = {},
  ): Promise<ZipWriterEntry> {
    const name = arcname.endsWith("/") ? arcname : arcname + "/";
    const entry = new ZipWriterEntry(name, {
      isDir: true,
      externalAttr: opts.externalAttr ?? 0o40755 << 16,
      ...(opts.date !== undefined ? { date: opts.date } : {}),
    });
    const zip64 = this.offset >= 0xffffffff;
    const localOffset = this.offset;
    this.write(this.localHeader(entry, zip64));
    const { deflateRawSync } = await import("node:zlib");
    const compressedData = deflateRawSync(Buffer.alloc(0), {
      level: 6,
    }) as Buffer;
    this.write(compressedData);
    this.write(this.descriptor(0, compressedData.length, 0, zip64));
    this.register(entry, 0, compressedData.length, 0, localOffset, zip64);
    return entry;
  }
  centralRecords(): CentralRecord[] {
    return this.records;
  }
  close(): void {
    if (this.closed) return;
    try {
      this.writeCentralDirectory();
    } finally {
      this.abort();
    }
  }
  abort(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
  }
  private writeCentralDirectory(): void {
    const centralStart = this.offset;
    for (const record of this.records) {
      const info = record.info;
      const nameBytes = Buffer.from(info.name, "utf8");
      const need64 =
        info.compressedSize >= 0xffffffff ||
        info.uncompressedSize >= 0xffffffff ||
        info.localHeaderOffset >= 0xffffffff;
      const extra = need64 ? zip64ExtraCentral(info) : new Uint8Array(0);
      const buf = Buffer.alloc(46);
      buf.writeUInt32LE(0x02014b50, 0);
      buf.writeUInt16LE((3 << 8) | 20, 4);
      buf.writeUInt16LE(need64 ? 45 : record.versionNeeded, 6);
      buf.writeUInt16LE(record.flags, 8);
      buf.writeUInt16LE(info.method, 10);
      buf.writeUInt16LE(info.dosTime, 12);
      buf.writeUInt16LE(info.dosDay, 14);
      buf.writeUInt32LE(info.crc >>> 0, 16);
      buf.writeUInt32LE(need64 ? 0xffffffff : info.compressedSize, 20);
      buf.writeUInt32LE(need64 ? 0xffffffff : info.uncompressedSize, 24);
      buf.writeUInt16LE(nameBytes.length, 28);
      buf.writeUInt16LE(extra.length, 30);
      buf.writeUInt16LE(0, 32);
      buf.writeUInt16LE(0, 34);
      buf.writeUInt16LE(0, 36);
      buf.writeUInt32LE(info.externalAttr >>> 0, 38);
      buf.writeUInt32LE(need64 ? 0xffffffff : info.localHeaderOffset, 42);
      this.write(Buffer.concat([buf, nameBytes, extra]));
    }
    const centralSize = this.offset - centralStart;
    const need64Central =
      this.records.length >= 0xffff ||
      centralStart >= 0xffffffff ||
      centralSize >= 0xffffffff;
    if (need64Central) {
      const eocd64 = Buffer.alloc(56);
      eocd64.writeUInt32LE(0x06064b50, 0);
      eocd64.writeBigUInt64LE(44n, 4);
      eocd64.writeUInt16LE(45, 12);
      eocd64.writeUInt16LE(45, 14);
      eocd64.writeUInt32LE(0, 16);
      eocd64.writeUInt32LE(0, 20);
      eocd64.writeBigUInt64LE(BigInt(this.records.length), 24);
      eocd64.writeBigUInt64LE(BigInt(this.records.length), 32);
      eocd64.writeBigUInt64LE(BigInt(centralSize), 40);
      eocd64.writeBigUInt64LE(BigInt(centralStart), 48);
      this.write(eocd64);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeUInt32LE(0, 4);
      locator.writeBigUInt64LE(BigInt(centralStart + centralSize), 8);
      locator.writeUInt32LE(1, 16);
      this.write(locator);
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 4);
    eocd.writeUInt16LE(0xffff, 6);
    eocd.writeUInt16LE(need64Central ? 0xffff : this.records.length, 8);
    eocd.writeUInt16LE(need64Central ? 0xffff : this.records.length, 10);
    eocd.writeUInt32LE(need64Central ? 0xffffffff : centralSize, 12);
    eocd.writeUInt32LE(need64Central ? 0xffffffff : centralStart, 16);
    eocd.writeUInt16LE(0, 20);
    this.write(eocd);
  }
}
function zip64ExtraLocal(): Uint8Array {
  const buf = Buffer.alloc(4 + 16);
  buf.writeUInt16LE(0x0001, 0);
  buf.writeUInt16LE(16, 2);
  return buf;
}
function zip64ExtraCentral(info: ZipEntryInfo): Uint8Array {
  const fields: bigint[] = [];
  if (info.uncompressedSize >= 0xffffffff)
    fields.push(BigInt(info.uncompressedSize));
  if (info.compressedSize >= 0xffffffff)
    fields.push(BigInt(info.compressedSize));
  if (info.localHeaderOffset >= 0xffffffff)
    fields.push(BigInt(info.localHeaderOffset));
  const buf = Buffer.alloc(4 + fields.length * 8);
  buf.writeUInt16LE(0x0001, 0);
  buf.writeUInt16LE(fields.length * 8, 2);
  fields.forEach((value, i) => buf.writeBigUInt64LE(value, 4 + i * 8));
  return buf;
}
function parseZip64Extra(extra: Buffer): bigint[] {
  const values: bigint[] = [];
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const id = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    if (offset + 4 + size > extra.length) break;
    if (id === 0x0001) {
      for (let i = 0; i + 8 <= size; i += 8) {
        values.push(extra.readBigUInt64LE(offset + 4 + i));
      }
    }
    offset += 4 + size;
  }
  return values;
}
async function readRange(
  path: string,
  start: number,
  length: number,
): Promise<Buffer> {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    return buf.subarray(0, read) as Buffer;
  } finally {
    closeSync(fd);
  }
}
export async function readCentralDirectory(
  path: string,
): Promise<ZipEntryInfo[]> {
  const stat = statSync(path);
  const fileSize = stat.size;
  if (fileSize < 22) throw new Error("zip archive too small");
  const tailLength = Math.min(fileSize, 22 + 65535);
  const tail = await readRange(path, fileSize - tailLength, tailLength);
  let eocdPos = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tail.length) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos < 0) throw new Error("zip end of central directory not found");
  const eocd = tail.subarray(eocdPos, eocdPos + 22);
  let count = eocd.readUInt16LE(10);
  let centralSize = eocd.readUInt32LE(12);
  let centralOffset = eocd.readUInt32LE(16);
  if (
    count === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  ) {
    const locatorPos = eocdPos - 20;
    if (locatorPos < 0 || tail.readUInt32LE(locatorPos) !== 0x07064b50) {
      throw new Error("zip64 locator not found");
    }
    const eocd64Offset = Number(tail.readBigUInt64LE(locatorPos + 8));
    const eocd64 = await readRange(path, eocd64Offset, 56);
    if (eocd64.readUInt32LE(0) !== 0x06064b50)
      throw new Error("zip64 record not found");
    count = Number(eocd64.readBigUInt64LE(32));
    centralSize = Number(eocd64.readBigUInt64LE(40));
    centralOffset = Number(eocd64.readBigUInt64LE(48));
  }
  if (centralSize > MAX_CENTRAL_DIRECTORY_BYTES) {
    throw new ZipLimitError(
      `zip central directory too large: ${centralSize} bytes`,
    );
  }
  if (count > MAX_ZIP_ENTRIES) {
    throw new ZipLimitError(`zip entry count too large: ${count}`);
  }
  const central = await readRange(path, centralOffset, centralSize);
  const entries: ZipEntryInfo[] = [];
  let pos = 0;
  for (let idx = 0; idx < count; idx++) {
    if (pos + 46 > central.length || central.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("malformed zip central directory");
    }
    const method = central.readUInt16LE(pos + 10);
    const dosTime = central.readUInt16LE(pos + 12);
    const dosDay = central.readUInt16LE(pos + 14);
    const crc = central.readUInt32LE(pos + 16) >>> 0;
    let compressedSize = central.readUInt32LE(pos + 20);
    let uncompressedSize = central.readUInt32LE(pos + 24);
    const nameLen = central.readUInt16LE(pos + 28);
    const extraLen = central.readUInt16LE(pos + 30);
    const commentLen = central.readUInt16LE(pos + 32);
    const externalAttr = central.readUInt32LE(pos + 38);
    let localOffset = central.readUInt32LE(pos + 42);
    const nameStart = pos + 46;
    const name = central
      .subarray(nameStart, nameStart + nameLen)
      .toString("utf8");
    const extra = central.subarray(
      nameStart + nameLen,
      nameStart + nameLen + extraLen,
    );
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      const values = parseZip64Extra(extra);
      let vi = 0;
      const take = (): bigint => values[vi++] ?? 0n;
      if (uncompressedSize === 0xffffffff) uncompressedSize = Number(take());
      if (compressedSize === 0xffffffff) compressedSize = Number(take());
      if (localOffset === 0xffffffff) localOffset = Number(take());
    }
    entries.push({
      name,
      isDir: name.endsWith("/"),
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset: localOffset,
      externalAttr,
      dosTime,
      dosDay,
      date: dateFromDos(dosTime, dosDay),
    });
    pos = nameStart + nameLen + extraLen + commentLen;
  }
  return entries;
}
async function entryDataRange(
  path: string,
  entry: ZipEntryInfo,
): Promise<{ start: number; end: number }> {
  const header = await readRange(path, entry.localHeaderOffset, 30);
  if (header.readUInt32LE(0) !== 0x04034b50)
    throw new Error("malformed zip local header");
  const nameLen = header.readUInt16LE(26);
  const extraLen = header.readUInt16LE(28);
  const start = entry.localHeaderOffset + 30 + nameLen + extraLen;
  return { start, end: start + entry.compressedSize };
}
// Hard caps against zip bombs. Central-directory sizes come from the
// archive itself and can lie, so every read path also counts bytes
// as they are produced and aborts past these limits.
export const MAX_ZIP_ENTRIES = 100_000;
export const MAX_CENTRAL_DIRECTORY_BYTES = 128 * 1024 * 1024;
export const MAX_ENTRY_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 8 * 1024 * 1024 * 1024;

class ZipLimitError extends Error {}
export { ZipLimitError };

export async function readEntryBytes(
  path: string,
  entry: ZipEntryInfo,
): Promise<Uint8Array> {
  if (entry.uncompressedSize > MAX_ENTRY_BYTES) {
    throw new ZipLimitError(
      `zip entry too large: ${entry.name} (${entry.uncompressedSize} bytes)`,
    );
  }
  const { start, end } = await entryDataRange(path, entry);
  const raw = await readRange(path, start, end - start);
  let data: Buffer;
  if (entry.method === 0) {
    data = raw;
  } else if (entry.method === 8) {
    const { inflateRawSync } = await import("node:zlib");
    data = inflateRawSync(raw, {
      maxOutputLength: MAX_ENTRY_BYTES,
    }) as Buffer;
  } else {
    throw new Error(`unsupported zip compression method: ${entry.method}`);
  }
  if (data.length > MAX_ENTRY_BYTES) {
    throw new ZipLimitError(`zip entry too large: ${entry.name}`);
  }
  if (crc32(data) !== entry.crc) {
    throw new Error(`zip CRC mismatch for entry: ${entry.name}`);
  }
  return data;
}
export async function entryBytesByName(
  path: string,
  name: string,
): Promise<Uint8Array | null> {
  const entries = await readCentralDirectory(path);
  const entry = entries.find((item) => item.name === name);
  if (!entry || entry.isDir) return null;
  return readEntryBytes(path, entry);
}
export async function hashEntry(
  path: string,
  entry: ZipEntryInfo,
  onChunk: (chunk: Uint8Array) => void,
  opts: { maxBytes?: number } = {},
): Promise<{ size: number; crc: number }> {
  const maxBytes = opts.maxBytes ?? MAX_ENTRY_BYTES;
  const { start, end } = await entryDataRange(path, entry);
  let crc = 0;
  let size = 0;
  const tap = new Writable({
    write: (chunk: Buffer, _enc, cb) => {
      size += chunk.length;
      if (size > maxBytes) {
        cb(new ZipLimitError(`zip entry too large: ${entry.name}`));
        return;
      }
      crc = crc32Update(crc, chunk);
      onChunk(chunk);
      cb();
    },
  });
  const source = createReadStream(path, { start, end: end - 1 });
  if (entry.method === 8) {
    await pipeline(source, createInflateRaw(), tap);
  } else if (entry.method === 0) {
    await pipeline(source, tap);
  } else {
    throw new Error(`unsupported zip compression method: ${entry.method}`);
  }
  if (crc !== entry.crc) {
    throw new Error(`zip CRC mismatch for entry: ${entry.name}`);
  }
  return { size, crc };
}
export async function extractEntryToFile(
  path: string,
  entry: ZipEntryInfo,
  destPath: string,
  opts: { maxBytes?: number } = {},
): Promise<{ size: number }> {
  const maxBytes = opts.maxBytes ?? MAX_ENTRY_BYTES;
  const { start, end } = await entryDataRange(path, entry);
  const source = createReadStream(path, { start, end: end - 1 });
  const out = createWriteStream(destPath);
  let crc = 0;
  let size = 0;
  const tee = new Writable({
    write(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > maxBytes) {
        cb(new ZipLimitError(`zip entry too large: ${entry.name}`));
        return;
      }
      crc = crc32Update(crc, chunk);
      out.write(chunk, cb);
    },
  });
  try {
    if (entry.method === 8) {
      await pipeline(source, createInflateRaw(), tee);
    } else if (entry.method === 0) {
      await pipeline(source, tee);
    } else {
      throw new Error(`unsupported zip compression method: ${entry.method}`);
    }
  } catch (exc) {
    out.destroy();
    throw exc;
  }
  await new Promise<void>((resolvePromise) => out.end(resolvePromise));
  if (crc !== entry.crc) {
    throw new Error(`zip CRC mismatch for entry: ${entry.name}`);
  }
  return { size };
}
export function isZipFile(path: string): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size < 4) return false;
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(4);
      readSync(fd, buf, 0, 4, 0);
      return (
        buf.readUInt32LE(0) === 0x04034b50 || buf.readUInt32LE(0) === 0x06054b50
      );
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}
