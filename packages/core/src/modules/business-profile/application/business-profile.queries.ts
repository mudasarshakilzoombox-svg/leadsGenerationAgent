import { Injectable } from '@nestjs/common';
import type { AnalysisRun, BusinessProfileDetail } from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import {
  type AnalysisRow,
  analysisSelect,
  type OfferingRow,
  offeringSelect,
  type ProfileRow,
  profileSelect,
  parseStoredExtraction,
  toAnalysisRun,
  toDetail,
} from './profile-mapper.js';

const notFound = () => new DomainError('NOT_FOUND', 'Business profile not found.');

/** Read side of the business-profile module. Every lookup is `{ id, workspaceId }`. */
@Injectable()
export class BusinessProfileQueries {
  async profileOrThrow(access: WorkspaceAccess, profileId: string): Promise<ProfileRow> {
    const row = (await access.db.businessProfile.findFirst({
      where: { id: profileId, workspaceId: access.workspaceId, deletedAt: null },
      select: profileSelect,
    })) as ProfileRow | null;
    if (!row) throw notFound();
    return row;
  }

  async detail(access: WorkspaceAccess, profileId: string): Promise<BusinessProfileDetail> {
    const profile = await this.profileOrThrow(access, profileId);
    const [offerings, latest, completed, lastCompleted] = await Promise.all([
      access.db.offering.findMany({
        where: { businessProfileId: profileId, workspaceId: access.workspaceId },
        select: offeringSelect,
        orderBy: { sortOrder: 'asc' },
      }) as Promise<OfferingRow[]>,
      access.db.websiteAnalysis.findFirst({
        where: { businessProfileId: profileId, workspaceId: access.workspaceId },
        orderBy: { createdAt: 'desc' },
        select: analysisSelect,
      }) as Promise<AnalysisRow | null>,
      access.db.websiteAnalysis.count({
        where: {
          businessProfileId: profileId,
          workspaceId: access.workspaceId,
          status: 'COMPLETED',
        },
      }),
      access.db.websiteAnalysis.findFirst({
        where: {
          businessProfileId: profileId,
          workspaceId: access.workspaceId,
          status: 'COMPLETED',
        },
        orderBy: { finishedAt: 'desc' },
        select: { extraction: true },
      }),
    ]);
    const stored = parseStoredExtraction(lastCompleted?.extraction);
    return toDetail({
      profile,
      offerings,
      latest,
      unverifiedOfferingNames: stored?.unverified.offerings ?? [],
      completedAnalyses: completed,
    });
  }

  async analysis(access: WorkspaceAccess, analysisId: string): Promise<AnalysisRun> {
    const row: AnalysisRow | null = await access.db.websiteAnalysis.findFirst({
      where: { id: analysisId, workspaceId: access.workspaceId },
      select: analysisSelect,
    });
    if (!row) throw new DomainError('NOT_FOUND', 'Analysis not found.');
    return toAnalysisRun(row);
  }
}
