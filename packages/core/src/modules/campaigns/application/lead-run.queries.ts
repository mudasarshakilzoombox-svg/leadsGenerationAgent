import { Injectable } from '@nestjs/common';
import {
  type CampaignLeadRun,
  creditsPerLead,
  LEAD_REFILL_DEFAULT_CAP,
  type LeadRefillView,
  type LeadRunFailureCode,
  type LeadRunTier,
  QUICK_START_DEFAULT_TIERS,
} from '@lga/contracts';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { DataProviderAccess } from '../../integrations/index.js';
import { discoveryRunSelect, toDiscoveryRun } from '../../prospecting/index.js';
import { parseLeadRefill } from '../domain/index.js';
import { campaignNotFound } from './campaign-guards.js';
import { monthlyRefillUse } from './lead-run.reconcilers.js';

const runSelect = {
  id: true,
  kind: true,
  status: true,
  tiers: true,
  creditBudget: true,
  found: true,
  enrolled: true,
  draftsQueued: true,
  failureCode: true,
  createdAt: true,
  updatedAt: true,
  finishedAt: true,
  discoveryRun: { select: discoveryRunSelect },
} as const;

type RunRow = NonNullable<Awaited<ReturnType<typeof findRun>>>;

function findRun(db: TenantClient, workspaceId: string, campaignId: string, kind?: 'REFILL') {
  return db.campaignLeadRun.findFirst({
    where: { workspaceId, campaignId, ...(kind ? { kind } : {}) },
    orderBy: { createdAt: 'desc' },
    select: runSelect,
  });
}

function toLeadRun(row: RunRow): CampaignLeadRun {
  const discovery = toDiscoveryRun(row.discoveryRun);
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    tiers: row.tiers as LeadRunTier[],
    creditBudget: row.creditBudget,
    found: row.found,
    enrolled: row.enrolled,
    draftsQueued: row.draftsQueued,
    failureCode: (row.failureCode as LeadRunFailureCode | null) ?? null,
    discovery: { id: discovery.id, status: discovery.status, progress: discovery.progress },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

/** Read models for Quick start and lead refill (CAM-13, CAM-14, ADR-0064). */
@Injectable()
export class LeadRunQueries {
  constructor(private readonly dataProviders: DataProviderAccess) {}

  /** The campaign's latest lead run (GET /campaigns/:id/lead-run), polled while it is open. */
  async latest(access: WorkspaceAccess, campaignId: string): Promise<CampaignLeadRun | null> {
    await this.assertCampaign(access, campaignId);
    const row = await findRun(access.db, access.workspaceId, campaignId);
    return row ? toLeadRun(row) : null;
  }

  async byId(access: WorkspaceAccess, leadRunId: string): Promise<CampaignLeadRun> {
    const row = await access.db.campaignLeadRun.findFirst({
      where: { id: leadRunId, workspaceId: access.workspaceId },
      select: runSelect,
    });
    if (!row) throw campaignNotFound();
    return toLeadRun(row);
  }

  /** Lead refill as the campaign page shows it. */
  async refillView(
    access: WorkspaceAccess,
    campaignId: string,
    campaign: { settings: unknown; autonomyLevel: string },
  ): Promise<LeadRefillView> {
    const workspaceId = access.workspaceId;
    const setting = parseLeadRefill(campaign.settings);
    const now = new Date();
    const [used, last, info, enabledBy] = await Promise.all([
      monthlyRefillUse(access.db, workspaceId, campaignId, now),
      findRun(access.db, workspaceId, campaignId, 'REFILL'),
      this.dataProviders.info(access.db, workspaceId),
      setting?.enabledByUserId
        ? access.db.workspaceMember.findFirst({
            where: { workspaceId, userId: setting.enabledByUserId },
            select: { user: { select: { id: true, name: true } } },
          })
        : null,
    ]);
    return {
      enabled: setting?.enabled ?? false,
      monthlyCreditCap: setting?.monthlyCreditCap ?? LEAD_REFILL_DEFAULT_CAP,
      tiers: setting?.tiers ?? [...QUICK_START_DEFAULT_TIERS],
      enabledBy: setting?.enabledByUserId
        ? { id: setting.enabledByUserId, name: enabledBy?.user.name ?? null }
        : null,
      enabledAt: setting?.enabledAt ?? null,
      stoppedReason: setting?.stoppedReason ?? null,
      stoppedAt: setting?.stoppedAt ?? null,
      creditsUsedThisMonth: used,
      creditsPerLead: creditsPerLead({
        credentialSource: info.source === 'BYOK' ? 'BYOK' : 'PLATFORM',
        autonomyLevel: campaign.autonomyLevel,
      }),
      lastRun: last ? toLeadRun(last) : null,
    };
  }

  private async assertCampaign(access: WorkspaceAccess, campaignId: string): Promise<void> {
    const found = await access.db.campaign.count({
      where: { id: campaignId, workspaceId: access.workspaceId, deletedAt: null },
    });
    if (!found) throw campaignNotFound();
  }
}
