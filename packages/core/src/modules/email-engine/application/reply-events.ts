import { Injectable } from '@nestjs/common';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { AnalyticsInvalidation } from '../../analytics/index.js';

/**
 * The POSITIVE_REPLY message event (11-analytics §2, ADR-0065): one per enrollment, on the step
 * last sent, written by the inbox module when a reply is classified as positive and removed when
 * a person changes that. And MEETING_BOOKED (ADR-0067): one per meeting, gone when it is canceled.
 */
@Injectable()
export class ReplyEvents {
  constructor(private readonly analytics: AnalyticsInvalidation) {}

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
    const events = await tx.messageEvent.findMany({
      where,
      select: { recipientId: true, occurredAt: true },
    });
    if (events.length === 0) return [];
    await tx.messageEvent.deleteMany({ where });
    await this.analytics.eventsRemoved(
      tx,
      workspaceId,
      events.map((e) => e.occurredAt),
    );
    return events.flatMap((e) => (e.recipientId ? [e.recipientId] : []));
  }

  /** One event per meeting, on the enrollment it came from and its last sent step, if any. */
  async recordMeeting(
    tx: TenantTx,
    s: {
      workspaceId: string;
      meetingId: string;
      contactId: string;
      recipientId: string | null;
      at: Date;
    },
  ): Promise<void> {
    const recipient = s.recipientId
      ? await tx.campaignRecipient.findFirst({
          where: { id: s.recipientId, workspaceId: s.workspaceId },
          select: {
            campaignId: true,
            messages: {
              where: { direction: 'OUTBOUND', status: 'SENT' },
              orderBy: { sentAt: 'desc' },
              take: 1,
              select: { stepId: true, inboxConnectionId: true },
            },
          },
        })
      : null;
    await tx.messageEvent.createMany({
      data: [
        {
          workspaceId: s.workspaceId,
          campaignId: recipient?.campaignId ?? null,
          stepId: recipient?.messages[0]?.stepId ?? null,
          recipientId: s.recipientId,
          inboxConnectionId: recipient?.messages[0]?.inboxConnectionId ?? null,
          contactId: s.contactId,
          type: 'MEETING_BOOKED' as const,
          dedupeKey: `meeting_${s.meetingId}`,
          occurredAt: s.at,
        },
      ],
      skipDuplicates: true,
    });
  }

  async removeMeeting(tx: TenantTx, workspaceId: string, meetingId: string): Promise<void> {
    const where = {
      workspaceId,
      dedupeKey: `meeting_${meetingId}`,
      type: 'MEETING_BOOKED' as const,
    };
    const events = await tx.messageEvent.findMany({ where, select: { occurredAt: true } });
    await tx.messageEvent.deleteMany({ where });
    await this.analytics.eventsRemoved(
      tx,
      workspaceId,
      events.map((e) => e.occurredAt),
    );
  }
}
