import type { Readable } from 'node:stream';

/**
 * Private file storage (ADR-0030, ADR-0048): CSV imports and their error reports, plus the
 * erasure journal (ADR-0059). Keys are made by us only (`ws/{workspaceId}/{purpose}/{uuid}.csv`,
 * `system/erasure-journal/{yyyy-mm}.jsonl`); a user's file name never reaches a path.
 * The local adapter backs it today (a volume shared by api and worker); an S3-compatible adapter
 * can replace it without changing callers.
 */
export interface StoredFile {
  size: number;
  /** Hex SHA-256 of the bytes as stored. */
  sha256: string;
}

export interface FileStorage {
  /**
   * Streams `source` to `key`. Rejects with FileTooLargeError past `maxBytes` (nothing is left
   * behind). The write is atomic: readers see the whole file or none.
   */
  put(key: string, source: Readable, options?: { maxBytes?: number }): Promise<StoredFile>;
  /**
   * Appends text to `key`, creating it if needed (error reports written batch by batch). Not
   * atomic across calls: readers dedupe by row (ADR-0048).
   */
  append(key: string, text: string): Promise<void>;
  get(key: string): Promise<Readable>;
  exists(key: string): Promise<boolean>;
  /** No-op when the file is already gone. */
  delete(key: string): Promise<void>;
  /** Deletes every file under a prefix such as `ws/{workspaceId}/` (workspace purge). */
  deletePrefix(prefix: string): Promise<void>;
}

export const FILE_STORAGE = Symbol('FILE_STORAGE');

export class FileTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`File is larger than ${maxBytes} bytes`);
    this.name = 'FileTooLargeError';
  }
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const KEY = new RegExp(`^ws/${UUID}/(imports|reports)/${UUID}\\.csv$`);
/**
 * System files outside every workspace prefix: the erasure journal (ADR-0059), one file per
 * month, and the fake mailboxes' "Sent folders" and inboxes (INTEGRATIONS_MODE=fake only,
 * ADR-0060, ADR-0063).
 */
const SYSTEM_KEY = new RegExp(
  `^system/(erasure-journal/\\d{4}-(0[1-9]|1[0-2])|fake-mail/${UUID}(\\.inbox)?)\\.jsonl$`,
);
const PREFIX = new RegExp(`^ws/${UUID}/$`);

export type FilePurpose = 'imports' | 'reports';

/** The only way keys are made. */
export function fileKey(workspaceId: string, purpose: FilePurpose, fileId: string): string {
  const key = `ws/${workspaceId}/${purpose}/${fileId}.csv`;
  assertFileKey(key);
  return key;
}

export function assertFileKey(key: string): void {
  if (!KEY.test(key) && !SYSTEM_KEY.test(key)) throw new Error('Invalid file key');
}

/**
 * The erasure journal file for a month (`2026-12`). It holds hash-only lines and lives outside
 * the database, so erasures can be re-applied after a database restore (ADR-0059).
 */
export function erasureJournalKey(month: string): string {
  const key = `system/erasure-journal/${month}.jsonl`;
  assertFileKey(key);
  return key;
}

/** The inbox of one fake mailbox: raw test messages, numbered like IMAP UIDs (ADR-0063). */
export function fakeMailInboxKey(mailboxId: string): string {
  const key = `system/fake-mail/${mailboxId}.inbox.jsonl`;
  assertFileKey(key);
  return key;
}

/** The "Sent folder" of one fake mailbox: Message-IDs only (fake mode, ADR-0060). */
export function fakeMailSentKey(mailboxId: string): string {
  const key = `system/fake-mail/${mailboxId}.jsonl`;
  assertFileKey(key);
  return key;
}

export function assertFilePrefix(prefix: string): void {
  if (!PREFIX.test(prefix)) throw new Error('Invalid file prefix');
}
