import type { CampaignStatus } from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { staleVersion } from '../../../platform/http/etag.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { RequestMeta } from '../../audit/index.js';
import { AuditService } from '../../audit/index.js';
import {
  campaignTransition,
  editableIn,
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
