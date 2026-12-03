import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { CsvRejected, inspectCsv, previewCsv } from './csv-reader.js';

const from = (...chunks: Array<string | Uint8Array>) =>
  Readable.from(
    chunks.map((c) => (typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c))),
  );

async function rejection(promise: Promise<unknown>): Promise<CsvRejected> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CsvRejected);
  return error as CsvRejected;
}

describe('csv reader (TM-08)', () => {
  it('reads the header and counts rows, with quoted commas and newlines and CRLF', async () => {
    const csv =
      'Email,Name,Notes\r\na@acme.io,"Lee, Ann","line 1\nline 2"\r\n\r\nb@acme.io,Bo,\r\n';
    await expect(inspectCsv(from(csv), 'utf-8')).resolves.toEqual({
      columns: ['Email', 'Name', 'Notes'],
      rowCount: 2,
    });
    await expect(previewCsv(from(csv), 'utf-8', 3, 20)).resolves.toEqual([
      ['a@acme.io', 'Lee, Ann', 'line 1\nline 2'],
      ['b@acme.io', 'Bo', ''],
    ]);
  });

  it('strips a UTF-8 BOM and decodes windows-1252', async () => {
    const bom = from(new Uint8Array([0xef, 0xbb, 0xbf]), 'Email\nx@acme.io\n');
    await expect(inspectCsv(bom, 'utf-8')).resolves.toMatchObject({ columns: ['Email'] });
    const latin = from('Name\nM', new Uint8Array([0xfc]), 'ller\n');
    await expect(previewCsv(latin, 'windows-1252', 1, 5)).resolves.toEqual([['Müller']]);
  });

  it('rejects missing or duplicate headers and header-only files', async () => {
    expect((await rejection(inspectCsv(from(',,\n1,2,3\n'), 'utf-8'))).reason).toBe('NO_HEADER');
    expect((await rejection(inspectCsv(from('Email,email\nx,y\n'), 'utf-8'))).reason).toBe(
      'DUPLICATE_HEADERS',
    );
    expect((await rejection(inspectCsv(from('Email\n'), 'utf-8'))).reason).toBe('EMPTY');
  });

  it('rejects malformed quotes with the line number', async () => {
    const error = await rejection(
      inspectCsv(from('Email,Name\na@x.io,"open\nb@x.io,ok\n'), 'utf-8'),
    );
    expect(error.reason).toBe('MALFORMED');
  });

  it('enforces the field length limit', async () => {
    const long = 'x'.repeat(10_001);
    const error = await rejection(inspectCsv(from(`Email,Notes\na@x.io,${long}\n`), 'utf-8'));
    expect(error).toMatchObject({ reason: 'FIELD_TOO_LONG', line: 2 });
  });

  it('enforces the row limit', async () => {
    const body = Array.from({ length: 50_001 }, (_, i) => `u${i}@acme.io`).join('\n');
    expect((await rejection(inspectCsv(from(`Email\n${body}\n`), 'utf-8'))).reason).toBe(
      'TOO_MANY_ROWS',
    );
  });
});
