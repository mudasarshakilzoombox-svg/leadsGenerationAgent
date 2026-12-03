import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, appendFile, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  assertFileKey,
  assertFilePrefix,
  type FileStorage,
  FileTooLargeError,
  type StoredFile,
} from './file-storage.js';

/** `<repo>/.data/files`, from both src/ and dist/ of packages/core. */
export const DEFAULT_FILE_STORAGE_DIR = path.resolve(
  import.meta.dirname,
  '../../../../../.data/files',
);

/**
 * FileStorage on a local directory (ADR-0048): in production the private `files` volume mounted
 * on api and worker only. Writes go to a temporary `.part` file and are renamed when complete,
 * so a reader never sees half a file. Every path is checked to stay under the root.
 */
export class LocalFileStorage implements FileStorage {
  private readonly root: string;

  constructor(root: string = DEFAULT_FILE_STORAGE_DIR) {
    this.root = path.resolve(root);
  }

  private resolve(relative: string): string {
    const full = path.resolve(this.root, relative);
    if (full !== this.root && !full.startsWith(this.root + path.sep)) {
      throw new Error('File path escapes the storage root');
    }
    return full;
  }

  async put(
    key: string,
    source: Readable,
    options: { maxBytes?: number } = {},
  ): Promise<StoredFile> {
    assertFileKey(key);
    const target = this.resolve(key);
    await mkdir(path.dirname(target), { recursive: true });
    const part = `${target}.${randomUUID()}.part`;
    const hash = createHash('sha256');
    let size = 0;
    const max = options.maxBytes ?? Number.POSITIVE_INFINITY;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > max) {
          callback(new FileTooLargeError(max));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(source, meter, createWriteStream(part, { flags: 'wx', mode: 0o600 }));
      await rename(part, target);
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
    return { size, sha256: hash.digest('hex') };
  }

  async append(key: string, text: string): Promise<void> {
    assertFileKey(key);
    const target = this.resolve(key);
    await mkdir(path.dirname(target), { recursive: true });
    await appendFile(target, text, { encoding: 'utf8', mode: 0o600 });
  }

  async get(key: string): Promise<Readable> {
    assertFileKey(key);
    const full = this.resolve(key);
    await access(full);
    return createReadStream(full);
  }

  async exists(key: string): Promise<boolean> {
    assertFileKey(key);
    try {
      await access(this.resolve(key));
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    assertFileKey(key);
    await rm(this.resolve(key), { force: true });
  }

  async deletePrefix(prefix: string): Promise<void> {
    assertFilePrefix(prefix);
    await rm(this.resolve(prefix), { recursive: true, force: true });
  }
}

/** A Readable over in-memory text, for tests and generated reports. */
export function readableOf(text: string | Buffer): Readable {
  return Readable.from([Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8')]);
}
