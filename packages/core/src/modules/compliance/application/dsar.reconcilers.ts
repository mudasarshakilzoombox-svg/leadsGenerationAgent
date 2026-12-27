import { Injectable } from '@nestjs/common';
import { DSAR_ADDRESS_RETENTION_DAYS } from '@lga/contracts';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { ErasureJournal } from './erasure-journal.js';

const BATCH = 200;
const DAY_MS = 86_400_000;
/** Leaves the inline journal write of a just-completed erasure time to finish. */
const JOURNAL_GRACE_MS = 2 * 60 * 1000;

/**
 * `erasure-journal-pending` (ADR-0059): a completed erasure whose journal line was not written
 * (the file write failed after the commit) is written now, so a database restore can still
 * re-apply it. A line written twice is harmless: re-applying an erasure is idempotent.
 */
@Injectable()
export class ErasureJournalPendingReconciler implements Reconciler {
  readonly key = 'erasure-journal-pending';
  readonly description = 'Write completed erasures missing from the erasure journal';

  constructor(
    private readonly prisma: PrismaService,
    private readonly journal: ErasureJournal,
  ) {}

  async run(): Promise<ReconcileResult> {
    const rows = await this.prisma.dsarRequest.findMany({
      where: {
        type: 'ERASURE',
        status: 'COMPLETED',
        journaledAt: null,
        completedAt: { lt: new Date(Date.now() - JOURNAL_GRACE_MS) },
      },
      select: { id: true, workspaceId: true, requesterEmailHash: true, completedAt: true },
      orderBy: { completedAt: 'asc' },
      take: BATCH,
    });
    let acted = 0;
    for (const row of rows) {
      await this.journal.append({
        workspaceId: row.workspaceId,
        emailHash: Buffer.from(row.requesterEmailHash).toString('hex'),
        requestId: row.id,
        completedAt: row.completedAt!.toISOString(),
      });
      acted += (
        await this.prisma.dsarRequest.updateMany({
          where: { id: row.id, workspaceId: row.workspaceId, journaledAt: null },
          data: { journaledAt: new Date() },
        })
      ).count;
    }
    return { examined: rows.length, acted };
  }
}

/**
 * `dsar-address-purge` (owner decision 2026-12-08, ADR-0059): a closed request keeps the
 * requester's address (encrypted) for 30 days, then only its hash. An erasure clears it at once.
 */
@Injectable()
export class DsarAddressPurgeReconciler implements Reconciler {
  readonly key = 'dsar-address-purge';
  readonly description = 'Clear the address of data requests closed over 30 days ago';

  constructor(private readonly prisma: PrismaService) {}

  async run(): Promise<ReconcileResult> {
    const cutoff = new Date(Date.now() - DSAR_ADDRESS_RETENTION_DAYS * DAY_MS);
    const rows = await this.prisma.dsarRequest.findMany({
      where: {
        requesterEmailEncrypted: { not: null },
        OR: [
          { status: 'COMPLETED', completedAt: { lt: cutoff } },
          { status: 'REJECTED', rejectedAt: { lt: cutoff } },
        ],
      },
      select: { id: true },
      take: BATCH,
    });
    if (!rows.length) return { examined: 0, acted: 0 };
    const { count } = await this.prisma.dsarRequest.updateMany({
      where: { id: { in: rows.map((r) => r.id) }, requesterEmailEncrypted: { not: null } },
      data: {
        requesterEmailEncrypted: null,
        keyVersion: null,
        addressClearedAt: new Date(),
        rowVersion: { increment: 1 },
      },
    });
    return { examined: rows.length, acted: count };
  }
}
