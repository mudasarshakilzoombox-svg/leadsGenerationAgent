import { Injectable } from '@nestjs/common';
import type { ReplaceSequenceRequest } from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { staleVersion } from '../../../platform/http/etag.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import {
  assertEditable,
  guardedUpdate,
  loadCampaign,
  returnToDraftOnConfigChange,
} from './campaign-guards.js';

/** Temporary offset so kept steps can be renumbered without hitting UQ(campaign, step_order). */
const REORDER_OFFSET = 1000;

type StoredStep = {
  id: string;
  stepOrder: number;
  intent: string;
  delayDays: number;
  businessDaysOnly: boolean;
  threadMode: string;
  aiInstructions: string | null;
};

/**
 * Sequence builder writes (CAM-03, ADR-0057). The whole sequence is saved at once under the
 * campaign's If-Match, so reordering, adding and removing steps is one consistent change. Kept
 * steps keep their ids (drafts and stats stay attached).
 */
@Injectable()
export class CampaignStepsService {
  constructor(private readonly audit: AuditService) {}

  async replaceSequence(
    access: WorkspaceAccess,
    campaignId: string,
    expectedVersion: number,
    body: ReplaceSequenceRequest,
    meta: RequestMeta,
  ): Promise<void> {
    const workspaceId = access.workspaceId;
    const head = await loadCampaign(access.db, workspaceId, campaignId);
    if (head.rowVersion !== expectedVersion) throw staleVersion();
    assertEditable(head, 'config');

    const existing: StoredStep[] = await access.db.campaignStep.findMany({
      where: { workspaceId, campaignId },
      orderBy: { stepOrder: 'asc' },
      select: {
        id: true,
        stepOrder: true,
        intent: true,
        delayDays: true,
        businessDaysOnly: true,
        threadMode: true,
        aiInstructions: true,
      },
    });
    const known = new Set(existing.map((s) => s.id));
    body.steps.forEach((s, i) => {
      if (s.id && !known.has(s.id)) {
        const message = 'This step is not part of the campaign.';
        throw new DomainError('VALIDATION_FAILED', message, {
          errors: [{ pointer: `/steps/${i}/id`, code: 'unknown_step', message }],
        });
      }
    });
    const keep = new Set(body.steps.flatMap((s) => (s.id ? [s.id] : [])));
    const removed = existing.filter((s) => !keep.has(s.id)).map((s) => s.id);
    if (removed.length > 0) {
      const sent = await access.db.message.count({
        where: { workspaceId, stepId: { in: removed } },
      });
      if (sent > 0) {
        throw new DomainError(
          'ILLEGAL_STATE_TRANSITION',
          'A step that already sent emails cannot be removed.',
          { extensions: { reason: 'STEP_HAS_MESSAGES' } },
        );
      }
    }
    const changed = !sameSequence(existing, body);

    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const draft = changed
        ? await returnToDraftOnConfigChange(tx, head, workspaceId, access.userId, this.audit, meta)
        : {};
      await guardedUpdate(tx, workspaceId, campaignId, expectedVersion, draft);
      if (!changed) return;
      if (removed.length > 0) {
        await tx.messageDraft.deleteMany({ where: { workspaceId, stepId: { in: removed } } });
        await tx.campaignStep.deleteMany({ where: { workspaceId, id: { in: removed } } });
      }
      for (const s of existing.filter((x) => keep.has(x.id))) {
        await tx.campaignStep.updateMany({
          where: { workspaceId, id: s.id },
          data: { stepOrder: s.stepOrder + REORDER_OFFSET },
        });
      }
      for (const [i, s] of body.steps.entries()) {
        const fields = {
          stepOrder: i + 1,
          type: 'EMAIL' as const,
          intent: s.intent,
          delayDays: s.delayDays,
          businessDaysOnly: s.businessDaysOnly,
          threadMode: s.threadMode,
          aiInstructions: s.aiInstructions ? s.aiInstructions : null,
        };
        if (s.id) {
          await tx.campaignStep.updateMany({
            where: { workspaceId, id: s.id },
            data: { ...fields, rowVersion: { increment: 1 } },
          });
        } else {
          await tx.campaignStep.create({ data: { workspaceId, campaignId, ...fields } });
        }
      }
      await this.audit.record(
        {
          action: 'campaign.sequence_updated',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: { steps: body.steps.length, removed: removed.length },
        },
        meta,
        tx,
      );
    });
  }
}

function sameSequence(existing: readonly StoredStep[], body: ReplaceSequenceRequest): boolean {
  if (existing.length !== body.steps.length) return false;
  return body.steps.every((s, i) => {
    const e = existing[i]!;
    return (
      s.id === e.id &&
      s.intent === e.intent &&
      s.delayDays === e.delayDays &&
      s.businessDaysOnly === e.businessDaysOnly &&
      s.threadMode === e.threadMode &&
      (s.aiInstructions || null) === e.aiInstructions
    );
  });
}
