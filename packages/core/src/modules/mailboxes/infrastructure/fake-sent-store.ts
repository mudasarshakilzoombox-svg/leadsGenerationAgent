import { createInterface } from 'node:readline';
import { fakeMailSentKey, type FileStorage } from '../../../platform/files/index.js';
import type { FakeSentStore } from './fake-mailbox.provider.js';

/**
 * The fake mailboxes' "Sent folders" in file storage (INTEGRATIONS_MODE=fake only, ADR-0060): one
 * JSONL file of Message-IDs per mailbox. It outlives a worker crash or a Valkey flush, like a real
 * mail server, so the Gate 3 chaos run in fake mode exercises the real crash recovery.
 */
export class FileSentStore implements FakeSentStore {
  constructor(private readonly files: FileStorage) {}

  async add(mailboxId: string, rfcMessageId: string): Promise<void> {
    await this.files.append(
      fakeMailSentKey(mailboxId),
      `${JSON.stringify({ id: rfcMessageId })}\n`,
    );
  }

  async has(mailboxId: string, rfcMessageId: string): Promise<boolean> {
    const key = fakeMailSentKey(mailboxId);
    if (!(await this.files.exists(key))) return false;
    const lines = createInterface({ input: await this.files.get(key), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      try {
        if ((JSON.parse(line) as { id?: unknown }).id === rfcMessageId) return true;
      } catch {
        // a torn last line after a crash: ignore it
      }
    }
    return false;
  }
}
