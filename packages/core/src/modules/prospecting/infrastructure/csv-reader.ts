import { type Readable, Transform } from 'node:stream';
import {
  IMPORT_MAX_COLUMNS,
  IMPORT_MAX_FIELD_CHARS,
  IMPORT_MAX_ROW_BYTES,
  IMPORT_MAX_ROWS,
} from '@lga/contracts';
import { CsvError, parse } from 'csv-parse';
import type { CsvEncoding } from '../domain/index.js';

// Streaming CSV reading for imports (ADR-0030, TM-08): bounded memory, row and field limits, the
// encoding found at upload. `csv-parse` handles quoting, CRLF and the UTF-8 BOM.

export type CsvRejectReason =
  | 'EMPTY'
  | 'NO_HEADER'
  | 'DUPLICATE_HEADERS'
  | 'TOO_MANY_ROWS'
  | 'TOO_MANY_COLUMNS'
  | 'FIELD_TOO_LONG'
  | 'ROW_TOO_LARGE'
  | 'MALFORMED';

export class CsvRejected extends Error {
  constructor(
    readonly reason: CsvRejectReason,
    readonly line: number | null = null,
  ) {
    super(`CSV rejected: ${reason}${line ? ` at line ${line}` : ''}`);
    this.name = 'CsvRejected';
  }
}

/** windows-1252 → UTF-8 (UTF-8 passes through untouched). */
function decoder(encoding: CsvEncoding): Transform {
  if (encoding === 'utf-8') {
    return new Transform({ transform: (chunk, _e, cb) => cb(null, chunk) });
  }
  const text = new TextDecoder('windows-1252');
  return new Transform({
    transform(chunk: Buffer, _e, cb) {
      cb(null, Buffer.from(text.decode(chunk, { stream: true }), 'utf8'));
    },
    flush(cb) {
      cb(null, Buffer.from(text.decode(), 'utf8'));
    },
  });
}

export interface CsvRecord {
  cells: string[];
  /** Line where the record ends (1-based, header = line 1). */
  line: number;
}

/** Every record of the file, header first. Destroys the source when the caller stops early. */
export async function* readCsv(source: Readable, encoding: CsvEncoding): AsyncGenerator<CsvRecord> {
  const parser = parse({
    bom: true,
    relax_column_count: true,
    skip_empty_lines: true,
    max_record_size: IMPORT_MAX_ROW_BYTES,
    info: true,
  });
  const decode = decoder(encoding);
  const fail = (error: Error) => parser.destroy(error);
  source.on('error', fail);
  decode.on('error', fail);
  source.pipe(decode).pipe(parser);
  try {
    for await (const item of parser as AsyncIterable<{
      record: string[];
      info: { lines: number };
    }>) {
      yield { cells: item.record, line: item.info.lines };
    }
  } catch (error) {
    if (error instanceof CsvError) {
      const lines = (error as unknown as { lines?: unknown }).lines;
      const line = typeof lines === 'number' ? lines : null;
      throw new CsvRejected(
        error.code === 'CSV_MAX_RECORD_SIZE' ? 'ROW_TOO_LARGE' : 'MALFORMED',
        line,
      );
    }
    throw error;
  } finally {
    source.unpipe(decode);
    source.destroy();
    decode.destroy();
    parser.destroy();
  }
}

/** The header row: trimmed, non-empty, unique (case-insensitive), within the column limit. */
export function headerOf(cells: string[]): string[] {
  const columns = cells.map((c) => c.trim());
  if (columns.length === 0 || columns.every((c) => c === '')) throw new CsvRejected('NO_HEADER', 1);
  if (columns.length > IMPORT_MAX_COLUMNS) throw new CsvRejected('TOO_MANY_COLUMNS', 1);
  if (columns.some((c) => c === '' || c.length > 500)) throw new CsvRejected('NO_HEADER', 1);
  const seen = new Set<string>();
  for (const c of columns) {
    const key = c.toLowerCase();
    if (seen.has(key)) throw new CsvRejected('DUPLICATE_HEADERS', 1);
    seen.add(key);
  }
  return columns;
}

/**
 * One full streaming pass at upload: the header and the number of data rows, enforcing every
 * TM-08 limit (50,000 rows, 200 columns, 10,000 characters per field, 1 MB per row).
 */
export async function inspectCsv(
  source: Readable,
  encoding: CsvEncoding,
): Promise<{ columns: string[]; rowCount: number }> {
  let columns: string[] | null = null;
  let rowCount = 0;
  for await (const { cells, line } of readCsv(source, encoding)) {
    if (!columns) {
      columns = headerOf(cells);
      continue;
    }
    rowCount += 1;
    if (rowCount > IMPORT_MAX_ROWS) throw new CsvRejected('TOO_MANY_ROWS', line);
    if (cells.length > IMPORT_MAX_COLUMNS) throw new CsvRejected('TOO_MANY_COLUMNS', line);
    if (cells.some((c) => c.length > IMPORT_MAX_FIELD_CHARS))
      throw new CsvRejected('FIELD_TOO_LONG', line);
  }
  if (!columns) throw new CsvRejected('EMPTY');
  if (rowCount === 0) throw new CsvRejected('EMPTY', 1);
  return { columns, rowCount };
}

/** The first `count` data rows, padded or cut to the header's width. */
export async function previewCsv(
  source: Readable,
  encoding: CsvEncoding,
  width: number,
  count: number,
): Promise<string[][]> {
  const rows: string[][] = [];
  let header = true;
  for await (const { cells } of readCsv(source, encoding)) {
    if (header) {
      header = false;
      continue;
    }
    rows.push(Array.from({ length: width }, (_, i) => cells[i] ?? ''));
    if (rows.length >= count) break;
  }
  return rows;
}

export const CSV_REJECT_MESSAGES: Record<CsvRejectReason, string> = {
  EMPTY: 'The file has no data rows.',
  NO_HEADER: 'The first row must name every column (a header row).',
  DUPLICATE_HEADERS: 'Two columns have the same name. Rename one and upload again.',
  TOO_MANY_ROWS: `The file has more than ${IMPORT_MAX_ROWS.toLocaleString('en-US')} rows. Split it and upload the parts.`,
  TOO_MANY_COLUMNS: `The file has more than ${IMPORT_MAX_COLUMNS} columns.`,
  FIELD_TOO_LONG: `A value is longer than ${IMPORT_MAX_FIELD_CHARS.toLocaleString('en-US')} characters.`,
  ROW_TOO_LARGE: 'A row is larger than 1 MB.',
  MALFORMED: 'The file is not a valid CSV (check quotes and separators).',
};
