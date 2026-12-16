import { Injectable } from '@nestjs/common';
import {
  type QuickStartRequest,
  QuickStartRequestSchema,
  type QuickStartResult,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { DiscoveryService, estimateOf } from '../../prospecting/index.js';
import { LeadRunJobs } from '../infrastructure/lead-run-jobs.js';
import { CampaignsService } from './campaigns.service.js';
import { LeadRunQueries } from './lead-run.queries.js';

/** Senders a Quick start campaign gets at most (the wizard allows the same). */
const MAX_SENDERS = 40;

/**
 * Quick start (CAM-13, ADR-0064): one form takes an active ICP and an estimated discovery run to
 * a Draft campaign whose leads are found, checked, enrolled and given step-1 drafts by a campaign
 * lead run. The drafts wait for review; nothing is approved or sent automatically.
 */
@Injectable()
export class QuickStartService {
  constructor(
    private readonly campaigns: CampaignsService,
    private readonly discovery: DiscoveryService,
    private readonly jobs: LeadRunJobs,
    private readonly queries: LeadRunQueries,
    private readonly audit: AuditService,
  ) {}

  async start(
    access: WorkspaceAccess,
    input: QuickStartRequest,
    meta: RequestMeta,
  ): Promise<QuickStartResult> {
    const body = QuickStartRequestSchema.parse(input);
    if (!access.can('prospects.discover') || !access.can('drafts.generate')) {
      throw new DomainError(
        'PERMISSION_DENIED',
        'Quick start finds leads and writes drafts. Ask an Owner or Admin for those permissions.',
      );
    }
    const workspaceId = access.workspaceId;
    const run = await access.db.discoveryRun.findFirst({
      where: { id: body.discoveryRunId, workspaceId },
      select: { id: true, status: true, icpId: true, estimate: true },
    });
    if (!run) throw new DomainError('NOT_FOUND', 'Lead search not found.');
    if (run.icpId !== body.icpId) {
      throw new DomainError('VALIDATION_FAILED', 'This lead search is for another ICP.', {
        errors: [
          { pointer: '/discoveryRunId', code: 'icp_mismatch', message: 'Estimate this ICP again.' },
        ],
      });
    }
    const estimate = estimateOf(run);
    if (run.status !== 'AWAITING_CONFIRMATION' || !estimate) {
      throw new DomainError(
        'ILLEGAL_STATE_TRANSITION',
        'This lead search has already started or has no estimate. Estimate it again.',
        { extensions: { reason: 'SEARCH_NOT_STARTABLE' } },
      );
    }
    // Checked before anything is created, so the form can ask and retry.
    if (estimate.requiresConfirmation && !body.confirmed) {
      throw new DomainError(
        'PRECONDITION_REQUIRED',
        `This search may add up to ${estimate.contacts.toLocaleString('en-US')} contacts. Confirm to run it.`,
        {
          extensions: {
            reason: 'CONFIRMATION_REQUIRED',
            contacts: estimate.contacts,
            threshold: estimate.threshold,
          },
        },
      );
    }
    const used = await access.db.campaignLeadRun.count({
      where: { workspaceId, discoveryRunId: run.id },
    });
    if (used > 0) {
      throw new DomainError('CONFLICT', 'This lead search already belongs to a campaign.');
    }
    // The user's own connected mailboxes (Members may only add their own, CAM-07).
    const senders = await access.db.inboxConnection.findMany({
      where: { workspaceId, ownerUserId: access.userId, status: 'CONNECTED', deletedAt: null },
      orderBy: { createdAt: 'asc' },
      take: MAX_SENDERS,
      select: { id: true },
    });

    let leadRunId = '';
    const { id: campaignId } = await this.campaigns.create(
      access,
      {
        name: body.name,
        businessProfileId: body.businessProfileId,
        icpId: body.icpId,
        offeringId: body.offeringId ?? null,
      },
      meta,
      async (tx, id) => {
        if (senders.length > 0) {
          await tx.campaignMailbox.createMany({
            data: senders.map((s) => ({
              workspaceId,
              campaignId: id,
              inboxConnectionId: s.id,
              weight: 1,
            })),
          });
        }
        const leadRun = await tx.campaignLeadRun.create({
          data: {
            workspaceId,
            campaignId: id,
            kind: 'QUICK_START',
            discoveryRunId: run.id,
            actorUserId: access.userId,
            tiers: body.tiers,
          },
          select: { id: true },
        });
        leadRunId = leadRun.id;
        await this.audit.record(
          {
            action: 'campaign.quick_started',
            workspaceId,
            actorUserId: access.userId,
            targetType: 'campaign',
            targetId: id,
            metadata: {
              leadRunId: leadRun.id,
              discoveryRunId: run.id,
              tiers: body.tiers.join(','),
              senders: senders.length,
              contacts: estimate.contacts,
            },
          },
          meta,
          tx,
        );
      },
    );

    try {
      await this.discovery.start(access, run.id, { confirmed: body.confirmed }, meta);
    } catch (error) {
      // The campaign stays a Draft; its page shows the failed run and how to add leads.
      await access.db.campaignLeadRun.updateMany({
        where: { id: leadRunId, workspaceId, status: 'FINDING' },
        data: { status: 'FAILED', failureCode: 'START_FAILED', finishedAt: new Date() },
      });
      if (error instanceof DomainError) {
        throw new DomainError(error.code, error.message, {
          status: error.status,
          ...(error.errors ? { errors: error.errors } : {}),
          extensions: { ...error.extensions, campaignId, leadRunId },
        });
      }
      throw error;
    }
    // The discovery may already be over (a tiny search): make sure the run is looked at.
    await this.jobs.enqueue({
      workspaceId,
      leadRunId,
      actorUserId: access.userId,
      requestId: meta.requestId ?? 'api',
      trigger: 'start',
    });
    return { campaignId, run: await this.queries.byId(access, leadRunId) };
  }
}
