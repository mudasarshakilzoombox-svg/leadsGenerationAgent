import { createInterface } from 'node:readline';
import { fakeMailInboxKey, type FileStorage } from '../../../platform/files/index.js';

// The fake mailboxes' inboxes (INTEGRATIONS_MODE=fake only, ADR-0063): test messages delivered by
// tests, the dev CLI (`dev:inbound`) and the Gate 3 chaos run, numbered like IMAP UIDs from 101
// (the UIDNEXT a fake mailbox reports when it connects).

export const FAKE_INBOX_FIRST_UID = 101;

export interface FakeInboxMessage {
  uid: number;
  raw: Buffer;
  receivedAt: Date;
}

export interface FakeInboxStore {
  /** Adds a message; returns its UID. */
  deliver(mailboxId: string, raw: Buffer, receivedAt?: Date): Promise<number>;
  /** Messages with a UID ≥ `fromUid`, oldest first. */
  list(mailboxId: string, fromUid: number): Promise<FakeInboxMessage[]>;
  /** The UID the next delivered message gets. */
  uidNext(mailboxId: string): Promise<number>;
}

export class MemoryInboxStore implements FakeInboxStore {
  private readonly boxes = new Map<string, FakeInboxMessage[]>();

  deliver(mailboxId: string, raw: Buffer, receivedAt: Date = new Date()): Promise<number> {
    const box = this.boxes.get(mailboxId) ?? [];
    const uid = FAKE_INBOX_FIRST_UID + box.length;
    box.push({ uid, raw, receivedAt });
    this.boxes.set(mailboxId, box);
    return Promise.resolve(uid);
  }

  list(mailboxId: string, fromUid: number): Promise<FakeInboxMessage[]> {
    return Promise.resolve((this.boxes.get(mailboxId) ?? []).filter((m) => m.uid >= fromUid));
  }

  uidNext(mailboxId: string): Promise<number> {
    return Promise.resolve(FAKE_INBOX_FIRST_UID + (this.boxes.get(mailboxId)?.length ?? 0));
  }
}

/** One JSONL file per mailbox in file storage, so dev and the chaos run survive restarts. */
export class FileInboxStore implements FakeInboxStore {
  constructor(private readonly files: FileStorage) {}

  async deliver(mailboxId: string, raw: Buffer, receivedAt: Date = new Date()): Promise<number> {
    const uid = await this.uidNext(mailboxId);
    await this.files.append(
      fakeMailInboxKey(mailboxId),
      `${JSON.stringify({ uid, at: receivedAt.toISOString(), raw: raw.toString('base64') })}\n`,
    );
    return uid;
  }

  async list(mailboxId: string, fromUid: number): Promise<FakeInboxMessage[]> {
    const out: FakeInboxMessage[] = [];
    for await (const m of this.read(mailboxId)) if (m.uid >= fromUid) out.push(m);
    return out;
  }

  async uidNext(mailboxId: string): Promise<number> {
    let next = FAKE_INBOX_FIRST_UID;
    for await (const m of this.read(mailboxId)) next = Math.max(next, m.uid + 1);
    return next;
  }

  private async *read(mailboxId: string): AsyncGenerator<FakeInboxMessage> {
    const key = fakeMailInboxKey(mailboxId);
    if (!(await this.files.exists(key))) return;
    const lines = createInterface({ input: await this.files.get(key), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      try {
        const v = JSON.parse(line) as { uid?: unknown; at?: unknown; raw?: unknown };
        if (typeof v.uid !== 'number' || typeof v.raw !== 'string') continue;
        yield {
          uid: v.uid,
          raw: Buffer.from(v.raw, 'base64'),
          receivedAt: new Date(typeof v.at === 'string' ? v.at : Date.now()),
        };
      } catch {
        // a torn last line after a crash: ignore it
      }
    }
  }
}
