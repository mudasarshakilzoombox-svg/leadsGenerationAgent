import { Injectable } from '@nestjs/common';
import {
  type LeadRefillSetting,
  type UpdateLeadRefillRequest,
  UpdateLeadRefillRequestSchema,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { staleVersion } from '../../../platform/http/etag.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { DataProviderAccess } from '../../integrations/index.js';
import { parseLeadRefill } from '../domain/index.js';
import {
  assertEditable,
  guardedUpdate,
  loadCampaign,
  returnToDraftOnConfigChange,
} from './campaign-guards.js';
import { writeLeadRefill } from './lead-refill.settings.js';

/** The part of the setting an approver signs off on (it is in the launch config hash). */
function approvedPart(s: LeadRefillSetting | null): string | null {
  return s?.enabled ? JSON.stringify([s.monthlyCreditCap, [...s.tiers].sort()]) : null;
}

/**
 * Lead refill on or off, its monthly credit cap and tiers (CAM-14, ADR-0064), with If-Match on
 * the campaign. Turning it on (or changing it while on) makes the caller the user refills run as,
 * so they need to be allowed to find leads and write drafts. Turning it on again clears a stop.
 */
@Injectable()
export class LeadRefillService {
  constructor(
    private readonly audit: AuditService,
    private readonly dataProviders: DataProviderAccess,
  ) {}

  async update(
    access: WorkspaceAccess,
    campaignId: string,
    expectedVersion: number,
    input: UpdateLeadRefillRequest,
    meta: RequestMeta,
  ): Promise<void> {
    const body = UpdateLeadRefillRequestSchema.parse(input);
    const workspaceId = access.workspaceId;
    if (body.enabled && (!access.can('prospects.discover') || !access.can('drafts.generate'))) {
      throw new DomainError(
        'PERMISSION_DENIED',
        'Lead refill finds leads and writes drafts as you. Ask an Owner or Admin for those permissions.',
      );
    }
    const head = await loadCampaign(access.db, workspaceId, campaignId);
    if (head.rowVersion !== expectedVersion) throw staleVersion();
    assertEditable(head, 'settings');
    const row = await access.db.campaign.findFirstOrThrow({
      where: { id: campaignId, workspaceId },
      select: { settings: true },
    });
    const current = parseLeadRefill(row.settings);
    const source = await this.dataProviders.forJob(access.db, workspaceId);
    const now = new Date().toISOString();
    const next: LeadRefillSetting = body.enabled
      ? {
          ...body,
          enabledByUserId: access.userId,
          enabledAt: current?.enabled && !current.stoppedReason ? (current.enabledAt ?? now) : now,
          credentialSource: source?.source ?? 'PLATFORM',
          stoppedReason: null,
          stoppedAt: null,
        }
      : {
          ...body,
          enabledByUserId: current?.enabledByUserId ?? null,
          enabledAt: current?.enabledAt ?? null,
          credentialSource: current?.credentialSource ?? null,
          stoppedReason: null,
          stoppedAt: null,
        };

    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      // A submitted or scheduled campaign was approved without this: back to Draft (APR-04).
      const draft =
        approvedPart(current) !== approvedPart(next)
          ? await returnToDraftOnConfigChange(
              tx,
              head,
              workspaceId,
              access.userId,
              this.audit,
              meta,
            )
          : {};
      await guardedUpdate(tx, workspaceId, campaignId, expectedVersion, draft);
      await writeLeadRefill(tx, workspaceId, campaignId, next);
      await this.audit.record(
        {
          action: 'campaign.lead_refill_changed',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: {
            enabled: next.enabled,
            monthlyCreditCap: next.monthlyCreditCap,
            tiers: next.tiers.join(','),
            credentialSource: next.credentialSource,
          },
        },
        meta,
        tx,
      );
    });
  }
}
