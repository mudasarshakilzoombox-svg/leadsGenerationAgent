import { Injectable } from '@nestjs/common';
import type { Milestone, MilestoneKey, OnboardingState } from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { onboardingStep, pendingMilestones } from '../domain/index.js';

/**
 * Guided onboarding read model (PRD WS-08, ADR-0043). Reads profiles, analyses, ICPs, campaigns
 * and meetings through the tenant client (reads across modules are allowed for read models, ADR-0035); the only
 * table it owns is `user_milestones`.
 */
@Injectable()
export class OnboardingQueries {
  async state(
    access: WorkspaceAccess,
    user: { emailVerified: boolean },
    profileId?: string,
  ): Promise<OnboardingState> {
    const db = access.db;
    const profile = profileId
      ? await db.businessProfile.findFirst({
          where: { id: profileId, workspaceId: access.workspaceId, deletedAt: null },
          select: { id: true, status: true, lastAnalyzedAt: true },
        })
      : await db.businessProfile.findFirst({
          where: { deletedAt: null, archivedAt: null },
          orderBy: { createdAt: 'desc' },
          select: { id: true, status: true, lastAnalyzedAt: true },
        });
    if (profileId && !profile) throw new DomainError('NOT_FOUND', 'Business not found.');

    const [analysis, icps, milestones] = await Promise.all([
      profile
        ? db.websiteAnalysis.findFirst({
            where: { businessProfileId: profile.id },
            orderBy: { createdAt: 'desc' },
            select: { status: true },
          })
        : null,
      profile
        ? db.icp.findMany({
            where: { businessProfileId: profile.id, deletedAt: null },
            select: { id: true, status: true },
          })
        : [],
      this.pendingMilestones(access),
    ]);

    const step = onboardingStep({
      emailVerified: user.emailVerified,
      profile,
      analysisStatus: analysis?.status ?? null,
      icpStatuses: icps.map((i) => i.status),
    });
    return {
      step,
      profileId: profile?.id ?? null,
      activeIcpId: icps.find((i) => i.status === 'ACTIVE')?.id ?? null,
      suggestedName: access.workspace.name,
      suggestedWebsiteUrl: access.settings.websiteUrl,
      milestones,
    };
  }

  /** Milestones the caller has not seen yet (shown once). */
  async pendingMilestones(access: WorkspaceAccess): Promise<Milestone[]> {
    const [firstActivation, firstLaunch, firstMeeting, member, seen] = await Promise.all([
      access.db.icp.aggregate({
        where: { activatedAt: { not: null } },
        _min: { activatedAt: true },
      }),
      access.db.campaign.aggregate({
        where: { launchedAt: { not: null } },
        _min: { launchedAt: true },
      }),
      access.db.meeting.aggregate({ _min: { createdAt: true } }),
      access.db.workspaceMember.findFirst({
        where: { userId: access.userId },
        select: { joinedAt: true },
      }),
      access.db.userMilestone.findMany({
        where: { userId: access.userId },
        select: { key: true },
      }),
    ]);
    if (!member) return [];
    return pendingMilestones({
      achieved: {
        FIRST_ICP_ACTIVATED: firstActivation._min.activatedAt,
        FIRST_CAMPAIGN_LAUNCHED: firstLaunch._min.launchedAt,
        FIRST_MEETING_BOOKED: firstMeeting._min.createdAt,
      },
      joinedAt: member.joinedAt,
      seen: new Set<MilestoneKey>(seen.map((s) => s.key)),
    });
  }
}
