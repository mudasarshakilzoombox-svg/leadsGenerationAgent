import { Injectable } from '@nestjs/common';
import type { TenantTx } from '../../../tenancy/tenant-client.js';

/**
 * The POSITIVE_REPLY message event (11-analytics §2, ADR-0065): one per enrollment, on the step
 * last sent, written by the inbox module when a reply is classified as positive and removed when
 * a person changes that.
 */
@Injectable()
export class ReplyEvents {
  async recordPositive(
    tx: TenantTx,
    s: { workspaceId: string; recipientIds: readonly string[]; messageId: string; at: Date },
  ): Promise<void> {
    const recipients = await tx.campaignRecipient.findMany({
      where: { workspaceId: s.workspaceId, id: { in: [...s.recipientIds] } },
      select: {
        id: true,
        campaignId: true,
        contactId: true,
        messages: {
          where: { direction: 'OUTBOUND', status: 'SENT' },
          orderBy: { sentAt: 'desc' },
          take: 1,
          select: { stepId: true, inboxConnectionId: true },
        },
      },
    });
    if (recipients.length === 0) return;
    await tx.messageEvent.createMany({
      data: recipients.map((r) => ({
        workspaceId: s.workspaceId,
        messageId: s.messageId,
        campaignId: r.campaignId,
        stepId: r.messages[0]?.stepId ?? null,
        recipientId: r.id,
        inboxConnectionId: r.messages[0]?.inboxConnectionId ?? null,
        contactId: r.contactId,
        type: 'POSITIVE_REPLY' as const,
        dedupeKey: `positive_${r.id}`,
        occurredAt: s.at,
      })),
      skipDuplicates: true,
    });
  }

  /** Removes the positive events this message caused; returns their enrollments. */
  async removePositive(tx: TenantTx, workspaceId: string, messageId: string): Promise<string[]> {
    const where = { workspaceId, messageId, type: 'POSITIVE_REPLY' as const };
    const events = await tx.messageEvent.findMany({ where, select: { recipientId: true } });
    if (events.length === 0) return [];
    await tx.messageEvent.deleteMany({ where });
    return events.flatMap((e) => (e.recipientId ? [e.recipientId] : []));
  }
}
