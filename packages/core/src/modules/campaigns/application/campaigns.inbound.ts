import { Injectable } from '@nestjs/common';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { AuditService } from '../../audit/index.js';
import type { InboundEffects, InboundSubject, ReplyEffect } from '../../email-engine/index.js';
import { enrollmentTransition, LIVE_DRAFT_STATUSES } from '../domain/index.js';

interface LockedRecipient {
  id: string;
  status: 'PENDING' | 'ACTIVE' | 'PAUSED';
  campaign_id: string;
  last_sent_at: Date | null;
  paused_until: Date | null;
}

/**
 * Campaigns' side of inbox sync (PRD SND-04, ADR-0063), in the transaction that stores the
 * inbound message. The enrollment rows are locked first, like the send claim does, so a reply
 * and a scheduled send of the same lead are serialised: whichever commits second sees the other
 * (SP-04 blocks the send, or the reply ends a lead whose step already went out).
 */
@Injectable()
export class CampaignsInbound implements InboundEffects {
  constructor(private readonly audit: AuditService) {}

  async onReply(tx: TenantTx, s: InboundSubject): Promise<ReplyEffect> {
    const live = await this.lockLive(tx, s);
    const effect: ReplyEffect = { replied: [], stopped: [] };
    for (const r of live) {
      // Emailed by us (or the thread the reply came in on): REPLIED. Never contacted: STOPPED.
      const contacted = r.last_sent_at !== null || r.id === s.recipientId;
      const next = enrollmentTransition(r.status, { type: contacted ? 'REPLY' : 'STOP' });
      if (!next) continue;
      const { count } = await tx.campaignRecipient.updateMany({
        where: { id: r.id, workspaceId: s.workspaceId, status: r.status },
        data: {
          status: next,
          stopReason: next === 'REPLIED' ? null : 'replied',
          nextActionAt: null,
          pausedUntil: null,
          completedAt: s.occurredAt,
          lastBlockReason: null,
        },
      });
      if (count === 0) continue;
      if (next === 'REPLIED') effect.replied.push({ recipientId: r.id, campaignId: r.campaign_id });
      else effect.stopped.push(r.id);
    }
    await this.release(tx, s.workspaceId, [
      ...effect.replied.map((r) => r.recipientId),
      ...effect.stopped,
    ]);
    return effect;
  }

  /**
   * A meeting was logged with this person (MTG-02, owner decision 2026-12-29): every live
   * sequence stops. Returns the enrollments that stopped.
   */
  async onMeetingBooked(
    tx: TenantTx,
    s: { workspaceId: string; contactId: string; at: Date },
  ): Promise<string[]> {
    const stopped: string[] = [];
    for (const r of await this.lockLive(tx, s)) {
      const next = enrollmentTransition(r.status, { type: 'MEETING_BOOKED' });
      if (!next) continue;
      const { count } = await tx.campaignRecipient.updateMany({
        where: { id: r.id, workspaceId: s.workspaceId, status: r.status },
        data: {
          status: next,
          stopReason: 'meeting_booked',
          nextActionAt: null,
          pausedUntil: null,
          completedAt: s.at,
          lastBlockReason: null,
        },
      });
      if (count > 0) stopped.push(r.id);
    }
    await this.release(tx, s.workspaceId, stopped);
    return stopped;
  }

  async onOutOfOffice(tx: TenantTx, s: InboundSubject & { until: Date }): Promise<string[]> {
    const live = await this.lockLive(tx, s);
    const paused: string[] = [];
    for (const r of live) {
      // Only a lead we are mailing pauses; a new notice moves an out-of-office pause's end.
      const outOfOffice = r.status === 'PAUSED' && r.paused_until !== null;
      if (r.status !== 'ACTIVE' && !outOfOffice) continue;
      const next =
        r.status === 'ACTIVE' ? enrollmentTransition('ACTIVE', { type: 'PAUSE' }) : 'PAUSED';
      if (!next) continue;
      const { count } = await tx.campaignRecipient.updateMany({
        where: { id: r.id, workspaceId: s.workspaceId, status: r.status },
        data: { status: next, pausedUntil: s.until, nextActionAt: s.until, lastBlockReason: null },
      });
      if (count === 0) continue;
      paused.push(r.id);
      await this.audit.record(
        {
          action: 'campaign_recipient.out_of_office_paused',
          workspaceId: s.workspaceId,
          actorType: 'SYSTEM',
          actorUserId: null,
          targetType: 'campaign_recipient',
          targetId: r.id,
          metadata: {
            campaignId: r.campaign_id,
            messageId: s.messageId,
            pausedUntil: s.until.toISOString(),
            ...(s.aiRunId ? { aiRunId: s.aiRunId } : {}),
          },
        },
        {},
        tx,
      );
    }
    // A queued send of a paused lead is released; SP-03 would hold it anyway.
    if (paused.length) {
      await tx.campaignRecipient.updateMany({
        where: {
          workspaceId: s.workspaceId,
          id: { in: paused },
          scheduledSendAt: { not: null },
          messages: { none: { status: 'SENDING' } },
        },
        data: { scheduledSendAt: null },
      });
    }
    return paused;
  }

  /** The contact's live enrollments, locked (`FOR UPDATE`) in a fixed order. */
  private lockLive(
    tx: TenantTx,
    s: Pick<InboundSubject, 'workspaceId' | 'contactId'>,
  ): Promise<LockedRecipient[]> {
    return tx.$queryRaw<LockedRecipient[]>`
      SELECT id, status::text AS status, campaign_id, last_sent_at, paused_until
      FROM campaign_recipients
      WHERE workspace_id = ${s.workspaceId}::uuid
        AND contact_id = ${s.contactId}::uuid
        AND status IN ('PENDING', 'ACTIVE', 'PAUSED')
      ORDER BY id
      FOR UPDATE`;
  }

  /** Ended leads: queued sends released (unless one is being sent now), drafts superseded. */
  private async release(tx: TenantTx, workspaceId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await tx.campaignRecipient.updateMany({
      where: {
        workspaceId,
        id: { in: ids },
        scheduledSendAt: { not: null },
        messages: { none: { status: 'SENDING' } },
      },
      data: { scheduledSendAt: null },
    });
    await tx.messageDraft.updateMany({
      where: { workspaceId, recipientId: { in: ids }, status: { in: [...LIVE_DRAFT_STATUSES] } },
      data: { status: 'SUPERSEDED', rowVersion: { increment: 1 } },
    });
  }
}
