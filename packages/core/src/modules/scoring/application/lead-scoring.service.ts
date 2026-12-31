import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  type AuditAction,
  DEFAULT_SCORING_WEIGHTS,
  type DisqualifyLeadRequest,
  type IcpScoring,
  type LeadScoreCard,
  type Tier,
  type TierOverrideRequest,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { LEADS_TOP_TIER, type LeadsTopTierEvent } from '../../../platform/events/domain-events.js';
import { RateLimiter, type RateLimitRule } from '../../../platform/rate-limit/rate-limiter.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { enteredTopTier, weightsOf } from '../domain/index.js';
import { ScoringJobs } from '../infrastructure/scoring-jobs.js';
import { LeadScoreCards, restorableStage } from './lead-score-cards.js';

/** Rescoring is free, but a full lineage is a lot of work: 10 requests per minute per workspace. */
export const RESCORE_LIMIT: RateLimitRule = {
  scope: 'scoring:rescore',
  limit: 10,
  windowSeconds: 60,
};

const leadNotFound = () => new DomainError('NOT_FOUND', 'Lead not found.');

interface LeadRef {
  id: string;
  icpId: string;
  stage: string;
  tier: Tier | null;
  tierOverride: Tier | null;
  contact: { companyId: string | null };
}

/**
 * People acting on scores (PRD SCO-03, SCO-04; ADR-0052): override a lead's tier or disqualify it
 * with a reason (both visible and reversible, audited, on the lead timeline), and rescore every
 * lead of an ICP with its active version, with progress from the database. Reasons are stored on
 * the lead only, never in audit rows or the timeline.
 */
@Injectable()
export class LeadScoringService {
  constructor(
    private readonly audit: AuditService,
    private readonly jobs: ScoringJobs,
    private readonly cards: LeadScoreCards,
    private readonly events: EventEmitter2,
    private readonly limiter: RateLimiter,
  ) {}

  async overrideTier(
    access: WorkspaceAccess,
    leadId: string,
    body: TierOverrideRequest,
    meta: RequestMeta,
  ): Promise<LeadScoreCard> {
    const lead = await this.lead(access, leadId);
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      await tx.lead.updateMany({
        where: { id: lead.id, workspaceId: access.workspaceId },
        data: {
          tierOverride: body.tier,
          overrideReason: body.reason,
          overriddenAt: new Date(),
          overriddenByUserId: access.userId,
          tier: body.tier,
        },
      });
      await this.timeline(tx, access, lead.id, 'TIER_OVERRIDDEN', {
        from: lead.tier,
        to: body.tier,
      });
      await this.record(tx, access, 'lead.tier_overridden', lead, meta, {
        from: lead.tier ?? 'none',
        to: body.tier,
      });
    });
    await this.topTier(access, lead, body.tier);
    return this.cards.forLead(access, lead.id);
  }

  async clearOverride(
    access: WorkspaceAccess,
    leadId: string,
    meta: RequestMeta,
  ): Promise<LeadScoreCard> {
    const lead = await this.lead(access, leadId);
    if (!lead.tierOverride) return this.cards.forLead(access, lead.id);
    const latest = await access.db.leadScore.findFirst({
      where: { workspaceId: access.workspaceId, leadId: lead.id },
      select: { tier: true },
      orderBy: { computedAt: 'desc' },
    });
    const computed = latest?.tier ?? null;
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      await tx.lead.updateMany({
        where: { id: lead.id, workspaceId: access.workspaceId },
        data: {
          tierOverride: null,
          overrideReason: null,
          overriddenAt: null,
          overriddenByUserId: null,
          tier: computed,
        },
      });
      await this.timeline(tx, access, lead.id, 'TIER_OVERRIDDEN', {
        from: lead.tier,
        to: computed,
        cleared: true,
      });
      await this.record(tx, access, 'lead.override_cleared', lead, meta, {
        from: lead.tierOverride ?? 'none',
        to: computed ?? 'none',
      });
    });
    await this.topTier(access, lead, computed);
    return this.cards.forLead(access, lead.id);
  }

  async disqualify(
    access: WorkspaceAccess,
    leadId: string,
    body: DisqualifyLeadRequest,
    meta: RequestMeta,
  ): Promise<LeadScoreCard> {
    const lead = await this.lead(access, leadId);
    if (lead.stage === 'DISQUALIFIED') {
      throw new DomainError('CONFLICT', 'This lead is already disqualified.');
    }
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const { count } = await tx.lead.updateMany({
        where: { id: lead.id, workspaceId: access.workspaceId, stage: lead.stage as never },
        data: { stage: 'DISQUALIFIED', disqualifiedReason: body.reason },
      });
      if (count === 0)
        throw new DomainError('CONFLICT', 'This lead changed. Reload and try again.');
      // The stage before, so "Requalify" can restore it (ADR-0052).
      await this.timeline(tx, access, lead.id, 'DISQUALIFIED', { from: lead.stage });
      await this.record(tx, access, 'lead.disqualified', lead, meta, { from: lead.stage });
    });
    return this.cards.forLead(access, lead.id);
  }

  async requalify(
    access: WorkspaceAccess,
    leadId: string,
    meta: RequestMeta,
  ): Promise<LeadScoreCard> {
    const lead = await this.lead(access, leadId);
    // "Not interested" (INB-03, ADR-0065) is undone the same way: back to the stage before.
    const from = lead.stage;
    if (from !== 'DISQUALIFIED' && from !== 'NOT_INTERESTED') {
      throw new DomainError('CONFLICT', 'This lead is not disqualified.');
    }
    const last = await access.db.leadActivity.findFirst({
      where: {
        workspaceId: access.workspaceId,
        leadId: lead.id,
        ...(from === 'DISQUALIFIED'
          ? { type: 'DISQUALIFIED' }
          : { type: 'STAGE_CHANGED', metadata: { path: ['to'], equals: 'NOT_INTERESTED' } }),
      },
      select: { metadata: true },
      orderBy: { occurredAt: 'desc' },
    });
    const to = restorableStage((last?.metadata as { from?: unknown } | null)?.from) ?? 'NEW';
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const { count } = await tx.lead.updateMany({
        where: { id: lead.id, workspaceId: access.workspaceId, stage: from },
        data: { stage: to, disqualifiedReason: null },
      });
      if (count === 0)
        throw new DomainError('CONFLICT', 'This lead changed. Reload and try again.');
      await this.timeline(tx, access, lead.id, 'STAGE_CHANGED', { from, to });
      await this.record(tx, access, 'lead.requalified', lead, meta, { to });
    });
    await this.topTier(access, { ...lead, stage: to }, lead.tier, null);
    return this.cards.forLead(access, lead.id);
  }

  /**
   * PRD SCO-04 and ICP-03 AC2 ("Rescore with new version"): leads of older versions of this
   * ICP move to this (active) version, one lead per contact; every lead of the lineage is marked
   * for scoring and the job is queued. Leads that could not move (the contact already has a lead
   * on this version) are rescored against their own version.
   */
  async rescore(access: WorkspaceAccess, icpId: string, meta: RequestMeta): Promise<IcpScoring> {
    await this.limiter.consume(RESCORE_LIMIT, access.workspaceId);
    const icp = await this.icp(access, icpId);
    if (icp.status !== 'ACTIVE') {
      throw new DomainError(
        'ILLEGAL_STATE_TRANSITION',
        'Only the active version can rescore leads.',
        {
          extensions: { reason: 'ICP_NOT_ACTIVE' },
        },
      );
    }
    const ws = access.workspaceId;
    const { marked } = await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const moved = await tx.$executeRaw`
        UPDATE leads AS l
           SET icp_id = ${icp.id}::uuid, segment_id = NULL, score_requested_at = now(),
               updated_at = now()
         WHERE l.workspace_id = ${ws}::uuid
           AND l.id IN (
             SELECT DISTINCT ON (o.contact_id) o.id
               FROM leads o
               JOIN icps i ON i.workspace_id = o.workspace_id AND i.id = o.icp_id
              WHERE o.workspace_id = ${ws}::uuid AND i.lineage_id = ${icp.lineageId}::uuid
                AND i.id <> ${icp.id}::uuid
                AND NOT EXISTS (
                  SELECT 1 FROM leads n
                   WHERE n.workspace_id = o.workspace_id AND n.contact_id = o.contact_id
                     AND n.icp_id = ${icp.id}::uuid)
              ORDER BY o.contact_id, i.version DESC, o.created_at DESC)`;
      const marked = await tx.$executeRaw`
        UPDATE leads AS l SET score_requested_at = now()
          FROM icps i
         WHERE l.workspace_id = ${ws}::uuid AND i.workspace_id = l.workspace_id
           AND i.id = l.icp_id AND i.lineage_id = ${icp.lineageId}::uuid`;
      await this.audit.record(
        {
          action: 'leads.rescore_requested',
          workspaceId: ws,
          actorUserId: access.userId,
          targetType: 'icp',
          targetId: icp.id,
          metadata: { version: icp.version, moved, marked },
        },
        meta,
        tx,
      );
      return { moved, marked };
    });
    if (marked > 0) {
      await this.jobs.enqueue({
        workspaceId: ws,
        actorUserId: access.userId,
        requestId: meta.requestId ?? randomUUID(),
      });
    }
    return this.icpScoring(access, icp.id);
  }

  /** Weights and rescore progress of one ICP version (SCO-04: progress survives reloads). */
  async icpScoring(access: WorkspaceAccess, icpId: string): Promise<IcpScoring> {
    const icp = await this.icp(access, icpId);
    const live = { contact: { deletedAt: null } };
    const [total, pending, onOlderVersions] = await Promise.all([
      access.db.lead.count({ where: { workspaceId: access.workspaceId, icpId: icp.id, ...live } }),
      access.db.lead.count({
        where: {
          workspaceId: access.workspaceId,
          icpId: icp.id,
          scoreRequestedAt: { not: null },
          ...live,
        },
      }),
      access.db.lead.count({
        where: {
          workspaceId: access.workspaceId,
          icp: { lineageId: icp.lineageId, version: { lt: icp.version } },
          ...live,
        },
      }),
    ]);
    return {
      icpId: icp.id,
      version: icp.version,
      status: icp.status,
      weights: weightsOf(icp.scoringWeights),
      defaultWeights: { ...DEFAULT_SCORING_WEIGHTS },
      leads: { total, pending, onOlderVersions },
    };
  }

  // ------------------------------------------------------------------ helpers

  private async lead(access: WorkspaceAccess, leadId: string): Promise<LeadRef> {
    const lead = await access.db.lead.findFirst({
      where: { id: leadId, workspaceId: access.workspaceId, contact: { deletedAt: null } },
      select: {
        id: true,
        icpId: true,
        stage: true,
        tier: true,
        tierOverride: true,
        contact: { select: { companyId: true } },
      },
    });
    if (!lead) throw leadNotFound();
    return lead;
  }

  private async icp(access: WorkspaceAccess, icpId: string) {
    const icp = await access.db.icp.findFirst({
      where: { id: icpId, workspaceId: access.workspaceId, deletedAt: null },
      select: {
        id: true,
        lineageId: true,
        version: true,
        status: true,
        scoringWeights: true,
      },
    });
    if (!icp) throw new DomainError('NOT_FOUND', 'ICP not found.');
    return icp;
  }

  private async timeline(
    tx: TenantClient,
    access: WorkspaceAccess,
    leadId: string,
    type: 'TIER_OVERRIDDEN' | 'DISQUALIFIED' | 'STAGE_CHANGED',
    metadata: Record<string, string | boolean | null>,
  ): Promise<void> {
    await tx.leadActivity.create({
      data: {
        workspaceId: access.workspaceId,
        leadId,
        type,
        actorType: 'USER',
        actorUserId: access.userId,
        metadata,
      },
    });
  }

  private async record(
    tx: TenantClient,
    access: WorkspaceAccess,
    action: AuditAction,
    lead: LeadRef,
    meta: RequestMeta,
    metadata: Record<string, string>,
  ): Promise<void> {
    await this.audit.record(
      {
        action,
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'lead',
        targetId: lead.id,
        metadata: { ...metadata, icpId: lead.icpId },
      },
      meta,
      tx,
    );
  }

  /** ENR-04 AC1: a lead entering A or B by a person's hand gets homepage research too. */
  private async topTier(
    access: WorkspaceAccess,
    lead: LeadRef,
    after: Tier | null,
    before: Tier | null = lead.tier,
  ): Promise<void> {
    if (!lead.contact.companyId || lead.stage === 'DISQUALIFIED') return;
    if (!enteredTopTier(before, after)) return;
    const event: LeadsTopTierEvent = {
      workspaceId: access.workspaceId,
      companyIds: [lead.contact.companyId],
    };
    await this.events.emitAsync(LEADS_TOP_TIER, event);
  }
}
