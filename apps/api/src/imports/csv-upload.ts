import type { Readable } from 'node:stream';
import { IMPORT_MAX_BYTES } from '@lga/contracts';
import { DomainError } from '@lga/core';
import busboy from 'busboy';
import type { Request } from 'express';

/**
 * One CSV file from a multipart request, streamed (ADR-0030, TM-08): no buffering, one file per
 * request, no other parts. busboy stops one byte past the limit (20 MB by default) so the reader can
 * reject the file as too large; the file name is display text only.
 */
export function singleFileUpload(
  req: Request,
  maxBytes: number = IMPORT_MAX_BYTES,
): Promise<{ fileName: string | undefined; stream: Readable }> {
  const type = req.headers['content-type'] ?? '';
  if (!type.toLowerCase().startsWith('multipart/form-data')) {
    return Promise.reject(
      new DomainError('VALIDATION_FAILED', 'Send the CSV as multipart/form-data (field "file").', {
        errors: [{ pointer: '/file', code: 'required', message: 'Choose a CSV file to upload.' }],
      }),
    );
  }
  return new Promise((resolve, reject) => {
    let parser: busboy.Busboy;
    try {
      parser = busboy({
        headers: req.headers,
        limits: { files: 1, fileSize: maxBytes + 1, fields: 4, parts: 5, fieldSize: 1024 },
      });
    } catch {
      reject(new DomainError('VALIDATION_FAILED', 'The upload could not be read. Try again.'));
      return;
    }
    let delivered: Readable | null = null;
    parser.on('file', (_field, stream, info) => {
      if (delivered) {
        stream.resume();
        return;
      }
      delivered = stream;
      resolve({ fileName: info.filename, stream });
    });
    parser.on('error', (error: unknown) => {
      if (delivered) delivered.destroy(error as Error);
      else reject(new DomainError('VALIDATION_FAILED', 'The upload could not be read. Try again.'));
    });
    parser.on('close', () => {
      if (!delivered) {
        reject(
          new DomainError('VALIDATION_FAILED', 'Choose a CSV file to upload.', {
            errors: [
              { pointer: '/file', code: 'required', message: 'Choose a CSV file to upload.' },
            ],
          }),
        );
      }
    });
    req.pipe(parser);
  });
}
