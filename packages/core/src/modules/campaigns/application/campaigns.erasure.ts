import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import { clearAiRunPayloads } from '../../../platform/ai/ai-run-redaction.js';
import type { TenantClient, TenantTx } from '../../../tenancy/tenant-client.js';
import { AuditService } from '../../audit/index.js';
import type { ErasureCounts, ErasureParticipant, ErasureSubject } from '../../compliance/index.js';
import { enrollmentTransition } from '../domain/index.js';
import { guardedUpdate, returnToDraftOnConfigChange } from './campaign-guards.js';

const LIVE_ENROLLMENT = ['PENDING', 'ACTIVE', 'PAUSED'] as const;
const LIVE_DRAFT = ['PENDING_GENERATION', 'NEEDS_REVIEW', 'APPROVED', 'GENERATION_FAILED'] as const;

/**
 * Campaigns' part of a data subject request (DATABASE_DESIGN §8.3, ADR-0059).
 * - Erasure: the person's enrollments are deleted with their drafts (cascade), and the stored AI
 *   output of those drafts is cleared. Sent messages were already redacted and detached by the
 *   outreach-history participant, so campaign counts stay right.
 * - Objection: live enrollments stop (`stop_reason = 'objection'`) and unsent drafts are
 *   superseded. The data stays.
 * Either way the leads changed, so a submitted or scheduled campaign goes back to Draft and needs
 * a new approval (ADR-0017).
 */
@Injectable()
export class CampaignsErasure implements ErasureParticipant {
  readonly key = 'campaigns';
  readonly order = 20;
  readonly models: readonly Prisma.ModelName[] = ['CampaignRecipient', 'MessageDraft', 'AiRun'];

  constructor(private readonly audit: AuditService) {}

  async erase(tx: TenantTx, s: ErasureSubject): Promise<ErasureCounts> {
    if (!s.contactIds.length) return {};
    const recipients = await tx.campaignRecipient.findMany({
      where: { workspaceId: s.workspaceId, contactId: { in: [...s.contactIds] } },
      select: { id: true, campaignId: true },
    });
    if (!recipients.length) return {};
    const recipientIds = recipients.map((r) => r.id);
    const drafts = await tx.messageDraft.findMany({
      where: { workspaceId: s.workspaceId, recipientId: { in: recipientIds } },
      select: { id: true, aiRunId: true },
    });
    const aiRuns = await clearAiRunPayloads(tx, s.workspaceId, {
      runIds: drafts.flatMap((d) => (d.aiRunId ? [d.aiRunId] : [])),
      entityType: 'message_draft',
      entityIds: drafts.map((d) => d.id),
    });
    const returned = await this.returnCampaignsToDraft(
      tx,
      s,
      recipients.map((r) => r.campaignId),
    );
    const { count } = await tx.campaignRecipient.deleteMany({
      where: { workspaceId: s.workspaceId, id: { in: recipientIds } },
    });
    return {
      enrollmentsDeleted: count,
      draftsDeleted: drafts.length,
      aiRunsCleared: aiRuns,
      campaignsReturnedToDraft: returned,
    };
  }

  async onObjection(tx: TenantTx, s: ErasureSubject): Promise<ErasureCounts> {
    if (!s.contactIds.length) return {};
    const live = await tx.campaignRecipient.findMany({
      where: {
        workspaceId: s.workspaceId,
        contactId: { in: [...s.contactIds] },
        status: { in: [...LIVE_ENROLLMENT] },
      },
      select: { id: true, campaignId: true, status: true },
    });
    let stopped = 0;
    const now = new Date();
    for (const r of live) {
      const next = enrollmentTransition(r.status, { type: 'STOP' });
      if (!next) continue;
      const { count } = await tx.campaignRecipient.updateMany({
        where: { id: r.id, workspaceId: s.workspaceId, status: r.status },
        data: { status: next, stopReason: 'objection', completedAt: now },
      });
      stopped += count;
    }
    const { count: superseded } = live.length
      ? await tx.messageDraft.updateMany({
          where: {
            workspaceId: s.workspaceId,
            recipientId: { in: live.map((r) => r.id) },
            status: { in: [...LIVE_DRAFT] },
          },
          data: { status: 'SUPERSEDED', rowVersion: { increment: 1 } },
        })
      : { count: 0 };
    const returned = await this.returnCampaignsToDraft(
      tx,
      s,
      live.map((r) => r.campaignId),
    );
    return {
      enrollmentsStopped: stopped,
      draftsSuperseded: superseded,
      campaignsReturnedToDraft: returned,
    };
  }

  private async returnCampaignsToDraft(
    tx: TenantTx,
    s: ErasureSubject,
    campaignIds: readonly string[],
  ): Promise<number> {
    const ids = [...new Set(campaignIds)];
    if (!ids.length) return 0;
    const campaigns = await tx.campaign.findMany({
      where: { workspaceId: s.workspaceId, id: { in: ids }, deletedAt: null },
      select: { id: true, status: true, rowVersion: true },
    });
    const client = tx as unknown as TenantClient;
    let returned = 0;
    for (const c of campaigns) {
      const back = await returnToDraftOnConfigChange(
        client,
        c,
        s.workspaceId,
        s.actorUserId,
        this.audit,
        {},
      );
      if (Object.keys(back).length) {
        await guardedUpdate(client, s.workspaceId, c.id, c.rowVersion, back);
        returned += 1;
      }
    }
    return returned;
  }
}
