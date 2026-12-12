import type { ParseWarning } from './bundle.js';
import { DEFAULT_LEGACY_TIME_ZONE, localDateTimeToUtcIso } from './expiry.js';

/**
 * Streaming MySQL dump tokenizer (section 3.4).
 *
 * - Pure byte-level tokenizer — NEVER executes SQL, NEVER uses `eval` or `new Function`.
 * - Streams arbitrarily large files (25 MB – 300 MB+) in large slices and scans them with
 *   synchronous code (T27 PERF-1); a statement, row or token split across slices (down to 1-byte
 *   slices) is scanned again once the rest is read, so results never depend on where a slice ends.
 * - Skips unwanted tables' `INSERT` bodies while streaming with zero row allocations.
 * - Decodes `latin1` tables as Windows-1252 (`TextDecoder('windows-1252')`) so `é` and `’`
 *   come out right (while detecting valid UTF-8 bytes stored inside latin1 PHP dumps), and
 *   `utf8`/`utf8mb4` tables as UTF-8.
 * - Recovers from malformed tuples at the tuple boundary by recording a `ParseWarning` with
 *   byte offset and continuing with the next tuple / statement.
 */

export type SqlDumpSource =
  | Uint8Array
  | Blob
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>;

export interface TableSchema {
  name: string;
  columns: string[];
  charset: 'latin1' | 'utf8';
}

export interface SqlDumpHeader {
  generationTimeRaw: string | null;
  generationTimeIso: string | null;
  serverVersion: string | null;
}

export interface DumpRowEvent {
  table: string;
  row: Record<string, string | null>;
}

export interface ReadDumpOptions {
  /** Lowercase table names whose INSERT rows should be yielded. All other tables are skipped. */
  tables: ReadonlySet<string>;
  /** Slice size when reading a Uint8Array or Blob (default 4 MB; PERF-10). */
  chunkSize?: number;
  /** IANA time zone for converting local dump timestamps to UTC (default `Africa/Kampala`). */
  timeZone?: string;
  onProgress?: (bytesRead: number, totalBytes: number | null) => void;
  onWarning?: (warning: ParseWarning) => void;
  onSchema?: (schema: TableSchema) => void;
  onHeader?: (header: SqlDumpHeader) => void;
  /** Invoked at EOF with metadata parsed from the trailing 4 KB (e.g. mysqldump `-- Dump completed on`). */
  onFooter?: (footer: SqlDumpHeader) => void;
  /** Optional callback invoked with every raw chunk (e.g. for incremental hashing). */
  onChunk?: (chunk: Uint8Array) => void;
}

// Large slices (PERF-10): reading a Blob 64 KB at a time cost an await and a copy per slice.
const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;
const HEADER_CAPTURE_BYTES = 16 * 1024;
const TAIL_CAPTURE_BYTES = 4 * 1024;

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const utf8StrictDecoder = new TextDecoder('utf-8', { fatal: true });
const win1252Decoder = new TextDecoder('windows-1252', { fatal: false });

function hasNonAscii(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    if ((bytes[i] ?? 0) >= 0x80) return true;
  }
  return false;
}

function decodeBytes(bytes: Uint8Array, charset: 'latin1' | 'utf8'): string {
  if (charset === 'utf8') return utf8Decoder.decode(bytes);
  if (!hasNonAscii(bytes)) return utf8Decoder.decode(bytes);
  // Old PHP apps often store UTF-8 bytes inside DEFAULT CHARSET=latin1 columns;
  // if the bytes form valid UTF-8, decode as UTF-8 to avoid `Ã©` mojibake, else Windows-1252.
  try {
    return utf8StrictDecoder.decode(bytes);
  } catch {
    return win1252Decoder.decode(bytes);
  }
}

// ---------------------------------------------------------------------------------------------
// Header / footer parsing (phpMyAdmin / mysqldump comments)
// ---------------------------------------------------------------------------------------------

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

/**
 * Parses phpMyAdmin / mysqldump generation timestamps into ISO-8601 UTC.
 * Wall-clock timestamps without an explicit UTC offset are interpreted in `timeZone`
 * (default `Africa/Kampala`, UTC+3).
 */
export function parseDumpGenerationTime(
  raw: string,
  timeZone: string = DEFAULT_LEGACY_TIME_ZONE,
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // phpMyAdmin format: "Oct 15, 2026 at 04:30 PM" or "Oct 15, 2026 at 16:30:12"
  const pma =
    /^([A-Za-z]{3})[a-z]*\s+(\d{1,2}),\s*(\d{4})\s+at\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i.exec(
      trimmed,
    );
  if (pma) {
    const mon = MONTH_MAP[(pma[1] ?? '').toLowerCase()];
    const day = Number(pma[2]);
    const year = Number(pma[3]);
    let hour = Number(pma[4]);
    const minute = Number(pma[5]);
    const second = pma[6] ? Number(pma[6]) : 0;
    const ampm = pma[7]?.toUpperCase();
    if (mon && year >= 1990 && year <= 2100 && day >= 1 && day <= 31) {
      if (ampm === 'PM' && hour < 12) hour += 12;
      if (ampm === 'AM' && hour === 12) hour = 0;
      return localDateTimeToUtcIso(year, mon, day, hour, minute, second, timeZone);
    }
  }

  // ISO with explicit Z or ±hh:mm offset -> honour offset directly
  const isoWithTz =
    /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.exec(
      trimmed,
    );
  if (isoWithTz) {
    const parsed = Date.parse(trimmed.replace(' ', 'T'));
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }

  // Wall-clock ISO-like: "2026-12-02 18:15:30" (mysqldump `-- Dump completed on`) -> local timeZone
  const isoLocal = /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (isoLocal) {
    return localDateTimeToUtcIso(
      Number(isoLocal[1]),
      Number(isoLocal[2]),
      Number(isoLocal[3]),
      Number(isoLocal[4]),
      Number(isoLocal[5]),
      isoLocal[6] ? Number(isoLocal[6]) : 0,
      timeZone,
    );
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString();
  }
  return null;
}

export function extractDumpHeaderFromText(
  headerText: string,
  timeZone: string = DEFAULT_LEGACY_TIME_ZONE,
): SqlDumpHeader {
  const genMatch = /^--\s*Generation Time:\s*(.+)$/im.exec(headerText);
  const dumpMatch = /^--\s*Dump completed on\s+(.+)$/im.exec(headerText);
  const verMatch = /^--\s*Server version:\s*(.+)$/im.exec(headerText);

  const generationTimeRaw = (genMatch?.[1] ?? dumpMatch?.[1])?.trim() ?? null;
  const generationTimeIso = generationTimeRaw
    ? parseDumpGenerationTime(generationTimeRaw, timeZone)
    : null;
  const serverVersion = verMatch?.[1]?.trim() ?? null;

  return { generationTimeRaw, generationTimeIso, serverVersion };
}

// ---------------------------------------------------------------------------------------------
// Reading the file in large slices
// ---------------------------------------------------------------------------------------------

function getTotalBytes(source: SqlDumpSource): number | null {
  if (source instanceof Uint8Array) return source.byteLength;
  if (typeof Blob !== 'undefined' && source instanceof Blob) return source.size;
  return null;
}

async function* iterateSourceChunks(
  source: SqlDumpSource,
  chunkSize: number,
): AsyncGenerator<Uint8Array> {
  if (source instanceof Uint8Array) {
    const size = Math.max(1, chunkSize);
    for (let off = 0; off < source.byteLength; off += size) {
      yield source.subarray(off, Math.min(source.byteLength, off + size));
    }
    return;
  }
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    const size = Math.max(1, chunkSize);
    for (let off = 0; off < source.size; off += size) {
      const ab = await source.slice(off, Math.min(source.size, off + size)).arrayBuffer();
      yield new Uint8Array(ab);
    }
    return;
  }
  if ('getReader' in source && typeof source.getReader === 'function') {
    const reader = source.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) yield value;
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  if (Symbol.asyncIterator in source) {
    for await (const chunk of source) {
      if (chunk.byteLength > 0) yield chunk;
    }
  }
}

/**
 * Thrown by the cursor when a scan reaches the end of the bytes read so far and the file has
 * more. One shared instance: it is control flow, not an error, and is never shown.
 */
class NeedMoreBytes extends Error {}
const NEED_MORE = new NeedMoreBytes('more bytes are needed');

/**
 * The bytes read so far that are still needed, with a synchronous cursor over them (PERF-1). The
 * scanners below run as plain synchronous code; only when one reaches the end of this window
 * before the end of the file (`NEED_MORE`) is more read, and the unit being scanned is run again
 * from its start. A unit is one statement's start, one row tuple, or one step of a skip, so the
 * window holds one slice of the file plus at most the unit that straddles it.
 */
class ByteWindow {
  buf: Uint8Array = new Uint8Array(0);
  pos = 0;
  /** Absolute file offset of `buf[0]`. */
  base = 0;
  eof = false;
  private readonly iter: AsyncIterator<Uint8Array>;
  private bytesReadTotal = 0;
  private readonly totalBytes: number | null;
  private readonly timeZone: string;
  private readonly onProgress?: (bytesRead: number, totalBytes: number | null) => void;
  private readonly onChunk?: (chunk: Uint8Array) => void;
  private headerBytes: Uint8Array[] = [];
  private headerLen = 0;
  private headerEmitted = false;
  private readonly onHeader?: (header: SqlDumpHeader) => void;
  private tailBuf: Uint8Array = new Uint8Array(0);
  private readonly onFooter?: (footer: SqlDumpHeader) => void;

  constructor(
    source: SqlDumpSource,
    opts: {
      chunkSize: number;
      timeZone: string;
      onProgress?: (bytesRead: number, totalBytes: number | null) => void;
      onChunk?: (chunk: Uint8Array) => void;
      onHeader?: (header: SqlDumpHeader) => void;
      onFooter?: (footer: SqlDumpHeader) => void;
    },
  ) {
    this.iter = iterateSourceChunks(source, opts.chunkSize)[Symbol.asyncIterator]();
    this.totalBytes = getTotalBytes(source);
    this.timeZone = opts.timeZone;
    this.onProgress = opts.onProgress;
    this.onChunk = opts.onChunk;
    this.onHeader = opts.onHeader;
    this.onFooter = opts.onFooter;
  }

  /** Current absolute byte offset in the file. */
  get offset(): number {
    return this.base + this.pos;
  }

  peek(ahead = 0): number {
    const i = this.pos + ahead;
    if (i < this.buf.length) return this.buf[i] as number;
    if (this.eof) return -1;
    throw NEED_MORE;
  }

  next(): number {
    if (this.pos < this.buf.length) return this.buf[this.pos++] as number;
    if (this.eof) return -1;
    throw NEED_MORE;
  }

  advance(count = 1): void {
    this.pos += count;
  }

  /**
   * Reads on until at least `want` bytes from `keepFrom` (an index in `buf`) are held, or the file
   * ends. Bytes before `keepFrom` are let go.
   */
  async fill(keepFrom: number, want: number): Promise<void> {
    const pending: Uint8Array[] = [];
    let have = this.buf.length - keepFrom;
    while (!this.eof && have < want) {
      const next = await this.iter.next();
      if (next.done) {
        this.markEof();
        break;
      }
      const chunk = next.value;
      if (chunk.byteLength === 0) continue;
      this.onRead(chunk);
      pending.push(chunk);
      have += chunk.byteLength;
    }
    if (pending.length === 0) return;
    const rest = this.buf.length - keepFrom;
    let merged: Uint8Array;
    if (rest === 0 && pending.length === 1) {
      merged = pending[0] as Uint8Array;
    } else {
      merged = new Uint8Array(have);
      merged.set(this.buf.subarray(keepFrom), 0);
      let off = rest;
      for (const c of pending) {
        merged.set(c, off);
        off += c.byteLength;
      }
    }
    this.base += keepFrom;
    this.pos -= keepFrom;
    this.buf = merged;
  }

  private markEof(): void {
    this.eof = true;
    this.maybeEmitHeader(true);
    if (this.onFooter && this.tailBuf.byteLength > 0) {
      this.onFooter(extractDumpHeaderFromText(utf8Decoder.decode(this.tailBuf), this.timeZone));
    }
    this.tailBuf = new Uint8Array(0);
  }

  /** Per slice read: hashing, progress, the header (first 16 KB) and the tail (last 4 KB). */
  private onRead(chunk: Uint8Array): void {
    this.bytesReadTotal += chunk.byteLength;
    this.onChunk?.(chunk);
    this.onProgress?.(this.bytesReadTotal, this.totalBytes);

    if (!this.headerEmitted && this.headerLen < HEADER_CAPTURE_BYTES) {
      const take = Math.min(chunk.byteLength, HEADER_CAPTURE_BYTES - this.headerLen);
      this.headerBytes.push(chunk.subarray(0, take));
      this.headerLen += take;
      if (this.headerLen >= HEADER_CAPTURE_BYTES) {
        this.maybeEmitHeader(false);
      }
    }

    if (this.onFooter) {
      if (chunk.byteLength >= TAIL_CAPTURE_BYTES) {
        this.tailBuf = chunk.slice(chunk.byteLength - TAIL_CAPTURE_BYTES);
      } else {
        const keepPrev = Math.min(this.tailBuf.byteLength, TAIL_CAPTURE_BYTES - chunk.byteLength);
        const nextTail = new Uint8Array(keepPrev + chunk.byteLength);
        if (keepPrev > 0) {
          nextTail.set(this.tailBuf.subarray(this.tailBuf.byteLength - keepPrev), 0);
        }
        nextTail.set(chunk, keepPrev);
        this.tailBuf = nextTail;
      }
    }
  }

  private maybeEmitHeader(atEof: boolean): void {
    if (this.headerEmitted) return;
    if (!atEof && this.headerLen < HEADER_CAPTURE_BYTES) return;
    this.headerEmitted = true;
    if (!this.onHeader) {
      this.headerBytes = [];
      return;
    }
    const combined = new Uint8Array(this.headerLen);
    let off = 0;
    for (const part of this.headerBytes) {
      combined.set(part, off);
      off += part.byteLength;
    }
    this.headerBytes = [];
    this.onHeader(extractDumpHeaderFromText(utf8Decoder.decode(combined), this.timeZone));
  }
}

/**
 * Runs a unit of scanning to its end. If it runs out of bytes, it is run again from its start
 * once at least twice as many bytes are held (so a large unit costs a few rescans, never one per
 * slice). A unit has no effect until it returns: its results are committed by the caller.
 */
async function runUnit<T>(w: ByteWindow, unit: () => T): Promise<T> {
  const start = w.offset;
  for (;;) {
    try {
      return unit();
    } catch (e) {
      if (e !== NEED_MORE) throw e;
      const keepFrom = start - w.base;
      const held = w.buf.length - keepFrom;
      await w.fill(keepFrom, Math.max(held * 2, held + 1));
      w.pos = start - w.base;
    }
  }
}

/** Growable byte buffer for accumulating quoted string / identifier bytes. */
class ByteBuf {
  private data = new Uint8Array(256);
  private len = 0;

  reset(): void {
    this.len = 0;
  }

  push(b: number): void {
    if (this.len >= this.data.length) {
      const next = new Uint8Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.len++] = b;
  }

  pushRange(src: Uint8Array, start: number, end: number): void {
    const n = end - start;
    if (n <= 0) return;
    if (this.len + n > this.data.length) {
      let size = this.data.length * 2;
      while (size < this.len + n) size *= 2;
      const next = new Uint8Array(size);
      next.set(this.data.subarray(0, this.len));
      this.data = next;
    }
    this.data.set(src.subarray(start, end), this.len);
    this.len += n;
  }

  slice(): Uint8Array {
    return this.data.subarray(0, this.len);
  }
}

// ASCII byte constants
const CH_TAB = 9;
const CH_LF = 10;
const CH_CR = 13;
const CH_SPACE = 32;
const CH_DQUOTE = 34; // "
const CH_HASH = 35; // #
const CH_SQUOTE = 39; // '
const CH_LPAREN = 40; // (
const CH_RPAREN = 41; // )
const CH_STAR = 42; // *
const CH_COMMA = 44; // ,
const CH_DASH = 45; // -
const CH_DOT = 46; // .
const CH_SLASH = 47; // /
const CH_SEMI = 59; // ;
const CH_BSLASH = 92; // \
const CH_BACKTICK = 96; // `

function isWs(b: number): boolean {
  return b === CH_SPACE || b === CH_TAB || b === CH_LF || b === CH_CR || b === 12;
}

function isIdentChar(b: number): boolean {
  return (
    (b >= 48 && b <= 57) || // 0-9
    (b >= 65 && b <= 90) || // A-Z
    (b >= 97 && b <= 122) || // a-z
    b === 95 || // _
    b === 36 || // $
    b >= 128
  );
}

/**
 * `buf[start, end)` as text, exactly as `decodeBytes` gives it. Short plain-ASCII text (most of a
 * dump) is made directly: for ASCII, UTF-8 and Windows-1252 agree byte for byte.
 */
function decodeRange(
  buf: Uint8Array,
  start: number,
  end: number,
  charset: 'latin1' | 'utf8',
): string {
  if (end - start <= 64) {
    let ascii = true;
    for (let i = start; i < end; i++) {
      if ((buf[i] as number) >= 0x80) {
        ascii = false;
        break;
      }
    }
    if (ascii)
      return String.fromCharCode.apply(null, buf.subarray(start, end) as unknown as number[]);
  }
  return decodeBytes(buf.subarray(start, end), charset);
}

// ---------------------------------------------------------------------------------------------
// Low-level scanning helpers (synchronous; they throw NEED_MORE at the end of the window)
// ---------------------------------------------------------------------------------------------

function skipWsAndComments(s: ByteWindow): void {
  while (true) {
    const b = s.peek(0);
    if (b === -1) return;
    if (isWs(b)) {
      s.advance(1);
      continue;
    }
    // # line comment
    if (b === CH_HASH) {
      s.advance(1);
      while (true) {
        const c = s.next();
        if (c === -1 || c === CH_LF) break;
      }
      continue;
    }
    // -- line comment (MySQL requires whitespace or control char or EOF after --)
    if (b === CH_DASH) {
      const b1 = s.peek(1);
      if (b1 === CH_DASH) {
        const b2 = s.peek(2);
        if (b2 === -1 || isWs(b2)) {
          s.advance(2);
          while (true) {
            const c = s.next();
            if (c === -1 || c === CH_LF) break;
          }
          continue;
        }
      }
    }
    // /* ... */ or /*!40101 ... */ block comment
    if (b === CH_SLASH) {
      const b1 = s.peek(1);
      if (b1 === CH_STAR) {
        s.advance(2);
        while (true) {
          const c = s.next();
          if (c === -1) break;
          if (c === CH_STAR) {
            const nxt = s.peek(0);
            if (nxt === CH_SLASH) {
              s.advance(1);
              break;
            }
          }
        }
        continue;
      }
    }
    return;
  }
}

/** Skips a single-quoted string starting AFTER the opening `'`. */
function skipSingleQuoted(s: ByteWindow): void {
  while (true) {
    const b = s.next();
    if (b === -1) return;
    if (b === CH_BSLASH) {
      s.next();
      continue;
    }
    if (b === CH_SQUOTE) {
      if (s.peek(0) === CH_SQUOTE) {
        s.advance(1);
        continue;
      }
      return;
    }
  }
}

/** Skips a double-quoted string starting AFTER the opening `"`. */
function skipDoubleQuoted(s: ByteWindow): void {
  while (true) {
    const b = s.next();
    if (b === -1) return;
    if (b === CH_BSLASH) {
      s.next();
      continue;
    }
    if (b === CH_DQUOTE) {
      if (s.peek(0) === CH_DQUOTE) {
        s.advance(1);
        continue;
      }
      return;
    }
  }
}

/** Skips a backtick-quoted identifier starting AFTER the opening `` ` ``. */
function skipBacktick(s: ByteWindow): void {
  while (true) {
    const b = s.next();
    if (b === -1) return;
    if (b === CH_BACKTICK) {
      if (s.peek(0) === CH_BACKTICK) {
        s.advance(1);
        continue;
      }
      return;
    }
  }
}

/** Reads a bare keyword/identifier or backtick-quoted identifier. */
function readIdentifier(s: ByteWindow, scratch: ByteBuf): string {
  scratch.reset();
  const first = s.peek(0);
  if (first === CH_BACKTICK) {
    s.advance(1);
    while (true) {
      const b = s.next();
      if (b === -1) break;
      if (b === CH_BACKTICK) {
        if (s.peek(0) === CH_BACKTICK) {
          s.advance(1);
          scratch.push(CH_BACKTICK);
          continue;
        }
        break;
      }
      scratch.push(b);
    }
    return utf8Decoder.decode(scratch.slice());
  }
  const buf = s.buf;
  const start = s.pos;
  let i = start;
  while (i < buf.length && isIdentChar(buf[i] as number)) i++;
  if (i === buf.length && !s.eof) throw NEED_MORE;
  s.pos = i;
  return decodeRange(buf, start, i, 'utf8');
}

/** Reads an optionally schema-qualified table name (`db`.`table` or `table`), returning the table name. */
function readTableName(s: ByteWindow, scratch: ByteBuf): string {
  const first = readIdentifier(s, scratch);
  skipWsAndComments(s);
  if (s.peek(0) === CH_DOT) {
    s.advance(1);
    skipWsAndComments(s);
    return readIdentifier(s, scratch);
  }
  return first;
}

function pushEscapedByte(scratch: ByteBuf, esc: number): void {
  switch (esc) {
    case 110: // n
      scratch.push(CH_LF);
      break;
    case 114: // r
      scratch.push(CH_CR);
      break;
    case 116: // t
      scratch.push(CH_TAB);
      break;
    case 48: // 0
      scratch.push(0);
      break;
    case 98: // b
      scratch.push(8);
      break;
    case 90: // Z (Ctrl-Z)
      scratch.push(26);
      break;
    case CH_SQUOTE:
    case CH_DQUOTE:
    case CH_BSLASH:
      scratch.push(esc);
      break;
    default:
      // MySQL treats unknown escapes like \% or \_ as literal character (except \%/_ in LIKE).
      scratch.push(esc);
      break;
  }
}

/**
 * Reads a quoted string (after the opening `quote`) with MySQL escapes and the doubled quote.
 * Null when the file ends inside it. A string with no escape is decoded straight from the window.
 */
function readQuoted(
  s: ByteWindow,
  scratch: ByteBuf,
  charset: 'latin1' | 'utf8',
  quote: number,
): string | null {
  const buf = s.buf;
  const len = buf.length;
  const start = s.pos;
  let i = start;
  while (i < len) {
    const b = buf[i] as number;
    if (b === quote || b === CH_BSLASH) break;
    i++;
  }
  if (i < len && buf[i] === quote) {
    const after = i + 1 < len ? (buf[i + 1] as number) : s.eof ? -1 : null;
    if (after === null) throw NEED_MORE;
    if (after !== quote) {
      s.pos = i + 1;
      return decodeRange(buf, start, i, charset);
    }
  }
  // An escape or a doubled quote: byte by byte, from where the plain run stopped.
  scratch.reset();
  scratch.pushRange(buf, start, i);
  s.pos = i;
  while (true) {
    const b = s.next();
    if (b === -1) return null; // unterminated string
    if (b === CH_BSLASH) {
      const esc = s.next();
      if (esc === -1) return null;
      pushEscapedByte(scratch, esc);
      continue;
    }
    if (b === quote) {
      if (s.peek(0) === quote) {
        s.advance(1);
        scratch.push(quote);
        continue;
      }
      return decodeBytes(scratch.slice(), charset);
    }
    scratch.push(b);
  }
}

// ---------------------------------------------------------------------------------------------
// CREATE TABLE parser
// ---------------------------------------------------------------------------------------------

const NON_COLUMN_KEYWORDS = new Set([
  'primary',
  'unique',
  'key',
  'index',
  'fulltext',
  'spatial',
  'constraint',
  'foreign',
  'check',
]);

/** A CREATE statement after `CREATE`: the table's schema, or null; `skip` when the rest is to be skipped. */
function parseCreateTable(
  s: ByteWindow,
  scratch: ByteBuf,
): { schema: TableSchema | null; skip: boolean } {
  skipWsAndComments(s);
  let kw = readIdentifier(s, scratch).toLowerCase();
  if (kw === 'temporary') {
    skipWsAndComments(s);
    kw = readIdentifier(s, scratch).toLowerCase();
  }
  if (kw !== 'table') return { schema: null, skip: true };

  skipWsAndComments(s);
  let tableName = readTableName(s, scratch);
  if (tableName.toLowerCase() === 'if') {
    // IF NOT EXISTS <tableName>
    skipWsAndComments(s);
    readIdentifier(s, scratch); // NOT
    skipWsAndComments(s);
    readIdentifier(s, scratch); // EXISTS
    skipWsAndComments(s);
    tableName = readTableName(s, scratch);
  }
  if (!tableName) return { schema: null, skip: true };

  skipWsAndComments(s);
  if (s.peek(0) !== CH_LPAREN) return { schema: null, skip: true };
  s.advance(1); // consume '('

  // Read column definitions inside balanced parens.
  const columns: string[] = [];
  let depth = 1;
  let expectingColStart = true;

  while (depth > 0) {
    skipWsAndComments(s);
    const b = s.peek(0);
    if (b === -1) return { schema: null, skip: false };

    if (b === CH_RPAREN) {
      s.advance(1);
      depth -= 1;
      continue;
    }

    if (depth === 1 && expectingColStart) {
      expectingColStart = false;
      // A back-quoted name is always a column, even one called `key` or `index` (review R5-S4):
      // only a bare keyword starts an index or constraint line.
      const quoted = s.peek(0) === CH_BACKTICK;
      const ident = readIdentifier(s, scratch);
      if (ident && (quoted || !NON_COLUMN_KEYWORDS.has(ident.toLowerCase()))) {
        columns.push(ident);
      }
      continue;
    }

    if (b === CH_LPAREN) {
      s.advance(1);
      depth += 1;
    } else if (b === CH_COMMA && depth === 1) {
      s.advance(1);
      expectingColStart = true;
    } else if (b === CH_SQUOTE) {
      s.advance(1);
      skipSingleQuoted(s);
    } else if (b === CH_DQUOTE) {
      s.advance(1);
      skipDoubleQuoted(s);
    } else if (b === CH_BACKTICK) {
      s.advance(1);
      skipBacktick(s);
    } else {
      s.advance(1);
    }
  }

  // Read table options up to ';' to detect DEFAULT CHARSET.
  scratch.reset();
  while (true) {
    const b = s.next();
    if (b === -1 || b === CH_SEMI) break;
    if (b === CH_SQUOTE) {
      skipSingleQuoted(s);
    } else if (b === CH_DQUOTE) {
      skipDoubleQuoted(s);
    } else {
      scratch.push(b);
    }
  }
  const optionsText = utf8Decoder.decode(scratch.slice());
  const charsetMatch = /(?:CHARSET|CHARACTER\s+SET)\s*=?\s*([a-zA-Z0-9_-]+)/i.exec(optionsText);
  const rawCharset = charsetMatch?.[1]?.toLowerCase() ?? 'utf8mb4';
  const charset: 'latin1' | 'utf8' =
    rawCharset === 'latin1' || rawCharset === 'cp1252' || rawCharset === 'windows-1252'
      ? 'latin1'
      : 'utf8';

  return { schema: { name: tableName.toLowerCase(), columns, charset }, skip: false };
}

// ---------------------------------------------------------------------------------------------
// INSERT value parser
// ---------------------------------------------------------------------------------------------

/** What `readSqlValue` returns when the value cannot be read; the reason is in `valueError`. */
const BAD_VALUE: unique symbol = Symbol('bad value');
let valueError = '';

function badValue(message: string): typeof BAD_VALUE {
  valueError = message;
  return BAD_VALUE;
}

function readSqlValue(
  s: ByteWindow,
  scratch: ByteBuf,
  charset: 'latin1' | 'utf8',
): string | null | typeof BAD_VALUE {
  skipWsAndComments(s);
  const b = s.peek(0);
  if (b === -1) return badValue('Unexpected end of file inside VALUES tuple');

  // Single-quoted string (with MySQL adjacent-string concatenation: `'a' 'b'` -> `'ab'`)
  if (b === CH_SQUOTE) {
    s.advance(1);
    let val = readQuoted(s, scratch, charset, CH_SQUOTE);
    if (val === null) return badValue('Unterminated string literal');
    while (true) {
      skipWsAndComments(s);
      if (s.peek(0) !== CH_SQUOTE) break;
      s.advance(1);
      const more = readQuoted(s, scratch, charset, CH_SQUOTE);
      if (more === null) return badValue('Unterminated adjacent string literal');
      val += more;
    }
    return val;
  }

  // Double-quoted string (ANSI mode / rare dumps; reuses escape table & adjacent concatenation)
  if (b === CH_DQUOTE) {
    s.advance(1);
    let val = readQuoted(s, scratch, charset, CH_DQUOTE);
    if (val === null) return badValue('Unterminated double-quoted string');
    while (true) {
      skipWsAndComments(s);
      if (s.peek(0) !== CH_DQUOTE) break;
      s.advance(1);
      const more = readQuoted(s, scratch, charset, CH_DQUOTE);
      if (more === null) return badValue('Unterminated adjacent double-quoted string');
      val += more;
    }
    return val;
  }

  // Charset introducer (`_binary '...'`, `_utf8mb4 '...'`, `_latin1 '...'`)
  if (b === 95) {
    // '_'
    const introducer = readIdentifier(s, scratch);
    skipWsAndComments(s);
    if (s.peek(0) === CH_SQUOTE) {
      s.advance(1);
      const introLower = introducer.toLowerCase();
      const targetCharset: 'latin1' | 'utf8' =
        introLower === '_latin1' || introLower === '_binary' ? 'latin1' : 'utf8';
      const val = readQuoted(s, scratch, targetCharset, CH_SQUOTE);
      if (val === null) return badValue(`Unterminated ${introducer} literal`);
      return val;
    }
    return introducer;
  }

  // Hex / bit string literal (`X'...'`, `x'...'`, `b'...'`, `B'...'`)
  if (b === 88 || b === 120 || b === 66 || b === 98) {
    if (s.peek(1) === CH_SQUOTE) {
      const prefix = String.fromCharCode(b);
      s.advance(2);
      const val = readQuoted(s, scratch, 'utf8', CH_SQUOTE);
      if (val === null) return badValue(`Unterminated ${prefix}'...' literal`);
      return `${prefix}'${val}'`;
    }
  }

  // Bare token: NULL, number (-123, 316.6666, 0x1a2b), TRUE, FALSE, DEFAULT, etc.
  const buf = s.buf;
  const start = s.pos;
  let i = start;
  while (i < buf.length) {
    const c = buf[i] as number;
    if (c === CH_COMMA || c === CH_RPAREN || isWs(c) || c === CH_SEMI) break;
    i++;
  }
  if (i === buf.length && !s.eof) throw NEED_MORE;
  s.pos = i;
  // A token that decodes to nothing is not a value: no bytes at all, or only a UTF-8 byte order
  // mark, which the decoder drops (as the old reader did, PR #193 review).
  const token = i === start ? '' : decodeRange(buf, start, i, 'utf8');
  if (token === '') {
    return badValue(`Unexpected character '${String.fromCharCode(b)}' in VALUES tuple`);
  }
  if (token.toUpperCase() === 'NULL') {
    return null;
  }
  return token;
}

// ---------------------------------------------------------------------------------------------
// Skipping long stretches without holding them (resumable)
// ---------------------------------------------------------------------------------------------

/** Where a skip ends: `;` consumed (statement), `)` of the tuple, or before `,`/`;` (one row). */
const SKIP_STATEMENT = 0;
const SKIP_TUPLE = 1;
const SKIP_ROW = 2;
type SkipMode = typeof SKIP_STATEMENT | typeof SKIP_TUPLE | typeof SKIP_ROW;

const IN_CODE = 0;
const IN_SQUOTE = 1;
const IN_DQUOTE = 2;
const IN_BACKTICK = 3;
const IN_LINE_COMMENT = 4;
const IN_BLOCK_COMMENT = 5;

interface Skipper {
  mode: SkipMode;
  state: number;
  depth: number;
}

/**
 * Skips as the old byte-by-byte helpers did, but as a state machine over the window, so a skip
 * as long as a whole unwanted table never has to be held in memory: at the end of the window it
 * stops at a step boundary (`NEED_MORE`, the state kept) and goes on once more is read.
 *  - statement: to and including the next `;` outside quotes and comments (`skipUntilSemicolon`);
 *  - tuple: to the `)` closing the tuple, or before `;` (`skipToTupleEnd`; no comments);
 *  - row: to before the next `,` or `;` outside quotes (the row-recovery skip; no backticks).
 * Returns the byte it stopped at, or -1 at the end of the file.
 */
function runSkipper(w: ByteWindow, sk: Skipper): number {
  const buf = w.buf;
  const len = buf.length;
  const eof = w.eof;
  let i = w.pos;
  const needMore = (): never => {
    w.pos = i;
    throw NEED_MORE;
  };
  for (;;) {
    switch (sk.state) {
      case IN_CODE: {
        if (sk.mode === SKIP_STATEMENT) {
          while (i < len) {
            const b = buf[i] as number;
            if (
              b === CH_SEMI ||
              b === CH_SQUOTE ||
              b === CH_DQUOTE ||
              b === CH_BACKTICK ||
              b === CH_HASH ||
              b === CH_DASH ||
              b === CH_SLASH
            ) {
              break;
            }
            i++;
          }
          if (i >= len) {
            if (eof) {
              w.pos = i;
              return -1;
            }
            needMore();
          }
          const b = buf[i] as number;
          if (b === CH_SEMI) {
            w.pos = i + 1;
            return CH_SEMI;
          }
          if (b === CH_SQUOTE) {
            i++;
            sk.state = IN_SQUOTE;
          } else if (b === CH_DQUOTE) {
            i++;
            sk.state = IN_DQUOTE;
          } else if (b === CH_BACKTICK) {
            i++;
            sk.state = IN_BACKTICK;
          } else if (b === CH_HASH) {
            i++;
            sk.state = IN_LINE_COMMENT;
          } else if (b === CH_DASH) {
            if (i + 1 >= len && !eof) needMore();
            if (i + 1 < len && buf[i + 1] === CH_DASH) {
              if (i + 2 >= len && !eof) needMore();
              const b2 = i + 2 < len ? (buf[i + 2] as number) : -1;
              if (b2 === -1 || isWs(b2)) {
                i += 2;
                sk.state = IN_LINE_COMMENT;
                break;
              }
            }
            i++;
          } else {
            // '/'
            if (i + 1 >= len && !eof) needMore();
            if (i + 1 < len && buf[i + 1] === CH_STAR) {
              i += 2;
              sk.state = IN_BLOCK_COMMENT;
            } else {
              i++;
            }
          }
        } else if (sk.mode === SKIP_TUPLE) {
          if (i >= len) {
            if (eof) {
              w.pos = i;
              return -1;
            }
            needMore();
          }
          const b = buf[i] as number;
          if (b === CH_SEMI) {
            w.pos = i;
            return CH_SEMI;
          }
          i++;
          if (b === CH_SQUOTE) sk.state = IN_SQUOTE;
          else if (b === CH_DQUOTE) sk.state = IN_DQUOTE;
          else if (b === CH_BACKTICK) sk.state = IN_BACKTICK;
          else if (b === CH_LPAREN) sk.depth += 1;
          else if (b === CH_RPAREN) {
            sk.depth -= 1;
            if (sk.depth === 0) {
              w.pos = i;
              return CH_RPAREN;
            }
          }
        } else {
          if (i >= len) {
            if (eof) {
              w.pos = i;
              return -1;
            }
            needMore();
          }
          const b = buf[i] as number;
          if (b === CH_SEMI || b === CH_COMMA) {
            w.pos = i;
            return b;
          }
          i++;
          if (b === CH_SQUOTE) sk.state = IN_SQUOTE;
          else if (b === CH_DQUOTE) sk.state = IN_DQUOTE;
        }
        break;
      }
      case IN_SQUOTE:
      case IN_DQUOTE: {
        const quote = sk.state === IN_SQUOTE ? CH_SQUOTE : CH_DQUOTE;
        while (i < len) {
          const b = buf[i] as number;
          if (b === quote || b === CH_BSLASH) break;
          i++;
        }
        if (i >= len) {
          if (eof) {
            w.pos = i;
            return -1;
          }
          needMore();
        }
        if (buf[i] === CH_BSLASH) {
          // The backslash and the byte after it (if any).
          if (i + 1 < len) i += 2;
          else if (eof) i += 1;
          else needMore();
        } else {
          // The quote: doubled stays inside, single ends the string.
          if (i + 1 >= len && !eof) needMore();
          if (i + 1 < len && buf[i + 1] === quote) {
            i += 2;
          } else {
            i += 1;
            sk.state = IN_CODE;
          }
        }
        break;
      }
      case IN_BACKTICK: {
        while (i < len && buf[i] !== CH_BACKTICK) i++;
        if (i >= len) {
          if (eof) {
            w.pos = i;
            return -1;
          }
          needMore();
        }
        if (i + 1 >= len && !eof) needMore();
        if (i + 1 < len && buf[i + 1] === CH_BACKTICK) {
          i += 2;
        } else {
          i += 1;
          sk.state = IN_CODE;
        }
        break;
      }
      case IN_LINE_COMMENT: {
        const lf = buf.indexOf(CH_LF, i);
        if (lf === -1) {
          i = len;
          if (eof) {
            w.pos = i;
            return -1;
          }
          needMore();
        }
        i = lf + 1;
        sk.state = IN_CODE;
        break;
      }
      default: {
        // IN_BLOCK_COMMENT
        while (i < len && buf[i] !== CH_STAR) i++;
        if (i >= len) {
          if (eof) {
            w.pos = i;
            return -1;
          }
          needMore();
        }
        if (i + 1 >= len && !eof) needMore();
        if (i + 1 < len && buf[i + 1] === CH_SLASH) {
          i += 2;
          sk.state = IN_CODE;
        } else {
          i += 1;
        }
        break;
      }
    }
  }
}

async function skip(w: ByteWindow, mode: SkipMode): Promise<number> {
  const sk: Skipper = { mode, state: IN_CODE, depth: 1 };
  for (;;) {
    try {
      return runSkipper(w, sk);
    } catch (e) {
      if (e !== NEED_MORE) throw e;
      const held = w.buf.length - w.pos;
      await w.fill(w.pos, held + 1);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

/**
 * Reads the dump header (`-- Generation Time`, `-- Server version`) from the first 16 KB
 * and, if no timestamp is found there, also inspects the trailing 4 KB for mysqldump's
 * `-- Dump completed on ...` footer.
 */
export async function readDumpHeader(
  source: SqlDumpSource,
  timeZone: string = DEFAULT_LEGACY_TIME_ZONE,
): Promise<SqlDumpHeader> {
  // Fast O(1) head + tail inspection for Uint8Array and Blob (no full-file scan)
  if (source instanceof Uint8Array) {
    const head = extractDumpHeaderFromText(
      utf8Decoder.decode(source.subarray(0, Math.min(source.byteLength, HEADER_CAPTURE_BYTES))),
      timeZone,
    );
    if (head.generationTimeIso || source.byteLength <= HEADER_CAPTURE_BYTES) {
      return head;
    }
    const tailStart = Math.max(0, source.byteLength - TAIL_CAPTURE_BYTES);
    const tail = extractDumpHeaderFromText(
      utf8Decoder.decode(source.subarray(tailStart)),
      timeZone,
    );
    return {
      generationTimeRaw: head.generationTimeRaw ?? tail.generationTimeRaw,
      generationTimeIso: head.generationTimeIso ?? tail.generationTimeIso,
      serverVersion: head.serverVersion ?? tail.serverVersion,
    };
  }

  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    const headAb = await source.slice(0, Math.min(source.size, HEADER_CAPTURE_BYTES)).arrayBuffer();
    const head = extractDumpHeaderFromText(utf8Decoder.decode(new Uint8Array(headAb)), timeZone);
    if (head.generationTimeIso || source.size <= HEADER_CAPTURE_BYTES) {
      return head;
    }
    const tailStart = Math.max(0, source.size - TAIL_CAPTURE_BYTES);
    const tailAb = await source.slice(tailStart, source.size).arrayBuffer();
    const tail = extractDumpHeaderFromText(utf8Decoder.decode(new Uint8Array(tailAb)), timeZone);
    return {
      generationTimeRaw: head.generationTimeRaw ?? tail.generationTimeRaw,
      generationTimeIso: head.generationTimeIso ?? tail.generationTimeIso,
      serverVersion: head.serverVersion ?? tail.serverVersion,
    };
  }

  // Fallback for one-pass streams: read head 16 KB
  const chunks: Uint8Array[] = [];
  let len = 0;
  for await (const chunk of iterateSourceChunks(source, HEADER_CAPTURE_BYTES)) {
    const take = Math.min(chunk.byteLength, HEADER_CAPTURE_BYTES - len);
    chunks.push(chunk.subarray(0, take));
    len += take;
    if (len >= HEADER_CAPTURE_BYTES) break;
  }
  const combined = new Uint8Array(len);
  let off = 0;
  for (const part of chunks) {
    combined.set(part, off);
    off += part.byteLength;
  }
  return extractDumpHeaderFromText(utf8Decoder.decode(combined), timeZone);
}

/** One thing the dump reader found, in file order. */
export type DumpEntry =
  | { kind: 'row'; table: string; row: Record<string, string | null> }
  | { kind: 'warning'; warning: ParseWarning }
  | { kind: 'schema'; schema: TableSchema };

/** Options of `readDumpEntries`: warnings and schemas come as entries, not callbacks. */
export type ReadDumpEntriesOptions = Omit<ReadDumpOptions, 'onWarning' | 'onSchema'>;

/** Entries are handed over in batches of about this many (and at the end). */
const BATCH_ENTRIES = 1000;

interface InsertContext {
  tableName: string;
  charset: 'latin1' | 'utf8';
  lowerColumns: string[];
  droppedRows: number;
}

/**
 * Streams a MySQL dump, giving the rows of `options.tables`, the warnings and the table schemas in
 * file order, in batches (PERF-1: a batch per ~1,000 entries, not an await per row). All other
 * tables are skipped without allocating row objects. The result is the same as the earlier
 * byte-by-byte reader, row for row and warning for warning; read-driven callbacks
 * (`onProgress`, `onChunk`, `onHeader`, `onFooter`) can come a slice earlier.
 */
export async function* readDumpEntries(
  source: SqlDumpSource,
  options: ReadDumpEntriesOptions,
): AsyncGenerator<DumpEntry[]> {
  const wantedTables = new Set<string>();
  for (const t of options.tables) wantedTables.add(t.toLowerCase());

  const w = new ByteWindow(source, {
    chunkSize: options.chunkSize ?? DEFAULT_CHUNK_SIZE,
    timeZone: options.timeZone ?? DEFAULT_LEGACY_TIME_ZONE,
    onProgress: options.onProgress,
    onChunk: options.onChunk,
    onHeader: options.onHeader,
    onFooter: options.onFooter,
  });

  const schemas = new Map<string, TableSchema>();
  const scratch = new ByteBuf();
  let out: DumpEntry[] = [];
  /** What a unit found; handed over only when the unit completes. */
  const staged: DumpEntry[] = [];
  const warn = (warning: ParseWarning) => staged.push({ kind: 'warning', warning });

  // ---- one statement's start ----------------------------------------------------------------
  type TopResult =
    | { kind: 'eof' }
    | { kind: 'next' }
    | { kind: 'skip' }
    | { kind: 'schema'; schema: TableSchema }
    | { kind: 'insert'; ctx: InsertContext };

  const topUnit = (): TopResult => {
    staged.length = 0;
    skipWsAndComments(w);
    const b = w.peek(0);
    if (b === -1) return { kind: 'eof' };
    if (b === CH_SEMI) {
      w.advance(1);
      return { kind: 'next' };
    }

    const stmtOffset = w.offset;
    const firstWord = readIdentifier(w, scratch).toLowerCase();

    if (firstWord === 'create') {
      const created = parseCreateTable(w, scratch);
      if (created.skip) return { kind: 'skip' };
      return created.schema ? { kind: 'schema', schema: created.schema } : { kind: 'next' };
    }

    if (firstWord === 'insert' || firstWord === 'replace') {
      skipWsAndComments(w);
      let nextWord = readIdentifier(w, scratch).toLowerCase();
      if (nextWord === 'low_priority' || nextWord === 'delayed' || nextWord === 'high_priority') {
        skipWsAndComments(w);
        nextWord = readIdentifier(w, scratch).toLowerCase();
      }
      if (nextWord === 'ignore') {
        skipWsAndComments(w);
        nextWord = readIdentifier(w, scratch).toLowerCase();
      }
      let tableName: string;
      if (nextWord === 'into') {
        skipWsAndComments(w);
        tableName = readTableName(w, scratch).toLowerCase();
      } else {
        // `INSERT table_name ...` (INTO omitted)
        skipWsAndComments(w);
        if (w.peek(0) === CH_DOT) {
          w.advance(1);
          skipWsAndComments(w);
          tableName = readIdentifier(w, scratch).toLowerCase();
        } else {
          tableName = nextWord;
        }
      }

      if (!tableName || !wantedTables.has(tableName)) return { kind: 'skip' };

      const tableSchema = schemas.get(tableName);
      const charset: 'latin1' | 'utf8' = tableSchema?.charset ?? 'utf8';

      skipWsAndComments(w);
      let columns: string[];
      if (w.peek(0) === CH_LPAREN) {
        // Explicit column list: (`col1`, `col2`, ...)
        w.advance(1);
        columns = [];
        let badColList = false;
        while (true) {
          skipWsAndComments(w);
          const col = readIdentifier(w, scratch);
          if (!col) {
            badColList = true;
            break;
          }
          columns.push(col);
          skipWsAndComments(w);
          const sep = w.peek(0);
          if (sep === CH_COMMA) {
            w.advance(1);
            continue;
          }
          if (sep === CH_RPAREN) {
            w.advance(1);
            break;
          }
          badColList = true;
          break;
        }
        if (badColList) {
          warn({
            code: 'malformed_insert_columns',
            message: `Malformed column list in INSERT INTO ${tableName}`,
            offset: stmtOffset,
            table: tableName,
          });
          return { kind: 'skip' };
        }
      } else if (tableSchema && tableSchema.columns.length > 0) {
        columns = tableSchema.columns;
      } else {
        warn({
          code: 'missing_table_schema',
          message: `INSERT INTO ${tableName} has no column list and no prior CREATE TABLE`,
          offset: stmtOffset,
          table: tableName,
        });
        return { kind: 'skip' };
      }

      skipWsAndComments(w);
      const valuesKw = readIdentifier(w, scratch).toLowerCase();
      if (valuesKw !== 'values' && valuesKw !== 'value') {
        warn({
          code: 'unexpected_insert_keyword',
          message: `Expected VALUES in INSERT INTO ${tableName}, got "${valuesKw || '?'}"`,
          offset: stmtOffset,
          table: tableName,
        });
        return { kind: 'skip' };
      }
      return {
        kind: 'insert',
        ctx: {
          tableName,
          charset,
          lowerColumns: columns.map((c) => c.toLowerCase()),
          droppedRows: 0,
        },
      };
    }

    // Any other statement (SET, LOCK TABLES, UNLOCK TABLES, DROP, ALTER, USE, etc.): skip safely.
    if (!firstWord) {
      // Unexpected punctuation outside a statement — advance one byte and skip to ';'
      warn({
        code: 'unexpected_statement',
        message: `Unexpected token at byte offset ${String(stmtOffset)}`,
        offset: stmtOffset,
      });
      w.advance(1);
    }
    return { kind: 'skip' };
  };

  // ---- one row tuple ------------------------------------------------------------------------
  /** After a tuple: the next tuple, the next statement, or a skip first. */
  const NEXT_TUPLE = 0;
  const NEXT_STATEMENT = 1;
  const SKIP_TO_STATEMENT = 2;
  const SKIP_TO_ROW = 3;
  const SKIP_TO_TUPLE_END = 4;
  let tupleDropped = 0;
  let tupleOffset = 0;

  const tupleUnit = (ctx: InsertContext): number => {
    staged.length = 0;
    let droppedRows = ctx.droppedRows;
    const tableName = ctx.tableName;
    try {
      skipWsAndComments(w);
      tupleOffset = w.offset;
      const open = w.peek(0);
      if (open !== CH_LPAREN) {
        droppedRows += 1;
        warn({
          code: 'malformed_tuple',
          message: `Expected '(' starting row tuple in ${tableName} (${String(droppedRows)} row(s) skipped so far)`,
          offset: tupleOffset,
          table: tableName,
        });
        // Skip to next top-level ',' or ';' so subsequent tuples can still be read
        return SKIP_TO_ROW;
      }
      w.advance(1);

      const values: Array<string | null> = [];
      let tupleFailed = false;
      while (true) {
        const parsed = readSqlValue(w, scratch, ctx.charset);
        if (parsed === BAD_VALUE) {
          droppedRows += 1;
          warn({
            code: 'malformed_value',
            message: `${valueError} in ${tableName} (${String(droppedRows)} row(s) skipped)`,
            offset: w.offset,
            table: tableName,
          });
          tupleFailed = true;
          break;
        }
        values.push(parsed);
        skipWsAndComments(w);
        const sep = w.peek(0);
        if (sep === CH_COMMA) {
          w.advance(1);
          continue;
        }
        if (sep === CH_RPAREN) {
          w.advance(1);
          break;
        }
        droppedRows += 1;
        warn({
          code: 'malformed_tuple_end',
          message: `Expected ',' or ')' inside VALUES tuple in ${tableName} (${String(droppedRows)} row(s) skipped)`,
          offset: w.offset,
          table: tableName,
        });
        tupleFailed = true;
        break;
      }

      if (tupleFailed) return SKIP_TO_TUPLE_END;

      const lowerColumns = ctx.lowerColumns;
      if (values.length !== lowerColumns.length) {
        droppedRows += 1;
        warn({
          code: 'column_count_mismatch',
          message: `Row in ${tableName} has ${String(values.length)} values, expected ${String(lowerColumns.length)} (${String(droppedRows)} row(s) skipped)`,
          offset: tupleOffset,
          table: tableName,
        });
      } else {
        const row: Record<string, string | null> = {};
        for (let i = 0; i < lowerColumns.length; i++) {
          const col = lowerColumns[i];
          if (col !== undefined) {
            row[col] = values[i] ?? null;
          }
        }
        staged.push({ kind: 'row', table: tableName, row });
      }

      skipWsAndComments(w);
      const after = w.peek(0);
      if (after === CH_COMMA) {
        w.advance(1);
        return NEXT_TUPLE;
      }
      if (after === CH_SEMI) {
        w.advance(1);
        return NEXT_STATEMENT;
      }
      if (after === -1) return NEXT_STATEMENT;
      // e.g. ON DUPLICATE KEY UPDATE ... or unexpected trailing tokens
      const maybeOn = readIdentifier(w, scratch).toLowerCase();
      if (maybeOn === 'on') return SKIP_TO_STATEMENT;
      droppedRows += 1;
      warn({
        code: 'unexpected_after_tuple',
        message: `Unexpected token "${maybeOn || '?'}" after tuple in ${tableName} (${String(droppedRows)} row(s) skipped)`,
        offset: w.offset,
        table: tableName,
      });
      return SKIP_TO_ROW;
    } finally {
      tupleDropped = droppedRows;
    }
  };

  /** After a tuple that could not be read and was skipped to its end. */
  const afterBadTupleUnit = (ctx: InsertContext, badOffset: number): number => {
    staged.length = 0;
    skipWsAndComments(w);
    const nextAfterBad = w.peek(0);
    if (nextAfterBad === -1) {
      warn({
        code: 'truncated_or_unbalanced_quote',
        message: `The file may be cut off or damaged after byte ${String(badOffset)}; later data could not be read`,
        offset: badOffset,
        table: ctx.tableName,
      });
      return NEXT_STATEMENT;
    }
    if (nextAfterBad === CH_COMMA) {
      w.advance(1);
      return NEXT_TUPLE;
    }
    return SKIP_TO_STATEMENT;
  };

  const commit = () => {
    for (const e of staged) {
      if (e.kind === 'schema') schemas.set(e.schema.name, e.schema);
      out.push(e);
    }
    staged.length = 0;
  };

  // ---- the statements, one after the other ----------------------------------------------------
  let ctx: InsertContext | null = null;
  for (;;) {
    if (out.length >= BATCH_ENTRIES) {
      yield out;
      out = [];
    }
    if (ctx === null) {
      const top = await runUnit(w, topUnit);
      if (top.kind === 'schema') staged.push({ kind: 'schema', schema: top.schema });
      commit();
      if (top.kind === 'eof') break;
      if (top.kind === 'skip') await skip(w, SKIP_STATEMENT);
      else if (top.kind === 'insert') ctx = top.ctx;
      continue;
    }

    const insert: InsertContext = ctx;
    let then = await runUnit(w, () => tupleUnit(insert));
    insert.droppedRows = tupleDropped;
    commit();
    if (then === SKIP_TO_TUPLE_END) {
      const badOffset = tupleOffset;
      await skip(w, SKIP_TUPLE);
      then = await runUnit(w, () => afterBadTupleUnit(insert, badOffset));
      commit();
    }
    if (then === SKIP_TO_ROW) {
      const stop = await skip(w, SKIP_ROW);
      if (stop === CH_COMMA) {
        w.advance(1);
        then = NEXT_TUPLE;
      } else {
        // At ';' (consumed, as skipping to the end of the statement would) or the end of the file.
        if (stop === CH_SEMI) w.advance(1);
        then = NEXT_STATEMENT;
      }
    }
    if (then === SKIP_TO_STATEMENT) {
      await skip(w, SKIP_STATEMENT);
      then = NEXT_STATEMENT;
    }
    if (then === NEXT_STATEMENT) ctx = null;
  }
  if (out.length > 0) yield out;
}

/**
 * Streams a MySQL dump, yielding `{ table, row }` for each row in `options.tables`; warnings and
 * schemas go to `onWarning` / `onSchema`, in file order with the rows. All other tables are
 * skipped without allocating row objects. For many rows, `readDumpEntries` (batches) is faster.
 */
export async function* readDumpTables(
  source: SqlDumpSource,
  options: ReadDumpOptions,
): AsyncGenerator<DumpRowEvent> {
  const { onWarning, onSchema, ...rest } = options;
  for await (const batch of readDumpEntries(source, rest)) {
    for (const e of batch) {
      if (e.kind === 'row') yield { table: e.table, row: e.row };
      else if (e.kind === 'warning') onWarning?.(e.warning);
      else onSchema?.(e.schema);
    }
  }
}
