import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { restoreCutoff } from '../domain/index.js';

const BATCH = 500;

/**
 * `records-deleted-purge` (ADR-0049, owner decision 2026-12-03): contacts and companies deleted
 * more than 30 days ago are deleted for good, in bounded batches (contacts first; their leads,
 * list memberships and field provenance cascade). A contact with outreach history (recipients,
 * messages, conversations, unsubscribes, meetings; Phase 3+) is kept until the data-subject and
 * retention rules (CMP-04/05) handle it, so a purge never breaks those references.
 */
@Injectable()
export class RecordsDeletedPurgeReconciler implements Reconciler {
  readonly key = 'records-deleted-purge';
  readonly description = 'Permanently delete contacts and companies deleted over 30 days ago';

  constructor(private readonly prisma: PrismaService) {}

  async run(): Promise<ReconcileResult> {
    const cutoff = restoreCutoff(new Date());
    const contacts = await this.prisma.contact.findMany({
      where: {
        deletedAt: { lt: cutoff },
        campaignRecipients: { none: {} },
        conversations: { none: {} },
        messages: { none: {} },
        messageEvents: { none: {} },
        unsubscribes: { none: {} },
        meetings: { none: {} },
        leads: { none: { OR: [{ campaignRecipients: { some: {} } }, { meetings: { some: {} } }] } },
      },
      select: { id: true, workspaceId: true },
      orderBy: { deletedAt: 'asc' },
      take: BATCH,
    });
    let acted = 0;
    if (contacts.length > 0) {
      acted += (
        await this.prisma.contact.deleteMany({
          where: { id: { in: contacts.map((c) => c.id) }, deletedAt: { lt: cutoff } },
        })
      ).count;
    }
    // A company goes once no contact (active or deleted) points at it.
    const companies = await this.prisma.company.findMany({
      where: { deletedAt: { lt: cutoff }, contacts: { none: {} } },
      select: { id: true },
      orderBy: { deletedAt: 'asc' },
      take: BATCH,
    });
    if (companies.length > 0) {
      acted += (
        await this.prisma.company.deleteMany({
          where: { id: { in: companies.map((c) => c.id) }, deletedAt: { lt: cutoff } },
        })
      ).count;
    }
    return { examined: contacts.length + companies.length, acted };
  }
}
