import { Inject, Injectable } from '@nestjs/common';
import type { CampaignEnrollmentPage, CampaignSetup, RecipientStatus } from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { ApiEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { afterDesc, decodeCursor, pageOf } from '../../../platform/pagination/cursor.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { EntitlementService } from '../../billing/index.js';
import { effectiveDailyLimit, parseRampUp } from '../../mailboxes/index.js';
import { combinedDailyCapacity, editableIn, sendWindowOf } from '../domain/index.js';
import { campaignNotFound } from './campaign-guards.js';
import { LeadRunQueries } from './lead-run.queries.js';
import { personOf, userNames } from './people.js';

/** Read models for the campaign wizard (CAM-01, ADR-0057). List and detail stay in outreach. */
@Injectable()
export class CampaignQueries {
  constructor(
    @Inject(APP_CONFIG) private readonly env: ApiEnv,
    private readonly prisma: PrismaService,
    private readonly leadRuns: LeadRunQueries,
    private readonly entitlements: EntitlementService,
  ) {}

  async setup(access: WorkspaceAccess, campaignId: string): Promise<CampaignSetup> {
    const workspaceId = access.workspaceId;
    const row = await access.db.campaign.findFirst({
      where: { id: campaignId, workspaceId, deletedAt: null },
      select: {
        id: true,
        name: true,
        status: true,
        autonomyLevel: true,
        timezoneMode: true,
        timezone: true,
        sendWindow: true,
        startAt: true,
        dailyCap: true,
        allowCatchAll: true,
        createdByUserId: true,
        launchedAt: true,
        approvedAt: true,
        generationPausedReason: true,
        generationPausedAt: true,
        pausedReason: true,
        settings: true,
        rowVersion: true,
        createdAt: true,
        updatedAt: true,
        businessProfile: { select: { id: true, name: true } },
        icp: { select: { id: true, name: true, status: true } },
        offering: { select: { id: true, name: true } },
        steps: {
          orderBy: { stepOrder: 'asc' },
          select: {
            id: true,
            stepOrder: true,
            type: true,
            intent: true,
            delayDays: true,
            businessDaysOnly: true,
            threadMode: true,
            aiInstructions: true,
            subjectTemplate: true,
            bodyTemplate: true,
          },
        },
        mailboxes: {
          orderBy: { createdAt: 'asc' },
          select: {
            weight: true,
            inboxConnection: {
              select: {
                id: true,
                emailAddress: true,
                displayName: true,
                status: true,
                ownerUserId: true,
                dailyLimit: true,
                rampUp: true,
                deletedAt: true,
              },
            },
          },
        },
        approvals: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            status: true,
            comment: true,
            requestedByUserId: true,
            decidedByUserId: true,
            createdAt: true,
            decidedAt: true,
          },
        },
      },
    });
    if (!row) throw campaignNotFound();
    const [counts, workspace, leadRefill] = await Promise.all([
      access.db.campaignRecipient.groupBy({
        by: ['status'],
        where: { workspaceId, campaignId },
        _count: { _all: true },
      }),
      // `workspaces` is not tenant-scoped; read the time zone by id (a read model, ADR-0035).
      this.prisma.workspace.findUniqueOrThrow({
        where: { id: workspaceId },
        select: { defaultTimezone: true },
      }),
      this.leadRuns.refillView(access, campaignId, row),
    ]);
    const approval = row.approvals[0];
    const names = await userNames(this.prisma, [
      approval?.requestedByUserId,
      approval?.decidedByUserId,
    ]);
    const now = new Date();
    const mailboxes = row.mailboxes.map((m) => {
      const box = m.inboxConnection;
      const { limit, rampingUp } = effectiveDailyLimit(
        box.dailyLimit,
        parseRampUp(box.rampUp),
        now,
      );
      return {
        inboxConnectionId: box.id,
        emailAddress: box.emailAddress,
        displayName: box.displayName,
        status: box.deletedAt ? 'DISCONNECTED' : box.status,
        ownerUserId: box.ownerUserId,
        weight: m.weight,
        dailyLimit: limit,
        rampingUp,
      };
    });
    const byStatus: Partial<Record<RecipientStatus, number>> = {};
    for (const c of counts) byStatus[c.status] = c._count._all;
    const settings = access.settings.defaultSendWindow;
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      businessProfile: row.businessProfile,
      icp: row.icp,
      offering: row.offering,
      autonomyLevel: row.autonomyLevel,
      allowedAutonomy: (await this.entitlements.get(access.workspaceId)).autonomy,
      timezoneMode: row.timezoneMode,
      timezone: row.timezone,
      workspaceTimezone: workspace.defaultTimezone,
      sendWindow: sendWindowOf(row.sendWindow, settings),
      startAt: row.startAt?.toISOString() ?? null,
      dailyCap: row.dailyCap,
      allowCatchAll: row.allowCatchAll,
      steps: row.steps.map((s) => ({
        ...s,
        intent: s.intent,
        threadMode: s.threadMode,
      })),
      mailboxes,
      dailyCapacity: combinedDailyCapacity(
        mailboxes.filter((m) => m.status === 'CONNECTED').map((m) => m.dailyLimit),
        row.dailyCap,
      ),
      enrollments: {
        total: counts.reduce((s, c) => s + c._count._all, 0),
        byStatus,
      },
      editable: editableIn(row.status),
      approval: approval
        ? {
            id: approval.id,
            status: approval.status,
            comment: approval.comment,
            requestedBy: personOf(names, approval.requestedByUserId),
            decidedBy: personOf(names, approval.decidedByUserId),
            createdAt: approval.createdAt.toISOString(),
            decidedAt: approval.decidedAt?.toISOString() ?? null,
          }
        : null,
      generationPaused:
        row.generationPausedReason === 'OUT_OF_CREDITS' && row.generationPausedAt
          ? { reason: 'OUT_OF_CREDITS', since: row.generationPausedAt.toISOString() }
          : null,
      pausedReason: row.status === 'PAUSED' ? row.pausedReason : null,
      launchedAt: row.launchedAt?.toISOString() ?? null,
      approvedAt: row.approvedAt?.toISOString() ?? null,
      createdByUserId: row.createdByUserId,
      leadRefill,
      rowVersion: row.rowVersion,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /** Enrolled leads, newest first (keyset on enrolled_at + id). */
  async enrollments(
    access: WorkspaceAccess,
    campaignId: string,
    query: { limit: number; cursor?: string | undefined },
  ): Promise<CampaignEnrollmentPage> {
    const workspaceId = access.workspaceId;
    const exists = await access.db.campaign.findFirst({
      where: { id: campaignId, workspaceId, deletedAt: null },
      select: { id: true },
    });
    if (!exists) throw campaignNotFound();
    const position = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const rows = await access.db.campaignRecipient.findMany({
      where: { workspaceId, campaignId, ...afterDesc('enrolledAt', position) },
      orderBy: [{ enrolledAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: {
        id: true,
        status: true,
        enrolledAt: true,
        currentStepOrder: true,
        lastSentAt: true,
        stopReason: true,
        lastBlockReason: true,
        pausedUntil: true,
        contact: {
          select: {
            id: true,
            fullName: true,
            email: true,
            title: true,
            company: { select: { name: true } },
          },
        },
        lead: { select: { id: true, tier: true, score: true } },
        inboxConnection: { select: { id: true, emailAddress: true } },
      },
    });
    const page = pageOf(rows, query.limit, (r) => r.enrolledAt, this.env.SESSION_PEPPER);
    return {
      data: page.rows.map((r) => ({
        id: r.id,
        status: r.status,
        enrolledAt: r.enrolledAt.toISOString(),
        contact: {
          id: r.contact.id,
          fullName: r.contact.fullName,
          email: r.contact.email,
          title: r.contact.title,
          companyName: r.contact.company?.name ?? null,
        },
        lead: r.lead,
        mailbox: r.inboxConnection,
        stepsSent: r.currentStepOrder,
        lastSentAt: r.lastSentAt?.toISOString() ?? null,
        stopReason: r.stopReason,
        lastBlockReason: r.lastBlockReason,
        pausedUntil: r.pausedUntil?.toISOString() ?? null,
      })),
      nextCursor: page.nextCursor,
    };
  }
}
