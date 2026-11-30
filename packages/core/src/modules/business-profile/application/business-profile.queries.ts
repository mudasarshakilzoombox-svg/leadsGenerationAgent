import { Injectable } from '@nestjs/common';
import type { AnalysisRun, BusinessProfileDetail, BusinessProfileList } from '@lga/contracts';
import { PlanLimitPolicy } from '../../billing/index.js';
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
  constructor(private readonly limits: PlanLimitPolicy) {}

  /** BIZ-06: the workspace's profiles (active or archived) and the plan usage for the Meter. */
  async list(access: WorkspaceAccess, archived: boolean): Promise<BusinessProfileList> {
    const [rows, used, limit] = await Promise.all([
      access.db.businessProfile.findMany({
        where: {
          workspaceId: access.workspaceId,
          deletedAt: null,
          archivedAt: archived ? { not: null } : null,
        },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: 200,
        select: {
          id: true,
          name: true,
          domain: true,
          websiteUrl: true,
          status: true,
          archivedAt: true,
          lastAnalyzedAt: true,
          rowVersion: true,
          _count: { select: { offerings: { where: { archivedAt: null } } } },
          websiteAnalyses: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { status: true },
          },
        },
      }),
      access.db.businessProfile.count({
        where: { workspaceId: access.workspaceId, deletedAt: null, archivedAt: null },
      }),
      this.limits.limitFor(access.workspaceId, 'businessProfiles'),
    ]);
    return {
      data: rows.map((r) => ({
        id: r.id,
        name: r.name,
        domain: r.domain,
        websiteUrl: r.websiteUrl,
        status: r.status,
        archivedAt: r.archivedAt?.toISOString() ?? null,
        lastAnalyzedAt: r.lastAnalyzedAt?.toISOString() ?? null,
        offeringsCount: r._count.offerings,
        latestAnalysisStatus: r.websiteAnalyses[0]?.status ?? null,
        rowVersion: r.rowVersion,
      })),
      usage: { used, limit: Math.min(limit, 1_000_000) },
    };
  }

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
