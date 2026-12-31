import { Injectable } from '@nestjs/common';
import type { ReplaceSequenceRequest } from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { staleVersion } from '../../../platform/http/etag.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import {
  assertEditable,
  assertSupportDraft,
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
  subjectTemplate: string | null;
  bodyTemplate: string | null;
};

/** A request value for an optional text: absent keeps what is stored, null or "" clears it. */
const textOr = (value: string | null | undefined, stored: string | null): string | null =>
  value === undefined ? stored : value ? value : null;

/** The step fields that change what its emails say: a change supersedes its drafts (ADR-0058). */
function contentOf(
  s: Pick<
    StoredStep,
    'intent' | 'threadMode' | 'aiInstructions' | 'subjectTemplate' | 'bodyTemplate'
  >,
): string {
  return JSON.stringify([
    s.intent,
    s.threadMode,
    s.aiInstructions,
    s.subjectTemplate,
    s.bodyTemplate,
  ]);
}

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
    assertSupportDraft(access, head.status);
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
        subjectTemplate: true,
        bodyTemplate: true,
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
    const byId = new Map(existing.map((s) => [s.id, s]));
    const resolved = body.steps.map((s) => {
      const stored = s.id ? byId.get(s.id) : undefined;
      return {
        ...s,
        aiInstructions: textOr(s.aiInstructions, stored?.aiInstructions ?? null),
        subjectTemplate: textOr(s.subjectTemplate, stored?.subjectTemplate ?? null),
        bodyTemplate: textOr(s.bodyTemplate, stored?.bodyTemplate ?? null),
      };
    });
    const changed = !sameSequence(existing, resolved);
    // Kept steps whose wording inputs changed: their unsent drafts no longer match (ADR-0058).
    const rewritten = resolved.flatMap((s) => {
      const stored = s.id ? byId.get(s.id) : undefined;
      return stored && contentOf(stored) !== contentOf(s) ? [stored.id] : [];
    });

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
      if (rewritten.length > 0) {
        await tx.messageDraft.updateMany({
          where: {
            workspaceId,
            stepId: { in: rewritten },
            status: { in: ['PENDING_GENERATION', 'NEEDS_REVIEW', 'APPROVED'] },
          },
          data: { status: 'SUPERSEDED' },
        });
      }
      for (const [i, s] of resolved.entries()) {
        const fields = {
          stepOrder: i + 1,
          type: 'EMAIL' as const,
          intent: s.intent,
          delayDays: s.delayDays,
          businessDaysOnly: s.businessDaysOnly,
          threadMode: s.threadMode,
          aiInstructions: s.aiInstructions,
          subjectTemplate: s.subjectTemplate,
          bodyTemplate: s.bodyTemplate,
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
          metadata: {
            steps: body.steps.length,
            removed: removed.length,
            draftsSuperseded: rewritten.length,
          },
        },
        meta,
        tx,
      );
    });
  }
}

function sameSequence(
  existing: readonly StoredStep[],
  steps: readonly (ReplaceSequenceRequest['steps'][number] &
    Pick<StoredStep, 'aiInstructions' | 'subjectTemplate' | 'bodyTemplate'>)[],
): boolean {
  if (existing.length !== steps.length) return false;
  return steps.every((s, i) => {
    const e = existing[i]!;
    return (
      s.id === e.id &&
      s.intent === e.intent &&
      s.delayDays === e.delayDays &&
      s.businessDaysOnly === e.businessDaysOnly &&
      s.threadMode === e.threadMode &&
      s.aiInstructions === e.aiInstructions &&
      s.subjectTemplate === e.subjectTemplate &&
      s.bodyTemplate === e.bodyTemplate
    );
  });
}
