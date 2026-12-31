import { Injectable } from '@nestjs/common';
import type { AuditAction, IcpDetail, Persona, UpdateIcpRequest } from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { staleVersion } from '../../../platform/http/etag.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { canActivate, canArchive, editAction } from '../domain/index.js';
import {
  exclusionsOf,
  firmographicsOf,
  type IcpRow,
  icpSelect,
  toIcpDetail,
} from './icp-mapper.js';
import { IcpQueries } from './icp.queries.js';

type Tx = Parameters<Parameters<WorkspaceAccess['db']['$transaction']>[0]>[0];

const FIELD_COLUMNS = [
  'name',
  'offeringIds',
  'firmographics',
  'exclusions',
  'painPoints',
  'buyingTriggers',
  'rationale',
  'scoringWeights',
] as const;

/**
 * ICP editing, versioning and activation (PRD ICP-02, ICP-03, ADR-0042). A DRAFT is edited in
 * place; editing the ACTIVE version creates the next version as a DRAFT and keeps the active one
 * live; activating archives the lineage's current ACTIVE in the same transaction. The database
 * enforces one ACTIVE and one open draft per lineage (partial unique indexes).
 */
@Injectable()
export class IcpsService {
  constructor(
    private readonly audit: AuditService,
    private readonly queries: IcpQueries,
  ) {}

  async update(
    access: WorkspaceAccess,
    icpId: string,
    patch: UpdateIcpRequest,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<{ icp: IcpDetail; newVersion: boolean }> {
    const result = await access.db
      .$transaction(async (tx) => {
        const row = await this.locked(tx, access, icpId, expectedVersion);
        await this.assertProfileEditable(tx, access, row.businessProfileId);
        if (patch.offeringIds)
          await this.assertOfferings(tx, access, row.businessProfileId, patch.offeringIds);
        const changed = Object.keys(patch);

        switch (editAction(row.status)) {
          case 'read-only':
            throw new DomainError(
              'ILLEGAL_STATE_TRANSITION',
              'Archived versions are read-only. Activate this version to use it again.',
            );
          case 'in-place': {
            const { count } = await tx.icp.updateMany({
              where: { id: icpId, workspaceId: access.workspaceId, rowVersion: expectedVersion },
              data: { ...columns(patch), origin: 'USER', rowVersion: { increment: 1 } },
            });
            if (count === 0) throw staleVersion();
            if (patch.personas) await this.replacePersonas(tx, access, icpId, patch.personas);
            await this.record(tx, access, 'icp.updated', icpId, meta, {
              fields: changed.join(','),
              version: row.version,
            });
            return { id: icpId, newVersion: false };
          }
          case 'new-version': {
            const open = await tx.icp.findFirst({
              where: {
                workspaceId: access.workspaceId,
                lineageId: row.lineageId,
                status: 'DRAFT',
                previousVersionId: { not: null },
                deletedAt: null,
              },
              select: { id: true, version: true },
            });
            if (open)
              throw new DomainError(
                'CONFLICT',
                `Version ${open.version} of this ICP is already being edited. Continue there.`,
                { extensions: { draftVersionId: open.id } },
              );
            const latest = await tx.icp.aggregate({
              where: { workspaceId: access.workspaceId, lineageId: row.lineageId },
              _max: { version: true },
            });
            const created = await tx.icp.create({
              data: {
                workspaceId: access.workspaceId,
                businessProfileId: row.businessProfileId,
                lineageId: row.lineageId,
                previousVersionId: row.id,
                version: (latest._max.version ?? row.version) + 1,
                status: 'DRAFT',
                name: row.name,
                offeringIds: row.offeringIds,
                firmographics: firmographicsOf(row.firmographics),
                exclusions: exclusionsOf(row.exclusions),
                painPoints: row.painPoints as Prisma.InputJsonValue,
                buyingTriggers: row.buyingTriggers as Prisma.InputJsonValue,
                rationale: row.rationale,
                // Weights carry over to the next version (SCO-01 AC2, ADR-0052).
                scoringWeights: row.scoringWeights as Prisma.InputJsonValue,
                origin: 'USER',
                createdByUserId: access.userId,
                ...columns(patch),
              },
              select: { id: true, version: true },
            });
            await this.replacePersonas(tx, access, created.id, patch.personas ?? toPersonas(row));
            await this.record(tx, access, 'icp.version_created', created.id, meta, {
              fields: changed.join(','),
              version: created.version,
              previousVersionId: row.id,
            });
            return { id: created.id, newVersion: true };
          }
        }
      })
      .catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
          throw new DomainError(
            'CONFLICT',
            'Someone else started a new version of this ICP. Reload.',
          );
        throw error;
      });
    return { icp: await this.queries.detail(access, result.id), newVersion: result.newVersion };
  }

  /** ICP-03 AC1: make this version the one discovery and campaigns use. Audited. */
  async activate(
    access: WorkspaceAccess,
    icpId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<IcpDetail> {
    await access.db.$transaction(async (tx) => {
      const row = await this.locked(tx, access, icpId, expectedVersion);
      await this.assertProfileEditable(tx, access, row.businessProfileId);
      if (!canActivate(row.status)) return;
      const previous = await tx.icp.findFirst({
        where: {
          workspaceId: access.workspaceId,
          lineageId: row.lineageId,
          status: 'ACTIVE',
          deletedAt: null,
        },
        select: { id: true },
      });
      if (previous)
        await tx.icp.updateMany({
          where: { id: previous.id, workspaceId: access.workspaceId, status: 'ACTIVE' },
          data: { status: 'ARCHIVED', rowVersion: { increment: 1 } },
        });
      const { count } = await tx.icp.updateMany({
        where: { id: icpId, workspaceId: access.workspaceId, rowVersion: expectedVersion },
        data: { status: 'ACTIVE', activatedAt: new Date(), rowVersion: { increment: 1 } },
      });
      if (count === 0) throw staleVersion();
      await this.record(tx, access, 'icp.activated', icpId, meta, {
        version: row.version,
        previousActiveId: previous?.id ?? null,
      });
    });
    return this.queries.detail(access, icpId);
  }

  async archive(
    access: WorkspaceAccess,
    icpId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<IcpDetail> {
    await access.db.$transaction(async (tx) => {
      const row = await this.locked(tx, access, icpId, expectedVersion);
      await this.assertProfileEditable(tx, access, row.businessProfileId);
      if (!canArchive(row.status)) return;
      const { count } = await tx.icp.updateMany({
        where: { id: icpId, workspaceId: access.workspaceId, rowVersion: expectedVersion },
        data: { status: 'ARCHIVED', rowVersion: { increment: 1 } },
      });
      if (count === 0) throw staleVersion();
      await this.record(tx, access, 'icp.archived', icpId, meta, {
        version: row.version,
        from: row.status,
      });
    });
    return this.queries.detail(access, icpId);
  }

  private async locked(tx: Tx, access: WorkspaceAccess, icpId: string, expectedVersion: number) {
    const row = (await tx.icp.findFirst({
      where: { id: icpId, workspaceId: access.workspaceId, deletedAt: null },
      select: icpSelect,
    })) as IcpRow | null;
    if (!row) throw new DomainError('NOT_FOUND', 'ICP not found.');
    if (row.rowVersion !== expectedVersion) throw staleVersion();
    return row;
  }

  private async assertProfileEditable(tx: Tx, access: WorkspaceAccess, profileId: string) {
    const profile = await tx.businessProfile.findFirst({
      where: { id: profileId, workspaceId: access.workspaceId, deletedAt: null },
      select: { archivedAt: true },
    });
    if (!profile) throw new DomainError('NOT_FOUND', 'Business profile not found.');
    if (profile.archivedAt)
      throw new DomainError(
        'CONFLICT',
        'This business is archived. Unarchive it to change its ICPs.',
      );
  }

  private async assertOfferings(tx: Tx, access: WorkspaceAccess, profileId: string, ids: string[]) {
    if (!ids.length) return;
    const found = await tx.offering.count({
      where: { id: { in: ids }, businessProfileId: profileId, workspaceId: access.workspaceId },
    });
    if (found !== new Set(ids).size)
      throw new DomainError('UNPROCESSABLE', 'Choose offerings of this business.', {
        errors: [{ pointer: '/offeringIds', code: 'unknown', message: 'Unknown offering.' }],
      });
  }

  /** Personas are rewritten in order. Only drafts are rewritten; they have no leads yet. */
  private async replacePersonas(
    tx: Tx,
    access: WorkspaceAccess,
    icpId: string,
    personas: Persona[],
  ) {
    await tx.targetSegment.deleteMany({ where: { icpId, workspaceId: access.workspaceId } });
    for (const [priority, p] of personas.entries())
      await tx.targetSegment.create({
        data: {
          workspaceId: access.workspaceId,
          icpId,
          name: p.name,
          titleKeywords: p.titleKeywords,
          seniorities: p.seniorities,
          departments: p.departments,
          painPoints: p.painPoints,
          goals: p.goals,
          priority,
        },
      });
  }

  private record(
    tx: Tx,
    access: WorkspaceAccess,
    action: AuditAction,
    icpId: string,
    meta: RequestMeta,
    metadata: Record<string, string | number | null>,
  ): Promise<void> {
    return this.audit.record(
      {
        action,
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'icp',
        targetId: icpId,
        metadata,
      },
      meta,
      tx,
    );
  }
}

interface IcpColumns {
  name?: string;
  offeringIds?: string[];
  firmographics?: Prisma.InputJsonValue;
  exclusions?: Prisma.InputJsonValue;
  painPoints?: Prisma.InputJsonValue;
  buyingTriggers?: Prisma.InputJsonValue;
  rationale?: string | null;
  scoringWeights?: Prisma.InputJsonValue;
}

function columns(patch: UpdateIcpRequest): IcpColumns {
  const data: Record<string, unknown> = {};
  for (const key of FIELD_COLUMNS) if (patch[key] !== undefined) data[key] = patch[key];
  return data;
}

function toPersonas(row: IcpRow): Persona[] {
  return toIcpDetail(row).personas.map(({ id: _id, ...persona }) => persona);
}
