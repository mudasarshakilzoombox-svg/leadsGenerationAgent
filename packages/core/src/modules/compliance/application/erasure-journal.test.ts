import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalFileStorage } from '../../../platform/files/index.js';
import { ErasureJournal, journalMonths, parseJournalLine } from './erasure-journal.js';

const WS = '0190f5e0-0000-7000-8000-000000000001';
const REQ = '0190f5e0-0000-7000-8000-000000000002';
const HASH = 'ab'.repeat(32);

describe('parseJournalLine', () => {
  it('reads a valid line', () => {
    const line = JSON.stringify({
      v: 1,
      workspaceId: WS,
      emailHash: HASH,
      requestId: REQ,
      completedAt: '2026-12-08T10:00:00.000Z',
    });
    expect(parseJournalLine(line)).toMatchObject({ workspaceId: WS, emailHash: HASH });
  });

  it('skips blank, torn and foreign lines', () => {
    expect(parseJournalLine('')).toBeNull();
    expect(parseJournalLine('{"v":1,"workspaceId":')).toBeNull();
    expect(parseJournalLine('{"v":2}')).toBeNull();
    // An address must never be accepted in place of the hash.
    expect(
      parseJournalLine(
        JSON.stringify({
          v: 1,
          workspaceId: WS,
          emailHash: 'jane@acme.com',
          requestId: null,
          completedAt: '2026-12-08T10:00:00.000Z',
        }),
      ),
    ).toBeNull();
  });
});

describe('journalMonths', () => {
  it('lists every month across a year boundary', () => {
    expect(
      journalMonths(new Date('2026-11-20T00:00:00Z'), new Date('2027-02-01T00:00:00Z')),
    ).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
  });
});

describe('ErasureJournal', () => {
  let root: string;
  let journal: ErasureJournal;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'lga-journal-'));
    journal = new ErasureJournal(new LocalFileStorage(root));
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  it('reads back the entries completed since a time, across months', async () => {
    const entry = (completedAt: string) => ({
      workspaceId: WS,
      emailHash: HASH,
      requestId: null,
      completedAt,
    });
    await journal.append(entry('2026-11-30T23:00:00.000Z'));
    await journal.append(entry('2026-12-02T08:00:00.000Z'));
    await journal.append(entry('2026-12-05T08:00:00.000Z'));
    const read = [];
    for await (const e of journal.read(
      new Date('2026-12-01T00:00:00Z'),
      new Date('2026-12-31T00:00:00Z'),
    )) {
      read.push(e.completedAt);
    }
    expect(read).toEqual(['2026-12-02T08:00:00.000Z', '2026-12-05T08:00:00.000Z']);
  });
});
