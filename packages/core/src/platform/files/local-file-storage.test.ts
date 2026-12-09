import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertFileKey, erasureJournalKey, fileKey, FileTooLargeError } from './file-storage.js';
import { LocalFileStorage, readableOf } from './local-file-storage.js';

const WS = '0195f000-0000-7000-8000-000200000001';
const FILE = '0195f000-0000-7000-8000-00000000a001';

describe('LocalFileStorage', () => {
  let root: string;
  let storage: LocalFileStorage;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'lga-files-'));
    storage = new LocalFileStorage(root);
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('stores, hashes, reads and deletes a file', async () => {
    const key = fileKey(WS, 'imports', FILE);
    const stored = await storage.put(key, readableOf('email\na@b.co\n'));
    expect(stored.size).toBe(13);
    expect(stored.sha256).toBe(createHash('sha256').update('email\na@b.co\n').digest('hex'));
    expect(await text(await storage.get(key))).toBe('email\na@b.co\n');
    expect(await storage.exists(key)).toBe(true);
    await storage.delete(key);
    expect(await storage.exists(key)).toBe(false);
    await storage.delete(key); // idempotent
  });

  it('refuses files over the limit and leaves nothing behind', async () => {
    const key = fileKey(WS, 'imports', FILE);
    await expect(
      storage.put(key, readableOf('x'.repeat(100)), { maxBytes: 10 }),
    ).rejects.toBeInstanceOf(FileTooLargeError);
    expect(await storage.exists(key)).toBe(false);
    const dir = path.join(root, 'ws', WS, 'imports');
    expect(await readdir(dir)).toEqual([]);
  });

  it('only accepts keys it makes, never user names or traversal', () => {
    expect(() => assertFileKey('ws/../etc/passwd')).toThrow();
    expect(() => assertFileKey(`ws/${WS}/imports/../../x.csv`)).toThrow();
    expect(() => assertFileKey(`ws/${WS}/imports/leads.csv`)).toThrow();
    expect(() => fileKey('not-a-uuid', 'imports', FILE)).toThrow();
    expect(fileKey(WS, 'reports', FILE)).toBe(`ws/${WS}/reports/${FILE}.csv`);
  });

  it('makes one erasure journal key per month and nothing else under system/', () => {
    expect(erasureJournalKey('2026-12')).toBe('system/erasure-journal/2026-12.jsonl');
    expect(() => erasureJournalKey('2026-13')).toThrow();
    expect(() => erasureJournalKey('../2026-12')).toThrow();
    expect(() => assertFileKey('system/erasure-journal/../../etc/passwd')).toThrow();
    expect(() => assertFileKey('system/other/2026-12.jsonl')).toThrow();
  });

  it('appends journal lines to the same month file', async () => {
    const key = erasureJournalKey('2026-12');
    await storage.append(key, '{"a":1}\n');
    await storage.append(key, '{"a":2}\n');
    const chunks: Buffer[] = [];
    for await (const c of await storage.get(key)) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('{"a":1}\n{"a":2}\n');
  });

  it('deletes a workspace prefix', async () => {
    await storage.put(fileKey(WS, 'imports', FILE), readableOf('a'));
    await storage.deletePrefix(`ws/${WS}/`);
    expect(await storage.exists(fileKey(WS, 'imports', FILE))).toBe(false);
    await expect(storage.deletePrefix('ws/')).rejects.toThrow();
  });
});
