import { Injectable } from '@nestjs/common';
import type {
  IcpCompare,
  IcpDetail,
  IcpGeneration,
  IcpLineageSummary,
  IcpVersion,
  ProfileIcps,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { CREDIT_COSTS_MILLI, MILLICREDITS_PER_CREDIT } from '../../../platform/billing/plans.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { diffIcps, FREE_ICP_GENERATIONS } from '../domain/index.js';
import {
  firmographicsOf,
  generationSelect,
  type IcpRow,
  icpSelect,
  toIcpDetail,
  toIcpGeneration,
  toIcpVersion,
} from './icp-mapper.js';

const versionSelect = {
  id: true,
  lineageId: true,
  version: true,
  status: true,
  name: true,
  activatedAt: true,
  createdAt: true,
} as const;

/** Read side of the icp module. Every lookup is scoped to `{ workspaceId }`. */
@Injectable()
export class IcpQueries {
  async row(access: WorkspaceAccess, icpId: string): Promise<IcpRow> {
    const row = (await access.db.icp.findFirst({
      where: { id: icpId, workspaceId: access.workspaceId, deletedAt: null },
      select: icpSelect,
    })) as IcpRow | null;
    if (!row) throw new DomainError('NOT_FOUND', 'ICP not found.');
    return row;
  }

  async detail(access: WorkspaceAccess, icpId: string): Promise<IcpDetail> {
    const row = await this.row(access, icpId);
    const draft =
      row.status === 'ACTIVE'
        ? await access.db.icp.findFirst({
            where: {
              workspaceId: access.workspaceId,
              lineageId: row.lineageId,
              status: 'DRAFT',
              previousVersionId: { not: null },
              deletedAt: null,
            },
            select: { id: true },
          })
        : null;
    return toIcpDetail(row, draft?.id ?? null);
  }

  async versions(access: WorkspaceAccess, icpId: string): Promise<IcpVersion[]> {
    const row = await this.row(access, icpId);
    const rows = await access.db.icp.findMany({
      where: { workspaceId: access.workspaceId, lineageId: row.lineageId, deletedAt: null },
      orderBy: { version: 'desc' },
      select: versionSelect,
    });
    return rows.map(toIcpVersion);
  }

  async compare(access: WorkspaceAccess, icpId: string): Promise<IcpCompare> {
    const current = await this.row(access, icpId);
    if (!current.previousVersionId) return { previous: null, changes: [] };
    const previous = (await access.db.icp.findFirst({
      where: { id: current.previousVersionId, workspaceId: access.workspaceId },
      select: icpSelect,
    })) as IcpRow | null;
    if (!previous) return { previous: null, changes: [] };
    return {
      previous: toIcpVersion(previous),
      changes: diffIcps(toIcpDetail(previous), toIcpDetail(current)),
    };
  }

  /** The profile's ICP lineages (newest version of each), the latest generation and its cost. */
  async forProfile(access: WorkspaceAccess, profileId: string): Promise<ProfileIcps> {
    const profile = await access.db.businessProfile.findFirst({
      where: { id: profileId, workspaceId: access.workspaceId, deletedAt: null },
      select: { id: true },
    });
    if (!profile) throw new DomainError('NOT_FOUND', 'Business profile not found.');
    const [rows, latest, completed] = await Promise.all([
      access.db.icp.findMany({
        where: { workspaceId: access.workspaceId, businessProfileId: profileId, deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { version: 'asc' }],
        select: {
          ...versionSelect,
          firmographics: true,
          _count: { select: { targetSegments: true } },
        },
      }),
      access.db.icpGeneration.findFirst({
        where: { workspaceId: access.workspaceId, businessProfileId: profileId },
        orderBy: { createdAt: 'desc' },
        select: generationSelect,
      }),
      access.db.icpGeneration.count({
        where: {
          workspaceId: access.workspaceId,
          businessProfileId: profileId,
          status: 'COMPLETED',
        },
      }),
    ]);
    const lineages = new Map<string, typeof rows>();
    for (const r of rows) lineages.set(r.lineageId, [...(lineages.get(r.lineageId) ?? []), r]);
    const data: IcpLineageSummary[] = [];
    for (const [lineageId, versions] of lineages) {
      const newest = versions.reduce((a, b) => (b.version > a.version ? b : a));
      const active = versions.find((v) => v.status === 'ACTIVE') ?? null;
      // A fully archived lineage is history only: it stays reachable through its versions.
      if (!active && newest.status === 'ARCHIVED') continue;
      const shown = newest;
      const f = firmographicsOf(shown.firmographics);
      data.push({
        lineageId,
        latest: toIcpVersion(shown),
        active: active ? toIcpVersion(active) : null,
        versions: versions.length,
        personas: shown._count.targetSegments,
        industries: f.industries,
        countries: f.countries,
      });
    }
    const free = Math.max(0, FREE_ICP_GENERATIONS - completed);
    return {
      data,
      latestGeneration: latest ? toIcpGeneration(latest) : null,
      nextGeneration: {
        credits: free > 0 ? 0 : CREDIT_COSTS_MILLI.ICP_GENERATION / MILLICREDITS_PER_CREDIT,
        free: free > 0,
        freeRemaining: free,
      },
    };
  }

  async generation(access: WorkspaceAccess, generationId: string): Promise<IcpGeneration> {
    const row = await access.db.icpGeneration.findFirst({
      where: { id: generationId, workspaceId: access.workspaceId },
      select: generationSelect,
    });
    if (!row) throw new DomainError('NOT_FOUND', 'ICP generation not found.');
    return toIcpGeneration(row);
  }
}
