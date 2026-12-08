import type { ParseWarning } from './bundle.js';
import { DEFAULT_LEGACY_TIME_ZONE, localDateTimeToUtcIso } from './expiry.js';

/**
 * Streaming MySQL dump tokenizer (section 3.4).
 *
 * - Pure byte-level tokenizer — NEVER executes SQL, NEVER uses `eval` or `new Function`.
 * - Streams arbitrarily large files (25 MB – 300 MB+) in chunks, handling statements and
 *   multi-byte / escaped tokens split across any chunk boundary (down to 1-byte chunks).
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
  /** Chunk size when slicing a Uint8Array or Blob (default 64 KB). */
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

const DEFAULT_CHUNK_SIZE = 64 * 1024;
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
// Chunked async byte reader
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
 * Buffered byte stream with synchronous fast-path inside each chunk and arbitrary lookahead
 * across chunk boundaries.
 */
class ByteStream {
  private readonly iter: AsyncIterator<Uint8Array>;
  private buf: Uint8Array = new Uint8Array(0);
  private pos = 0;
  private eof = false;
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

  /** Current absolute byte offset in the stream. */
  get offset(): number {
    return this.bytesReadTotal - (this.buf.length - this.pos);
  }

  /** Ensures at least `n` unread bytes are in `this.buf` (unless EOF). */
  async ensure(n = 1): Promise<boolean> {
    while (this.buf.length - this.pos < n && !this.eof) {
      const next = await this.iter.next();
      if (next.done) {
        this.eof = true;
        this.maybeEmitHeader(true);
        if (this.onFooter && this.tailBuf.byteLength > 0) {
          this.onFooter(extractDumpHeaderFromText(utf8Decoder.decode(this.tailBuf), this.timeZone));
        }
        this.tailBuf = new Uint8Array(0);
        break;
      }
      const chunk = next.value;
      if (chunk.byteLength === 0) continue;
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

      const remaining = this.buf.length - this.pos;
      if (remaining === 0) {
        this.buf = chunk;
        this.pos = 0;
      } else {
        const merged = new Uint8Array(remaining + chunk.byteLength);
        merged.set(this.buf.subarray(this.pos), 0);
        merged.set(chunk, remaining);
        this.buf = merged;
        this.pos = 0;
      }
    }
    return this.buf.length - this.pos >= n;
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

  async peek(ahead = 0): Promise<number> {
    if (this.pos + ahead < this.buf.length) {
      return this.buf[this.pos + ahead] ?? -1;
    }
    const ok = await this.ensure(ahead + 1);
    return ok ? (this.buf[this.pos + ahead] ?? -1) : -1;
  }

  async next(): Promise<number> {
    if (this.pos < this.buf.length) {
      return this.buf[this.pos++] ?? -1;
    }
    const ok = await this.ensure(1);
    return ok ? (this.buf[this.pos++] ?? -1) : -1;
  }

  advance(count = 1): void {
    this.pos += count;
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

// ---------------------------------------------------------------------------------------------
// Low-level scanning helpers
// ---------------------------------------------------------------------------------------------

async function skipWsAndComments(s: ByteStream): Promise<void> {
  while (true) {
    const b = await s.peek(0);
    if (b === -1) return;
    if (isWs(b)) {
      s.advance(1);
      continue;
    }
    // # line comment
    if (b === CH_HASH) {
      s.advance(1);
      while (true) {
        const c = await s.next();
        if (c === -1 || c === CH_LF) break;
      }
      continue;
    }
    // -- line comment (MySQL requires whitespace or control char or EOF after --)
    if (b === CH_DASH) {
      const b1 = await s.peek(1);
      if (b1 === CH_DASH) {
        const b2 = await s.peek(2);
        if (b2 === -1 || isWs(b2)) {
          s.advance(2);
          while (true) {
            const c = await s.next();
            if (c === -1 || c === CH_LF) break;
          }
          continue;
        }
      }
    }
    // /* ... */ or /*!40101 ... */ block comment
    if (b === CH_SLASH) {
      const b1 = await s.peek(1);
      if (b1 === CH_STAR) {
        s.advance(2);
        while (true) {
          const c = await s.next();
          if (c === -1) break;
          if (c === CH_STAR) {
            const nxt = await s.peek(0);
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
async function skipSingleQuoted(s: ByteStream): Promise<void> {
  while (true) {
    const b = await s.next();
    if (b === -1) return;
    if (b === CH_BSLASH) {
      await s.next();
      continue;
    }
    if (b === CH_SQUOTE) {
      if ((await s.peek(0)) === CH_SQUOTE) {
        s.advance(1);
        continue;
      }
      return;
    }
  }
}

/** Skips a double-quoted string starting AFTER the opening `"`. */
async function skipDoubleQuoted(s: ByteStream): Promise<void> {
  while (true) {
    const b = await s.next();
    if (b === -1) return;
    if (b === CH_BSLASH) {
      await s.next();
      continue;
    }
    if (b === CH_DQUOTE) {
      if ((await s.peek(0)) === CH_DQUOTE) {
        s.advance(1);
        continue;
      }
      return;
    }
  }
}

/** Skips a backtick-quoted identifier starting AFTER the opening `` ` ``. */
async function skipBacktick(s: ByteStream): Promise<void> {
  while (true) {
    const b = await s.next();
    if (b === -1) return;
    if (b === CH_BACKTICK) {
      if ((await s.peek(0)) === CH_BACKTICK) {
        s.advance(1);
        continue;
      }
      return;
    }
  }
}

/** Skips bytes until an unquoted `;` (consuming the `;`) or EOF. */
async function skipUntilSemicolon(s: ByteStream): Promise<void> {
  while (true) {
    const b = await s.next();
    if (b === -1 || b === CH_SEMI) return;
    if (b === CH_SQUOTE) {
      await skipSingleQuoted(s);
    } else if (b === CH_DQUOTE) {
      await skipDoubleQuoted(s);
    } else if (b === CH_BACKTICK) {
      await skipBacktick(s);
    } else if (b === CH_HASH) {
      while (true) {
        const c = await s.next();
        if (c === -1 || c === CH_LF) break;
      }
    } else if (b === CH_DASH && (await s.peek(0)) === CH_DASH) {
      const b2 = await s.peek(1);
      if (b2 === -1 || isWs(b2)) {
        s.advance(1);
        while (true) {
          const c = await s.next();
          if (c === -1 || c === CH_LF) break;
        }
      }
    } else if (b === CH_SLASH && (await s.peek(0)) === CH_STAR) {
      s.advance(1);
      while (true) {
        const c = await s.next();
        if (c === -1) break;
        if (c === CH_STAR && (await s.peek(0)) === CH_SLASH) {
          s.advance(1);
          break;
        }
      }
    }
  }
}

/** Reads a bare keyword/identifier or backtick-quoted identifier. */
async function readIdentifier(s: ByteStream, scratch: ByteBuf): Promise<string> {
  scratch.reset();
  const first = await s.peek(0);
  if (first === CH_BACKTICK) {
    s.advance(1);
    while (true) {
      const b = await s.next();
      if (b === -1) break;
      if (b === CH_BACKTICK) {
        if ((await s.peek(0)) === CH_BACKTICK) {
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
  while (true) {
    const b = await s.peek(0);
    if (b === -1 || !isIdentChar(b)) break;
    s.advance(1);
    scratch.push(b);
  }
  return utf8Decoder.decode(scratch.slice());
}

/** Reads an optionally schema-qualified table name (`db`.`table` or `table`), returning the table name. */
async function readTableName(s: ByteStream, scratch: ByteBuf): Promise<string> {
  const first = await readIdentifier(s, scratch);
  await skipWsAndComments(s);
  if ((await s.peek(0)) === CH_DOT) {
    s.advance(1);
    await skipWsAndComments(s);
    return readIdentifier(s, scratch);
  }
  return first;
}

/** Reads a single-quoted string (after the opening `'`) with MySQL escapes. */
async function readSingleQuoted(
  s: ByteStream,
  scratch: ByteBuf,
  charset: 'latin1' | 'utf8',
): Promise<string | null> {
  scratch.reset();
  while (true) {
    const b = await s.next();
    if (b === -1) return null; // unterminated string
    if (b === CH_BSLASH) {
      const esc = await s.next();
      if (esc === -1) return null;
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
      continue;
    }
    if (b === CH_SQUOTE) {
      if ((await s.peek(0)) === CH_SQUOTE) {
        s.advance(1);
        scratch.push(CH_SQUOTE);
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

async function parseCreateTable(s: ByteStream, scratch: ByteBuf): Promise<TableSchema | null> {
  // We have already consumed `CREATE`.
  await skipWsAndComments(s);
  let kw = (await readIdentifier(s, scratch)).toLowerCase();
  if (kw === 'temporary') {
    await skipWsAndComments(s);
    kw = (await readIdentifier(s, scratch)).toLowerCase();
  }
  if (kw !== 'table') {
    await skipUntilSemicolon(s);
    return null;
  }

  await skipWsAndComments(s);
  let tableName = await readTableName(s, scratch);
  if (tableName.toLowerCase() === 'if') {
    // IF NOT EXISTS <tableName>
    await skipWsAndComments(s);
    await readIdentifier(s, scratch); // NOT
    await skipWsAndComments(s);
    await readIdentifier(s, scratch); // EXISTS
    await skipWsAndComments(s);
    tableName = await readTableName(s, scratch);
  }
  if (!tableName) {
    await skipUntilSemicolon(s);
    return null;
  }

  await skipWsAndComments(s);
  if ((await s.peek(0)) !== CH_LPAREN) {
    await skipUntilSemicolon(s);
    return null;
  }
  s.advance(1); // consume '('

  // Read column definitions inside balanced parens.
  const columns: string[] = [];
  let depth = 1;
  let expectingColStart = true;

  while (depth > 0) {
    await skipWsAndComments(s);
    const b = await s.peek(0);
    if (b === -1) return null;

    if (b === CH_RPAREN) {
      s.advance(1);
      depth -= 1;
      continue;
    }

    if (depth === 1 && expectingColStart) {
      expectingColStart = false;
      const ident = await readIdentifier(s, scratch);
      if (ident && !NON_COLUMN_KEYWORDS.has(ident.toLowerCase())) {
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
      await skipSingleQuoted(s);
    } else if (b === CH_DQUOTE) {
      s.advance(1);
      await skipDoubleQuoted(s);
    } else if (b === CH_BACKTICK) {
      s.advance(1);
      await skipBacktick(s);
    } else {
      s.advance(1);
    }
  }

  // Read table options up to ';' to detect DEFAULT CHARSET.
  scratch.reset();
  while (true) {
    const b = await s.next();
    if (b === -1 || b === CH_SEMI) break;
    if (b === CH_SQUOTE) {
      await skipSingleQuoted(s);
    } else if (b === CH_DQUOTE) {
      await skipDoubleQuoted(s);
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

  return { name: tableName.toLowerCase(), columns, charset };
}

// ---------------------------------------------------------------------------------------------
// INSERT value & tuple parser
// ---------------------------------------------------------------------------------------------

type ValueParseResult = { ok: true; value: string | null } | { ok: false; message: string };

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
      scratch.push(esc);
      break;
  }
}

async function readDoubleQuoted(
  s: ByteStream,
  scratch: ByteBuf,
  charset: 'latin1' | 'utf8',
): Promise<string | null> {
  scratch.reset();
  while (true) {
    const c = await s.next();
    if (c === -1) return null;
    if (c === CH_BSLASH) {
      const esc = await s.next();
      if (esc === -1) return null;
      pushEscapedByte(scratch, esc);
      continue;
    }
    if (c === CH_DQUOTE) {
      if ((await s.peek(0)) === CH_DQUOTE) {
        s.advance(1);
        scratch.push(CH_DQUOTE);
        continue;
      }
      return decodeBytes(scratch.slice(), charset);
    }
    scratch.push(c);
  }
}

/** Skips to the end of a malformed tuple (`)` at depth 0, or `;`/EOF) so subsequent tuples survive. */
async function skipToTupleEnd(s: ByteStream): Promise<void> {
  let depth = 1;
  while (depth > 0) {
    const b = await s.peek(0);
    if (b === -1 || b === CH_SEMI) return;
    s.advance(1);
    if (b === CH_SQUOTE) {
      await skipSingleQuoted(s);
    } else if (b === CH_DQUOTE) {
      await skipDoubleQuoted(s);
    } else if (b === CH_BACKTICK) {
      await skipBacktick(s);
    } else if (b === CH_LPAREN) {
      depth += 1;
    } else if (b === CH_RPAREN) {
      depth -= 1;
    }
  }
}

async function readSqlValue(
  s: ByteStream,
  scratch: ByteBuf,
  charset: 'latin1' | 'utf8',
): Promise<ValueParseResult> {
  await skipWsAndComments(s);
  const b = await s.peek(0);
  if (b === -1) return { ok: false, message: 'Unexpected end of file inside VALUES tuple' };

  // Single-quoted string (with MySQL adjacent-string concatenation: `'a' 'b'` -> `'ab'`)
  if (b === CH_SQUOTE) {
    s.advance(1);
    let val = await readSingleQuoted(s, scratch, charset);
    if (val === null) return { ok: false, message: 'Unterminated string literal' };
    while (true) {
      await skipWsAndComments(s);
      if ((await s.peek(0)) !== CH_SQUOTE) break;
      s.advance(1);
      const more = await readSingleQuoted(s, scratch, charset);
      if (more === null) return { ok: false, message: 'Unterminated adjacent string literal' };
      val += more;
    }
    return { ok: true, value: val };
  }

  // Double-quoted string (ANSI mode / rare dumps; reuses escape table & adjacent concatenation)
  if (b === CH_DQUOTE) {
    s.advance(1);
    let val = await readDoubleQuoted(s, scratch, charset);
    if (val === null) return { ok: false, message: 'Unterminated double-quoted string' };
    while (true) {
      await skipWsAndComments(s);
      if ((await s.peek(0)) !== CH_DQUOTE) break;
      s.advance(1);
      const more = await readDoubleQuoted(s, scratch, charset);
      if (more === null)
        return { ok: false, message: 'Unterminated adjacent double-quoted string' };
      val += more;
    }
    return { ok: true, value: val };
  }

  // Charset introducer (`_binary '...'`, `_utf8mb4 '...'`, `_latin1 '...'`)
  if (b === 95) {
    // '_'
    const introducer = await readIdentifier(s, scratch);
    await skipWsAndComments(s);
    if ((await s.peek(0)) === CH_SQUOTE) {
      s.advance(1);
      const introLower = introducer.toLowerCase();
      const targetCharset: 'latin1' | 'utf8' =
        introLower === '_latin1' || introLower === '_binary' ? 'latin1' : 'utf8';
      const val = await readSingleQuoted(s, scratch, targetCharset);
      if (val === null) return { ok: false, message: `Unterminated ${introducer} literal` };
      return { ok: true, value: val };
    }
    return { ok: true, value: introducer };
  }

  // Hex / bit string literal (`X'...'`, `x'...'`, `b'...'`, `B'...'`)
  if (b === 88 || b === 120 || b === 66 || b === 98) {
    if ((await s.peek(1)) === CH_SQUOTE) {
      const prefix = String.fromCharCode(b);
      s.advance(2);
      const val = await readSingleQuoted(s, scratch, 'utf8');
      if (val === null) return { ok: false, message: `Unterminated ${prefix}'...' literal` };
      return { ok: true, value: `${prefix}'${val}'` };
    }
  }

  // Bare token: NULL, number (-123, 316.6666, 0x1a2b), TRUE, FALSE, DEFAULT, etc.
  scratch.reset();
  while (true) {
    const c = await s.peek(0);
    if (c === -1 || c === CH_COMMA || c === CH_RPAREN || isWs(c) || c === CH_SEMI) break;
    s.advance(1);
    scratch.push(c);
  }
  const token = utf8Decoder.decode(scratch.slice());
  if (!token) {
    return {
      ok: false,
      message: `Unexpected character '${String.fromCharCode(b)}' in VALUES tuple`,
    };
  }
  if (token.toUpperCase() === 'NULL') {
    return { ok: true, value: null };
  }
  return { ok: true, value: token };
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

/**
 * Streams a MySQL dump, yielding `{ table, row }` for each row in `options.tables`.
 * All other tables are skipped without allocating row objects.
 */
export async function* readDumpTables(
  source: SqlDumpSource,
  options: ReadDumpOptions,
): AsyncGenerator<DumpRowEvent> {
  const wantedTables = new Set<string>();
  for (const t of options.tables) wantedTables.add(t.toLowerCase());

  const stream = new ByteStream(source, {
    chunkSize: options.chunkSize ?? DEFAULT_CHUNK_SIZE,
    timeZone: options.timeZone ?? DEFAULT_LEGACY_TIME_ZONE,
    onProgress: options.onProgress,
    onChunk: options.onChunk,
    onHeader: options.onHeader,
    onFooter: options.onFooter,
  });

  const schemas = new Map<string, TableSchema>();
  const scratch = new ByteBuf();

  while (true) {
    await skipWsAndComments(stream);
    const b = await stream.peek(0);
    if (b === -1) break;
    if (b === CH_SEMI) {
      stream.advance(1);
      continue;
    }

    const stmtOffset = stream.offset;
    const firstWord = (await readIdentifier(stream, scratch)).toLowerCase();

    if (firstWord === 'create') {
      const schema = await parseCreateTable(stream, scratch);
      if (schema) {
        schemas.set(schema.name, schema);
        options.onSchema?.(schema);
      }
      continue;
    }

    if (firstWord === 'insert' || firstWord === 'replace') {
      await skipWsAndComments(stream);
      let nextWord = (await readIdentifier(stream, scratch)).toLowerCase();
      if (nextWord === 'low_priority' || nextWord === 'delayed' || nextWord === 'high_priority') {
        await skipWsAndComments(stream);
        nextWord = (await readIdentifier(stream, scratch)).toLowerCase();
      }
      if (nextWord === 'ignore') {
        await skipWsAndComments(stream);
        nextWord = (await readIdentifier(stream, scratch)).toLowerCase();
      }
      let tableName: string;
      if (nextWord === 'into') {
        await skipWsAndComments(stream);
        tableName = (await readTableName(stream, scratch)).toLowerCase();
      } else {
        // `INSERT table_name ...` (INTO omitted)
        await skipWsAndComments(stream);
        if ((await stream.peek(0)) === CH_DOT) {
          stream.advance(1);
          await skipWsAndComments(stream);
          tableName = (await readIdentifier(stream, scratch)).toLowerCase();
        } else {
          tableName = nextWord;
        }
      }

      if (!tableName || !wantedTables.has(tableName)) {
        await skipUntilSemicolon(stream);
        continue;
      }

      const tableSchema = schemas.get(tableName);
      const charset: 'latin1' | 'utf8' = tableSchema?.charset ?? 'utf8';

      await skipWsAndComments(stream);
      let columns: string[];
      if ((await stream.peek(0)) === CH_LPAREN) {
        // Explicit column list: (`col1`, `col2`, ...)
        stream.advance(1);
        columns = [];
        let badColList = false;
        while (true) {
          await skipWsAndComments(stream);
          const col = await readIdentifier(stream, scratch);
          if (!col) {
            badColList = true;
            break;
          }
          columns.push(col);
          await skipWsAndComments(stream);
          const sep = await stream.peek(0);
          if (sep === CH_COMMA) {
            stream.advance(1);
            continue;
          }
          if (sep === CH_RPAREN) {
            stream.advance(1);
            break;
          }
          badColList = true;
          break;
        }
        if (badColList) {
          options.onWarning?.({
            code: 'malformed_insert_columns',
            message: `Malformed column list in INSERT INTO ${tableName}`,
            offset: stmtOffset,
            table: tableName,
          });
          await skipUntilSemicolon(stream);
          continue;
        }
      } else if (tableSchema && tableSchema.columns.length > 0) {
        columns = tableSchema.columns;
      } else {
        options.onWarning?.({
          code: 'missing_table_schema',
          message: `INSERT INTO ${tableName} has no column list and no prior CREATE TABLE`,
          offset: stmtOffset,
          table: tableName,
        });
        await skipUntilSemicolon(stream);
        continue;
      }

      await skipWsAndComments(stream);
      const valuesKw = (await readIdentifier(stream, scratch)).toLowerCase();
      if (valuesKw !== 'values' && valuesKw !== 'value') {
        options.onWarning?.({
          code: 'unexpected_insert_keyword',
          message: `Expected VALUES in INSERT INTO ${tableName}, got "${valuesKw || '?'}"`,
          offset: stmtOffset,
          table: tableName,
        });
        await skipUntilSemicolon(stream);
        continue;
      }

      // Stream tuples: (v1, v2, ...), (v1, v2, ...);
      const lowerColumns = columns.map((c) => c.toLowerCase());
      let droppedRows = 0;
      while (true) {
        await skipWsAndComments(stream);
        const tupleOffset = stream.offset;
        const open = await stream.peek(0);
        if (open !== CH_LPAREN) {
          droppedRows += 1;
          options.onWarning?.({
            code: 'malformed_tuple',
            message: `Expected '(' starting row tuple in ${tableName} (${String(droppedRows)} row(s) skipped so far)`,
            offset: tupleOffset,
            table: tableName,
          });
          // Skip to next top-level ',' or ';' so subsequent tuples can still be read
          while (true) {
            const c = await stream.peek(0);
            if (c === -1 || c === CH_SEMI || c === CH_COMMA) break;
            stream.advance(1);
            if (c === CH_SQUOTE) await skipSingleQuoted(stream);
            else if (c === CH_DQUOTE) await skipDoubleQuoted(stream);
          }
          if ((await stream.peek(0)) === CH_COMMA) {
            stream.advance(1);
            continue;
          }
          await skipUntilSemicolon(stream);
          break;
        }
        stream.advance(1);

        const values: Array<string | null> = [];
        let tupleFailed = false;
        while (true) {
          const parsed = await readSqlValue(stream, scratch, charset);
          if (!parsed.ok) {
            droppedRows += 1;
            options.onWarning?.({
              code: 'malformed_value',
              message: `${parsed.message} in ${tableName} (${String(droppedRows)} row(s) skipped)`,
              offset: stream.offset,
              table: tableName,
            });
            tupleFailed = true;
            break;
          }
          values.push(parsed.value);
          await skipWsAndComments(stream);
          const sep = await stream.peek(0);
          if (sep === CH_COMMA) {
            stream.advance(1);
            continue;
          }
          if (sep === CH_RPAREN) {
            stream.advance(1);
            break;
          }
          droppedRows += 1;
          options.onWarning?.({
            code: 'malformed_tuple_end',
            message: `Expected ',' or ')' inside VALUES tuple in ${tableName} (${String(droppedRows)} row(s) skipped)`,
            offset: stream.offset,
            table: tableName,
          });
          tupleFailed = true;
          break;
        }

        if (tupleFailed) {
          await skipToTupleEnd(stream);
          await skipWsAndComments(stream);
          const nextAfterBad = await stream.peek(0);
          if (nextAfterBad === -1) {
            options.onWarning?.({
              code: 'truncated_or_unbalanced_quote',
              message: `The file may be cut off or damaged after byte ${String(tupleOffset)}; later data could not be read`,
              offset: tupleOffset,
              table: tableName,
            });
            break;
          }
          if (nextAfterBad === CH_COMMA) {
            stream.advance(1);
            continue;
          }
          await skipUntilSemicolon(stream);
          break;
        }

        if (values.length !== lowerColumns.length) {
          droppedRows += 1;
          options.onWarning?.({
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
          yield { table: tableName, row };
        }

        await skipWsAndComments(stream);
        const after = await stream.peek(0);
        if (after === CH_COMMA) {
          stream.advance(1);
          continue;
        }
        if (after === CH_SEMI) {
          stream.advance(1);
          break;
        }
        if (after === -1) break;
        // e.g. ON DUPLICATE KEY UPDATE ... or unexpected trailing tokens
        const maybeOn = (await readIdentifier(stream, scratch)).toLowerCase();
        if (maybeOn === 'on') {
          await skipUntilSemicolon(stream);
          break;
        }
        droppedRows += 1;
        options.onWarning?.({
          code: 'unexpected_after_tuple',
          message: `Unexpected token "${maybeOn || '?'}" after tuple in ${tableName} (${String(droppedRows)} row(s) skipped)`,
          offset: stream.offset,
          table: tableName,
        });
        while (true) {
          const c = await stream.peek(0);
          if (c === -1 || c === CH_SEMI || c === CH_COMMA) break;
          stream.advance(1);
          if (c === CH_SQUOTE) await skipSingleQuoted(stream);
          else if (c === CH_DQUOTE) await skipDoubleQuoted(stream);
        }
        if ((await stream.peek(0)) === CH_COMMA) {
          stream.advance(1);
          continue;
        }
        await skipUntilSemicolon(stream);
        break;
      }
      continue;
    }

    // Any other statement (SET, LOCK TABLES, UNLOCK TABLES, DROP, ALTER, USE, etc.): skip safely.
    if (!firstWord) {
      // Unexpected punctuation outside a statement — advance one byte and skip to ';'
      options.onWarning?.({
        code: 'unexpected_statement',
        message: `Unexpected token at byte offset ${String(stmtOffset)}`,
        offset: stmtOffset,
      });
      stream.advance(1);
    }
    await skipUntilSemicolon(stream);
  }
}
