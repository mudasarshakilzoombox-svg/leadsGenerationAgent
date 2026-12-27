import { createInterface } from 'node:readline';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  erasureJournalKey,
  FILE_STORAGE,
  type FileStorage,
} from '../../../platform/files/index.js';

/**
 * One completed erasure, written outside the database so it survives a database restore
 * (13-backup-recovery §5, ADR-0059). Hash-only: the address itself is never written.
 */
export interface ErasureJournalEntry {
  v: 1;
  workspaceId: string;
  /** Hex HMAC-SHA256 of the normalized address (`suppressions.email_hash`). */
  emailHash: string;
  requestId: string | null;
  completedAt: string;
}

const EntrySchema = z.strictObject({
  v: z.literal(1),
  workspaceId: z.uuid(),
  emailHash: z.string().regex(/^[0-9a-f]{64}$/),
  requestId: z.uuid().nullable(),
  completedAt: z.iso.datetime(),
});

/** Parses one journal line; null for a blank, torn or foreign line (appends are not atomic). */
export function parseJournalLine(line: string): ErasureJournalEntry | null {
  const text = line.trim();
  if (!text) return null;
  try {
    const parsed = EntrySchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** `2026-12` for every month from `since` to `until`, oldest first (UTC). */
export function journalMonths(since: Date, until: Date): string[] {
  const months: string[] = [];
  const d = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), 1));
  while (d.getTime() <= until.getTime()) {
    months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return months;
}

@Injectable()
export class ErasureJournal {
  constructor(@Inject(FILE_STORAGE) private readonly files: FileStorage) {}

  async append(entry: Omit<ErasureJournalEntry, 'v'>): Promise<void> {
    const line: ErasureJournalEntry = { v: 1, ...entry };
    await this.files.append(
      erasureJournalKey(entry.completedAt.slice(0, 7)),
      `${JSON.stringify(line)}\n`,
    );
  }

  /** Entries completed at or after `since`, oldest month first. Unreadable lines are skipped. */
  async *read(since: Date, until = new Date()): AsyncGenerator<ErasureJournalEntry> {
    for (const month of journalMonths(since, until)) {
      const key = erasureJournalKey(month);
      if (!(await this.files.exists(key))) continue;
      const lines = createInterface({ input: await this.files.get(key), crlfDelay: Infinity });
      for await (const line of lines) {
        const entry = parseJournalLine(line);
        if (entry && new Date(entry.completedAt).getTime() >= since.getTime()) yield entry;
      }
    }
  }
}
