import { Injectable } from '@nestjs/common';
import type {
  CampaignAutonomyLevel,
  CampaignMailboxInput,
  CreateCampaignRequest,
  UpdateCampaignRequest,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { isPlanKey, PLANS } from '../../../platform/billing/plans.js';
import { staleVersion } from '../../../platform/http/etag.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { campaignTransition, DEFAULT_SEQUENCE } from '../domain/index.js';
import {
  assertEditable,
  guardedUpdate,
  loadCampaign,
  returnToDraftOnConfigChange,
} from './campaign-guards.js';

const SETTINGS_FIELDS = [
  'name',
  'autonomyLevel',
  'timezoneMode',
  'timezone',
  'sendWindow',
  'startAt',
  'dailyCap',
  'allowCatchAll',
] as const;

const invalid = (pointer: string, message: string, code = 'invalid') =>
  new DomainError('VALIDATION_FAILED', message, { errors: [{ pointer, code, message }] });

/** Autonomy levels the workspace's plan allows (PRD §8, 10-billing §4). */
export function allowedAutonomy(planKey: string): CampaignAutonomyLevel[] {
  return isPlanKey(planKey) ? [...PLANS[planKey].limits.autonomy] : ['L0', 'L1'];
}

/**
 * Campaign setup (CAM-01 wizard, CAM-06 schedule, CAM-07 senders; ADR-0057). Creates Draft
 * campaigns with the workspace defaults and the default sequence, autosaves settings with
 * If-Match, and archives. Launch and approval are P3.3/P3.4.
 */
@Injectable()
export class CampaignsService {
  constructor(private readonly audit: AuditService) {}

  async create(
    access: WorkspaceAccess,
    body: CreateCampaignRequest,
    meta: RequestMeta,
    /** Runs inside the creating transaction (Quick start adds senders and its lead run). */
    extra?: (tx: TenantClient, campaignId: string) => Promise<void>,
  ): Promise<{ id: string }> {
    const workspaceId = access.workspaceId;
    await this.assertBasics(
      access.db,
      workspaceId,
      body.businessProfileId,
      body.icpId,
      body.offeringId ?? null,
    );
    const allowed = allowedAutonomy(access.workspace.planKey);
    const autonomyLevel: CampaignAutonomyLevel = allowed.includes('L1') ? 'L1' : allowed[0]!;
    return access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const campaign = await tx.campaign.create({
        data: {
          workspaceId,
          businessProfileId: body.businessProfileId,
          icpId: body.icpId,
          offeringId: body.offeringId ?? null,
          name: body.name,
          autonomyLevel,
          sendWindow: access.settings.defaultSendWindow,
          createdByUserId: access.userId,
        },
        select: { id: true },
      });
      await tx.campaignStep.createMany({
        data: DEFAULT_SEQUENCE.map((s, i) => ({
          workspaceId,
          campaignId: campaign.id,
          stepOrder: i + 1,
          type: 'EMAIL' as const,
          intent: s.intent,
          delayDays: s.delayDays,
          businessDaysOnly: s.businessDaysOnly,
          threadMode: s.threadMode,
          aiInstructions: s.aiInstructions,
        })),
      });
      await this.audit.record(
        {
          action: 'campaign.created',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaign.id,
        },
        meta,
        tx,
      );
      if (extra) await extra(tx, campaign.id);
      return campaign;
    });
  }

  /** PATCH with If-Match (wizard autosave). Mailboxes are replaced as a set. */
  async update(
    access: WorkspaceAccess,
    campaignId: string,
    expectedVersion: number,
    body: UpdateCampaignRequest,
    meta: RequestMeta,
  ): Promise<void> {
    const workspaceId = access.workspaceId;
    const head = await loadCampaign(access.db, workspaceId, campaignId);
    if (head.rowVersion !== expectedVersion) throw staleVersion();
    const current = await access.db.campaign.findFirstOrThrow({
      where: { id: campaignId, workspaceId },
      select: {
        offeringId: true,
        timezoneMode: true,
        timezone: true,
        icp: { select: { lineageId: true } },
        mailboxes: { select: { inboxConnectionId: true, weight: true } },
      },
    });

    const basicsChanged =
      body.businessProfileId !== undefined ||
      body.icpId !== undefined ||
      body.offeringId !== undefined;
    if (basicsChanged) assertEditable(head, 'basics');
    if (SETTINGS_FIELDS.some((f) => body[f] !== undefined)) assertEditable(head, 'settings');
    if (body.mailboxes !== undefined) assertEditable(head, 'config');

    const data: Record<string, unknown> = {};
    if (basicsChanged) {
      const businessProfileId = body.businessProfileId ?? head.businessProfileId;
      const icpId = body.icpId ?? head.icpId;
      const offeringId = body.offeringId !== undefined ? body.offeringId : current.offeringId;
      const icp = await this.assertBasics(
        access.db,
        workspaceId,
        businessProfileId,
        icpId,
        offeringId,
      );
      if (icp.lineageId !== current.icp.lineageId) {
        const enrolled = await access.db.campaignRecipient.count({
          where: { workspaceId, campaignId },
        });
        if (enrolled > 0) {
          throw new DomainError(
            'ILLEGAL_STATE_TRANSITION',
            'Remove the enrolled leads before choosing another ICP.',
            { extensions: { reason: 'HAS_ENROLLMENTS' } },
          );
        }
      }
      Object.assign(data, { businessProfileId, icpId, offeringId });
    }

    if (body.name !== undefined) data.name = body.name;
    if (body.autonomyLevel !== undefined) {
      if (!allowedAutonomy(access.workspace.planKey).includes(body.autonomyLevel)) {
        const message = 'Your plan does not include this autonomy level.';
        throw new DomainError('UNPROCESSABLE', message, {
          errors: [{ pointer: '/autonomyLevel', code: 'not_in_plan', message }],
          extensions: { reason: 'AUTONOMY_NOT_IN_PLAN' },
        });
      }
      data.autonomyLevel = body.autonomyLevel;
    }
    const mode = body.timezoneMode ?? current.timezoneMode;
    const timezone = body.timezone !== undefined ? body.timezone : current.timezone;
    if ((body.timezoneMode !== undefined || body.timezone !== undefined) && mode === 'FIXED') {
      if (!timezone) throw invalid('/timezone', 'Pick the time zone for a fixed schedule.');
    }
    if (body.timezoneMode !== undefined) data.timezoneMode = body.timezoneMode;
    if (body.timezone !== undefined) data.timezone = body.timezone;
    if (body.sendWindow !== undefined) data.sendWindow = body.sendWindow;
    if (body.startAt !== undefined) {
      const startAt = body.startAt === null ? null : new Date(body.startAt);
      if (startAt && startAt.getTime() < Date.now()) {
        throw invalid('/startAt', 'Pick a start time in the future.');
      }
      data.startAt = startAt;
    }
    if (body.dailyCap !== undefined) data.dailyCap = body.dailyCap;
    if (body.allowCatchAll !== undefined) data.allowCatchAll = body.allowCatchAll;

    let mailboxesChanged = false;
    if (body.mailboxes !== undefined) {
      await this.assertMailboxes(access, campaignId, body.mailboxes, current.mailboxes);
      mailboxesChanged = !sameMailboxes(current.mailboxes, body.mailboxes);
    }

    const changed = Object.keys(data);
    if (mailboxesChanged) changed.push('mailboxes');
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const draft = mailboxesChanged
        ? await returnToDraftOnConfigChange(tx, head, workspaceId, access.userId, this.audit, meta)
        : {};
      await guardedUpdate(tx, workspaceId, campaignId, expectedVersion, { ...data, ...draft });
      if (mailboxesChanged && body.mailboxes) {
        await tx.campaignMailbox.deleteMany({ where: { workspaceId, campaignId } });
        if (body.mailboxes.length > 0) {
          await tx.campaignMailbox.createMany({
            data: body.mailboxes.map((m) => ({
              workspaceId,
              campaignId,
              inboxConnectionId: m.inboxConnectionId,
              weight: m.weight,
            })),
          });
        }
      }
      await this.audit.record(
        {
          action: 'campaign.updated',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: { fields: changed.join(',') },
        },
        meta,
        tx,
      );
    });
  }

  /**
   * Archives a Draft or Completed campaign (ARCHITECTURE §7.6). Leads still waiting in a Draft
   * are stopped, which frees them for other campaigns (one live sequence per contact).
   */
  async archive(
    access: WorkspaceAccess,
    campaignId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<void> {
    const workspaceId = access.workspaceId;
    const head = await loadCampaign(access.db, workspaceId, campaignId);
    if (head.rowVersion !== expectedVersion) throw staleVersion();
    const next = campaignTransition(head.status, { type: 'ARCHIVE' });
    if (!next) {
      throw new DomainError(
        'ILLEGAL_STATE_TRANSITION',
        'Only draft and completed campaigns can be archived.',
        { extensions: { reason: 'CAMPAIGN_NOT_ARCHIVABLE', campaignStatus: head.status } },
      );
    }
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      await guardedUpdate(tx, workspaceId, campaignId, expectedVersion, { status: next });
      const released = await tx.campaignRecipient.updateMany({
        where: { workspaceId, campaignId, status: 'PENDING' },
        data: { status: 'STOPPED', stopReason: 'campaign_archived' },
      });
      await this.audit.record(
        {
          action: 'campaign.archived',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: { from: head.status, released: released.count },
        },
        meta,
        tx,
      );
    });
  }

  /**
   * The business profile is live, the ICP belongs to it and is active, and the offering (if
   * any) belongs to it too. Returns the ICP's lineage.
   */
  private async assertBasics(
    db: TenantClient,
    workspaceId: string,
    businessProfileId: string,
    icpId: string,
    offeringId: string | null,
  ): Promise<{ lineageId: string }> {
    const profile = await db.businessProfile.findFirst({
      where: { id: businessProfileId, workspaceId, deletedAt: null, archivedAt: null },
      select: { id: true },
    });
    if (!profile) throw invalid('/businessProfileId', 'Pick one of your businesses.');
    const icp = await db.icp.findFirst({
      where: { id: icpId, workspaceId, businessProfileId, deletedAt: null },
      select: { status: true, lineageId: true },
    });
    if (!icp) throw invalid('/icpId', 'Pick an ICP of this business.');
    if (icp.status !== 'ACTIVE') throw invalid('/icpId', 'Choose an active ICP.', 'icp_inactive');
    if (offeringId) {
      const offering = await db.offering.findFirst({
        where: { id: offeringId, workspaceId, businessProfileId, archivedAt: null },
        select: { id: true },
      });
      if (!offering) throw invalid('/offeringId', 'Pick an offering of this business.');
    }
    return { lineageId: icp.lineageId };
  }

  /**
   * Senders must be live mailboxes of the workspace. Members may only add their own (owner
   * decision 2026-12-07); mailboxes already on the campaign may stay.
   */
  private async assertMailboxes(
    access: WorkspaceAccess,
    campaignId: string,
    wanted: readonly CampaignMailboxInput[],
    current: ReadonlyArray<{ inboxConnectionId: string }>,
  ): Promise<void> {
    if (wanted.length === 0) return;
    const rows = await access.db.inboxConnection.findMany({
      where: {
        workspaceId: access.workspaceId,
        id: { in: wanted.map((m) => m.inboxConnectionId) },
        deletedAt: null,
      },
      select: { id: true, ownerUserId: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const already = new Set(current.map((m) => m.inboxConnectionId));
    const manageAll = access.can('mailboxes.manage_all');
    wanted.forEach((m, i) => {
      const row = byId.get(m.inboxConnectionId);
      const mine = row?.ownerUserId === access.userId;
      if (!row || (!manageAll && !mine && !already.has(m.inboxConnectionId))) {
        const message = row
          ? 'You can only send from your own mailboxes.'
          : 'This mailbox is not connected.';
        throw new DomainError('UNPROCESSABLE', message, {
          errors: [{ pointer: `/mailboxes/${i}/inboxConnectionId`, code: 'not_allowed', message }],
          extensions: { reason: 'MAILBOX_NOT_ALLOWED', campaignId },
        });
      }
    });
  }
}

function sameMailboxes(
  current: ReadonlyArray<{ inboxConnectionId: string; weight: number }>,
  wanted: readonly CampaignMailboxInput[],
): boolean {
  if (current.length !== wanted.length) return false;
  const weights = new Map(current.map((m) => [m.inboxConnectionId, m.weight]));
  return wanted.every((m) => weights.get(m.inboxConnectionId) === m.weight);
}
