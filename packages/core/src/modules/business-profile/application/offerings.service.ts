import { Injectable } from '@nestjs/common';
import {
  type AuditAction,
  type CreateOfferingRequest,
  CreateOfferingRequestSchema,
  MAX_ACTIVE_OFFERINGS,
  type OfferingSummary,
  type ReorderOfferingsRequest,
  type UpdateOfferingRequest,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { sortOrders, validateReorder } from '../domain/index.js';
import { assertNotArchived, type Tx } from './business-profiles.service.js';
import { type OfferingRow, offeringSelect, toOfferingSummary } from './profile-mapper.js';

const notFound = () => new DomainError('NOT_FOUND', 'Offering not found.');

/**
 * Offerings of a business profile (BIZ-04 AC1): add, edit, archive and reorder. Every call is
 * scoped to `{ workspaceId, businessProfileId }`; archived profiles are read-only. Editing an
 * AI offering makes it the user's (`origin USER`), so a re-analysis never overwrites it.
 * Offerings are not a separate aggregate (03-api §7): last write wins, no If-Match.
 */
@Injectable()
export class OfferingsService {
  constructor(private readonly audit: AuditService) {}

  async create(
    access: WorkspaceAccess,
    profileId: string,
    input: CreateOfferingRequest,
    meta: RequestMeta,
  ): Promise<OfferingSummary> {
    const data = CreateOfferingRequestSchema.parse(input);
    return access.db.$transaction(async (tx) => {
      await this.editableProfile(tx, access, profileId);
      const active = await tx.offering.findMany({
        where: { businessProfileId: profileId, workspaceId: access.workspaceId },
        select: { sortOrder: true, archivedAt: true },
      });
      if (active.filter((o) => !o.archivedAt).length >= MAX_ACTIVE_OFFERINGS)
        throw new DomainError(
          'UNPROCESSABLE',
          `A business can have up to ${MAX_ACTIVE_OFFERINGS} active offerings. Archive one first.`,
        );
      const row = await tx.offering.create({
        data: {
          workspaceId: access.workspaceId,
          businessProfileId: profileId,
          ...data,
          origin: 'USER',
          sortOrder: active.reduce((max, o) => Math.max(max, o.sortOrder), -1) + 1,
        },
        select: offeringSelect,
      });
      await this.record(tx, access, 'offering.created', row.id, profileId, meta);
      return toOfferingSummary(row);
    });
  }

  async update(
    access: WorkspaceAccess,
    profileId: string,
    offeringId: string,
    patch: UpdateOfferingRequest,
    meta: RequestMeta,
  ): Promise<OfferingSummary> {
    return access.db.$transaction(async (tx) => {
      await this.editableProfile(tx, access, profileId);
      const current = await this.offering(tx, access, profileId, offeringId);
      const { archived, ...fields } = patch;
      const restoring = archived === false && current.archivedAt !== null;
      if (restoring) {
        const active = await tx.offering.count({
          where: {
            businessProfileId: profileId,
            workspaceId: access.workspaceId,
            archivedAt: null,
          },
        });
        if (active >= MAX_ACTIVE_OFFERINGS)
          throw new DomainError(
            'UNPROCESSABLE',
            `A business can have up to ${MAX_ACTIVE_OFFERINGS} active offerings. Archive one first.`,
          );
      }
      const edits = Object.keys(fields);
      await tx.offering.updateMany({
        where: { id: offeringId, businessProfileId: profileId, workspaceId: access.workspaceId },
        data: {
          ...fields,
          // An edited offering belongs to the user: re-analysis never touches it again.
          ...(edits.length ? { origin: 'USER' as const } : {}),
          ...(archived === undefined
            ? {}
            : { archivedAt: archived ? (current.archivedAt ?? new Date()) : null }),
        },
      });
      if (edits.length)
        await this.record(tx, access, 'offering.updated', offeringId, profileId, meta, {
          fields: edits.join(','),
        });
      if (archived !== undefined && archived !== (current.archivedAt !== null))
        await this.record(
          tx,
          access,
          archived ? 'offering.archived' : 'offering.unarchived',
          offeringId,
          profileId,
          meta,
        );
      return toOfferingSummary(await this.offering(tx, access, profileId, offeringId));
    });
  }

  async reorder(
    access: WorkspaceAccess,
    profileId: string,
    input: ReorderOfferingsRequest,
    meta: RequestMeta,
  ): Promise<OfferingSummary[]> {
    return access.db.$transaction(async (tx) => {
      await this.editableProfile(tx, access, profileId);
      const active = await tx.offering.findMany({
        where: { businessProfileId: profileId, workspaceId: access.workspaceId, archivedAt: null },
        select: { id: true },
      });
      const check = validateReorder(
        active.map((o) => o.id),
        input.ids,
      );
      if (!check.ok)
        throw new DomainError(
          'UNPROCESSABLE',
          'The order must list every active offering of this business exactly once. Reload and try again.',
          { errors: [{ pointer: '/ids', code: check.reason, message: 'Stale or invalid order.' }] },
        );
      // Archived offerings keep their place after the active ones.
      const positions = sortOrders(input.ids);
      for (const [id, sortOrder] of positions)
        await tx.offering.updateMany({
          where: { id, businessProfileId: profileId, workspaceId: access.workspaceId },
          data: { sortOrder },
        });
      await tx.offering.updateMany({
        where: {
          businessProfileId: profileId,
          workspaceId: access.workspaceId,
          archivedAt: { not: null },
        },
        data: { sortOrder: { increment: positions.size } },
      });
      await this.record(tx, access, 'offering.reordered', profileId, profileId, meta);
      const rows = await tx.offering.findMany({
        where: { businessProfileId: profileId, workspaceId: access.workspaceId },
        select: offeringSelect,
        orderBy: { sortOrder: 'asc' },
      });
      return (rows as OfferingRow[]).map((r) => toOfferingSummary(r));
    });
  }

  private async editableProfile(tx: Tx, access: WorkspaceAccess, profileId: string) {
    const profile = await tx.businessProfile.findFirst({
      where: { id: profileId, workspaceId: access.workspaceId, deletedAt: null },
      select: { id: true, archivedAt: true },
    });
    if (!profile) throw new DomainError('NOT_FOUND', 'Business profile not found.');
    assertNotArchived(profile);
  }

  private async offering(
    tx: Tx,
    access: WorkspaceAccess,
    profileId: string,
    offeringId: string,
  ): Promise<OfferingRow> {
    const row = await tx.offering.findFirst({
      where: { id: offeringId, businessProfileId: profileId, workspaceId: access.workspaceId },
      select: offeringSelect,
    });
    if (!row) throw notFound();
    return row;
  }

  private record(
    tx: Tx,
    access: WorkspaceAccess,
    action: AuditAction,
    targetId: string,
    profileId: string,
    meta: RequestMeta,
    extra: Record<string, string> = {},
  ): Promise<void> {
    return this.audit.record(
      {
        action,
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: action === 'offering.reordered' ? 'business_profile' : 'offering',
        targetId,
        metadata: { businessProfileId: profileId, ...extra },
      },
      meta,
      tx,
    );
  }
}
