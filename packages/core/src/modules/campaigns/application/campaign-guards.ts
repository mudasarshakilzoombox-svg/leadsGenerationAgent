import { AUTO_RESUMING_PAUSE_REASONS, type CampaignStatus } from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { staleVersion } from '../../../platform/http/etag.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import type { RequestMeta } from '../../audit/index.js';
import { AuditService } from '../../audit/index.js';
import {
  campaignTransition,
  editableIn,
  enrollmentTransition,
  LIVE_DRAFT_STATUSES,
  LIVE_RECIPIENT_STATUSES,
  needsReapprovalOnChange,
  type CampaignEditable,
} from '../domain/index.js';

/** The campaign fields every write starts from. */
export type CampaignHead = {
  id: string;
  status: CampaignStatus;
  rowVersion: number;
  icpId: string;
  businessProfileId: string;
  allowCatchAll: boolean;
};

export const campaignHeadSelect = {
  id: true,
  status: true,
  rowVersion: true,
  icpId: true,
  businessProfileId: true,
  allowCatchAll: true,
} as const;

export const campaignNotFound = () => new DomainError('NOT_FOUND', 'Campaign not found.');

/** A live (not deleted) campaign of the workspace, or 404. */
export async function loadCampaign(
  db: TenantClient,
  workspaceId: string,
  campaignId: string,
): Promise<CampaignHead> {
  const row = await db.campaign.findFirst({
    where: { id: campaignId, workspaceId, deletedAt: null },
    select: campaignHeadSelect,
  });
  if (!row) throw campaignNotFound();
  return row;
}

/** 409 when the change is not allowed in the campaign's status (ADR-0057). */
export function assertEditable(
  campaign: Pick<CampaignHead, 'status'>,
  part: keyof CampaignEditable,
): void {
  if (editableIn(campaign.status)[part]) return;
  const what: Record<keyof CampaignEditable, string> = {
    settings: 'settings',
    basics: 'business profile, ICP or offering',
    config: 'sequence or mailboxes',
    addLeads: 'leads',
    removeLeads: 'enrolled leads',
  };
  throw new DomainError(
    'ILLEGAL_STATE_TRANSITION',
    `The campaign's ${what[part]} can't be changed while it is ${campaign.status.toLowerCase().replace('_', ' ')}.`,
    { extensions: { reason: 'CAMPAIGN_NOT_EDITABLE', campaignStatus: campaign.status } },
  );
}

/**
 * Bumps `row_version` when it still matches (optimistic concurrency, 03-api §6) and applies
 * `data`. Throws 412 when someone else saved first.
 */
export async function guardedUpdate(
  tx: TenantClient,
  workspaceId: string,
  campaignId: string,
  expectedVersion: number,
  data: Record<string, unknown>,
): Promise<void> {
  const { count } = await tx.campaign.updateMany({
    where: { id: campaignId, workspaceId, rowVersion: expectedVersion, deletedAt: null },
    data: { ...data, rowVersion: { increment: 1 } },
  });
  if (count === 0) throw staleVersion();
}

/**
 * APR-04 AC3 / ADR-0017: changing leads, sequence or mailboxes of a submitted or approved but
 * not yet started campaign sends it back to Draft. The pending approval is canceled and the
 * approval cleared. Returns the fields to write on the campaign (empty when nothing changes).
 */
export async function returnToDraftOnConfigChange(
  tx: TenantClient,
  campaign: Pick<CampaignHead, 'id' | 'status'>,
  workspaceId: string,
  /** Null for a system change (an erasure re-applied after a restore, ADR-0059). */
  actorUserId: string | null,
  audit: AuditService,
  meta: RequestMeta,
): Promise<Record<string, unknown>> {
  if (!needsReapprovalOnChange(campaign.status)) return {};
  const next = campaignTransition(campaign.status, { type: 'CONFIG_CHANGED' });
  if (!next) return {};
  await tx.campaignApproval.updateMany({
    where: { workspaceId, campaignId: campaign.id, status: 'PENDING' },
    data: { status: 'CANCELED', decidedAt: new Date() },
  });
  await audit.record(
    {
      action: 'campaign.returned_to_draft',
      workspaceId,
      actorType: actorUserId ? 'USER' : 'SYSTEM',
      actorUserId,
      targetType: 'campaign',
      targetId: campaign.id,
      metadata: { from: campaign.status, reason: 'config_changed' },
    },
    meta,
    tx,
  );
  return { status: next, approvedAt: null, approvedByUserId: null };
}

/**
 * Releases a campaign's scheduled sends (pause, auto-pause, suspension): the slots no longer hold
 * mailbox or allowance room, and a send job still queued finds nothing to do (SP-03). A message
 * already being sent (SENDING) keeps its slot and finishes. Returns how many were released.
 */
export async function releaseScheduledSends(
  tx: Pick<TenantClient, 'campaignRecipient'>,
  workspaceId: string,
  campaignId: string,
): Promise<number> {
  const { count } = await tx.campaignRecipient.updateMany({
    where: {
      workspaceId,
      campaignId,
      scheduledSendAt: { not: null },
      messages: { none: { status: 'SENDING' } },
    },
    data: { scheduledSendAt: null },
  });
  return count;
}

/**
 * Campaigns that take one of the plan's active-campaign slots (PRD §8.3, ADR-0070): running,
 * scheduled, and paused by the system until something ends by itself (owner decision
 * 2026-12-30), so their slot is still theirs when they resume. A pause by a person frees it.
 */
export const CAMPAIGN_SLOT_WHERE = {
  deletedAt: null,
  OR: [
    { status: { in: ['ACTIVE', 'SCHEDULED'] as CampaignStatus[] } },
    { status: 'PAUSED' as const, pausedReason: { in: [...AUTO_RESUMING_PAUSE_REASONS] } },
  ],
};

/** Why the system paused a campaign (ADR-0062); MANUAL is the user's own pause. */
export type SystemPauseReason =
  'BOUNCE_THRESHOLD' | 'WORKSPACE_SUSPENDED' | 'EMAIL_LIMIT_REACHED' | 'PAST_DUE';

/**
 * An automatic pause: Active → Paused with the reason. Returns false when the campaign was not
 * Active (already paused, or done). The caller audits and notifies. Slots are not released here:
 * this runs inside send and finish transactions that hold other recipients' and mailboxes' row
 * locks, and touching every recipient there could deadlock with concurrent claims. Each queued
 * send clears its own slot when its claim sees the campaign is no longer Active (SP-03).
 */
export async function pauseCampaignForReason(
  tx: Pick<TenantClient, 'campaign'>,
  workspaceId: string,
  campaignId: string,
  reason: SystemPauseReason,
): Promise<boolean> {
  const next = campaignTransition('ACTIVE', { type: 'PAUSE' })!;
  const { count } = await tx.campaign.updateMany({
    where: { id: campaignId, workspaceId, status: 'ACTIVE', deletedAt: null },
    data: { status: next, pausedReason: reason, rowVersion: { increment: 1 } },
  });
  return count > 0;
}

/**
 * Ends live enrollments (a manual stop, an unsubscribe; SND-05, SND-07): each moves with the
 * event (STOP → STOPPED, UNSUBSCRIBE → UNSUBSCRIBED), its live drafts are superseded and a slot
 * without a message in flight is released, so nothing more is sent. A send already claimed
 * (SENDING) finishes; the next step never starts. Returns the ids that changed.
 */
export async function endEnrollments(
  tx: Pick<TenantClient, 'campaignRecipient' | 'messageDraft'>,
  workspaceId: string,
  where: { ids?: readonly string[]; contactId?: string; campaignId?: string },
  event: 'STOP' | 'UNSUBSCRIBE',
  stopReason: string | null,
  now: Date,
): Promise<string[]> {
  const live = await tx.campaignRecipient.findMany({
    where: {
      workspaceId,
      status: { in: [...LIVE_RECIPIENT_STATUSES] },
      ...(where.ids ? { id: { in: [...where.ids] } } : {}),
      ...(where.contactId ? { contactId: where.contactId } : {}),
      ...(where.campaignId ? { campaignId: where.campaignId } : {}),
    },
    select: { id: true, status: true },
  });
  const changed: string[] = [];
  for (const r of live) {
    const next = enrollmentTransition(r.status, { type: event });
    if (!next) continue;
    const { count } = await tx.campaignRecipient.updateMany({
      where: { id: r.id, workspaceId, status: r.status },
      data: {
        status: next,
        stopReason,
        nextActionAt: null,
        completedAt: now,
        lastBlockReason: null,
      },
    });
    if (count > 0) changed.push(r.id);
  }
  if (changed.length === 0) return changed;
  await tx.campaignRecipient.updateMany({
    where: {
      workspaceId,
      id: { in: changed },
      scheduledSendAt: { not: null },
      messages: { none: { status: 'SENDING' } },
    },
    data: { scheduledSendAt: null },
  });
  await tx.messageDraft.updateMany({
    where: { workspaceId, recipientId: { in: changed }, status: { in: [...LIVE_DRAFT_STATUSES] } },
    data: { status: 'SUPERSEDED', rowVersion: { increment: 1 } },
  });
  return changed;
}

/** Support may correct a campaign only while it is a draft (ADR-0071). */
export function assertSupportDraft(access: WorkspaceAccess, status: string): void {
  if (access.support && status !== 'DRAFT')
    throw new DomainError('PERMISSION_DENIED', 'Support can only edit draft campaigns.');
}
