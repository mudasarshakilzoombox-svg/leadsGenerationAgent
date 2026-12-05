import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type {
  AddListMembersRequest,
  AddListMembersResult,
  CreateLeadListRequest,
  LeadList,
  RemoveListMembersRequest,
  UpdateLeadListRequest,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import {
  LEAD_INPUTS_CHANGED,
  type LeadInputsChangedEvent,
} from '../../../platform/events/domain-events.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { normalizeDomain, SuppressionChecker } from '../../compliance/index.js';
import { matchPersona, type PersonaRef } from '../domain/index.js';

const notFound = (what: string) => new DomainError('NOT_FOUND', `${what} not found.`);

function nameTaken(): DomainError {
  const message = 'A list with this name already exists.';
  return new DomainError('CONFLICT', message, {
    errors: [{ pointer: '/name', code: 'duplicate', message }],
  });
}

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/**
 * Lead lists (SCO-05 basics, DISC-05 AC3 "add to list", ADR-0049). Lists hold leads. From the
 * Contacts grid the user picks an ICP: contacts without a lead for it get one first (owner
 * decision 2026-12-03). Deleted and do-not-contact contacts are never added.
 */
const listableSelect = {
  id: true,
  email: true,
  company: { select: { domain: true, status: true } },
} as const;

@Injectable()
export class LeadListsService {
  constructor(
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
    private readonly suppression: SuppressionChecker,
  ) {}

  /**
   * Contacts that may join a list (Gate 2 F4): not suppressed (address or company domain) and not
   * in a company the user excluded or marked do not contact. Phase 3 enrolls from lists.
   */
  private async listable(
    workspaceId: string,
    contacts: ReadonlyArray<{
      id: string;
      email: string | null;
      company: { domain: string; status: string } | null;
    }>,
  ): Promise<Set<string>> {
    const open = contacts.filter((c) => !c.company || c.company.status === 'ACTIVE');
    if (open.length === 0) return new Set();
    const hit = await this.suppression.check(workspaceId, {
      emails: open.flatMap((c) => (c.email ? [c.email] : [])),
      domains: open.flatMap((c) => (c.company ? [c.company.domain] : [])),
    });
    return new Set(
      open
        .filter(
          (c) =>
            !(c.email && hit.emails.has(c.email)) &&
            !(c.company && hit.domains.has(normalizeDomain(c.company.domain))),
        )
        .map((c) => c.id),
    );
  }

  async create(
    access: WorkspaceAccess,
    body: CreateLeadListRequest,
    meta: RequestMeta,
  ): Promise<LeadList> {
    try {
      const list = await access.db.$transaction(async (raw) => {
        const tx = raw as unknown as TenantClient;
        const row = await tx.leadList.create({
          data: {
            workspaceId: access.workspaceId,
            name: body.name,
            description: body.description ?? null,
            createdByUserId: access.userId,
          },
          select: { id: true, name: true, description: true, createdAt: true },
        });
        await this.audit.record(
          {
            action: 'lead_list.created',
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            targetType: 'lead_list',
            targetId: row.id,
          },
          meta,
          tx,
        );
        return row;
      });
      return { ...list, membersCount: 0, createdAt: list.createdAt.toISOString() };
    } catch (error) {
      if (isUniqueViolation(error)) throw nameTaken();
      throw error;
    }
  }

  async update(
    access: WorkspaceAccess,
    listId: string,
    body: UpdateLeadListRequest,
    meta: RequestMeta,
  ): Promise<LeadList> {
    await this.activeList(access.db, access.workspaceId, listId);
    try {
      await access.db.$transaction(async (raw) => {
        const tx = raw as unknown as TenantClient;
        await tx.leadList.updateMany({
          where: { id: listId, workspaceId: access.workspaceId, deletedAt: null },
          data: {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.description !== undefined ? { description: body.description } : {}),
          },
        });
        await this.audit.record(
          {
            action: 'lead_list.updated',
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            targetType: 'lead_list',
            targetId: listId,
          },
          meta,
          tx,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw nameTaken();
      throw error;
    }
    return this.summary(access, listId);
  }

  /** Soft delete; the leads stay. */
  async remove(access: WorkspaceAccess, listId: string, meta: RequestMeta): Promise<void> {
    await this.activeList(access.db, access.workspaceId, listId);
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      await tx.leadList.updateMany({
        where: { id: listId, workspaceId: access.workspaceId, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      await this.audit.record(
        {
          action: 'lead_list.deleted',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'lead_list',
          targetId: listId,
        },
        meta,
        tx,
      );
    });
  }

  async addMembers(
    access: WorkspaceAccess,
    listId: string,
    body: AddListMembersRequest,
    meta: RequestMeta,
  ): Promise<AddListMembersResult> {
    const workspaceId = access.workspaceId;
    await this.activeList(access.db, workspaceId, listId);
    const result = await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      let leadIds: string[];
      let requested: number;
      let leadsCreated = 0;
      if ('leadIds' in body) {
        const ids = [...new Set(body.leadIds)];
        requested = ids.length;
        const leads = await tx.lead.findMany({
          where: {
            workspaceId,
            id: { in: ids },
            contact: { deletedAt: null, status: 'ACTIVE' },
          },
          select: { id: true, contact: { select: listableSelect } },
        });
        const ok = await this.listable(
          workspaceId,
          leads.map((l) => l.contact),
        );
        leadIds = leads.filter((l) => ok.has(l.contact.id)).map((l) => l.id);
      } else {
        const ids = [...new Set(body.contactIds)];
        requested = ids.length;
        const personas = await this.icpPersonas(tx, workspaceId, body.icpId);
        const found = await tx.contact.findMany({
          where: { workspaceId, id: { in: ids }, deletedAt: null, status: 'ACTIVE' },
          select: {
            ...listableSelect,
            title: true,
            seniority: true,
            department: true,
            leads: { where: { icpId: body.icpId }, select: { id: true } },
          },
        });
        const ok = await this.listable(workspaceId, found);
        const contacts = found.filter((c) => ok.has(c.id));
        const missing = contacts.filter((c) => c.leads.length === 0);
        if (missing.length > 0) {
          const created = await tx.lead.createManyAndReturn({
            data: missing.map((c) => ({
              workspaceId,
              contactId: c.id,
              icpId: body.icpId,
              segmentId: matchPersona(
                {
                  title: c.title,
                  seniority: c.seniority === 'UNKNOWN' ? null : c.seniority,
                  department: c.department as Parameters<typeof matchPersona>[0]['department'],
                },
                personas,
              ),
            })),
            skipDuplicates: true,
            select: { id: true },
          });
          leadsCreated = created.length;
        }
        leadIds = (
          await tx.lead.findMany({
            where: { workspaceId, icpId: body.icpId, contactId: { in: contacts.map((c) => c.id) } },
            select: { id: true },
          })
        ).map((l) => l.id);
      }
      const added =
        leadIds.length > 0
          ? (
              await tx.leadListMember.createMany({
                data: leadIds.map((leadId) => ({
                  workspaceId,
                  leadListId: listId,
                  leadId,
                  addedByUserId: access.userId,
                })),
                skipDuplicates: true,
              })
            ).count
          : 0;
      await this.audit.record(
        {
          action: 'lead_list.members_added',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'lead_list',
          targetId: listId,
          metadata: { added, leadsCreated, icpId: 'icpId' in body ? body.icpId : null },
        },
        meta,
        tx,
      );
      return {
        added,
        alreadyInList: leadIds.length - added,
        leadsCreated,
        skipped: requested - leadIds.length,
      };
    });
    if (result.leadsCreated > 0) {
      // New leads are scored right away (ADR-0052).
      const event: LeadInputsChangedEvent = { workspaceId, actorUserId: access.userId };
      this.events.emit(LEAD_INPUTS_CHANGED, event);
    }
    return result;
  }

  async removeMembers(
    access: WorkspaceAccess,
    listId: string,
    body: RemoveListMembersRequest,
    meta: RequestMeta,
  ): Promise<{ removed: number }> {
    const workspaceId = access.workspaceId;
    await this.activeList(access.db, workspaceId, listId);
    return access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const removed = (
        await tx.leadListMember.deleteMany({
          where: { workspaceId, leadListId: listId, leadId: { in: body.leadIds } },
        })
      ).count;
      await this.audit.record(
        {
          action: 'lead_list.members_removed',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'lead_list',
          targetId: listId,
          metadata: { removed },
        },
        meta,
        tx,
      );
      return { removed };
    });
  }

  private async summary(access: WorkspaceAccess, listId: string): Promise<LeadList> {
    const list = await access.db.leadList.findFirst({
      where: { id: listId, workspaceId: access.workspaceId, deletedAt: null },
      select: {
        id: true,
        name: true,
        description: true,
        createdAt: true,
        _count: { select: { members: { where: { lead: { contact: { deletedAt: null } } } } } },
      },
    });
    if (!list) throw notFound('Lead list');
    const { _count, ...rest } = list;
    return { ...rest, membersCount: _count.members, createdAt: rest.createdAt.toISOString() };
  }

  private async activeList(db: TenantClient, workspaceId: string, listId: string): Promise<void> {
    const list = await db.leadList.findFirst({
      where: { id: listId, workspaceId, deletedAt: null },
      select: { id: true },
    });
    if (!list) throw notFound('Lead list');
  }

  /** Leads are created only for an ACTIVE ICP (like discovery and import). */
  private async icpPersonas(
    tx: TenantClient,
    workspaceId: string,
    icpId: string,
  ): Promise<PersonaRef[]> {
    const icp = await tx.icp.findFirst({
      where: { id: icpId, workspaceId, deletedAt: null },
      select: {
        status: true,
        targetSegments: {
          select: { id: true, titleKeywords: true, seniorities: true, departments: true },
          orderBy: { priority: 'asc' },
        },
      },
    });
    if (!icp) throw notFound('ICP');
    if (icp.status !== 'ACTIVE') {
      throw new DomainError('ILLEGAL_STATE_TRANSITION', 'Choose an active ICP.', {
        extensions: { reason: 'ICP_NOT_ACTIVE' },
      });
    }
    return icp.targetSegments.map((s) => ({
      id: s.id,
      titleKeywords: s.titleKeywords,
      seniorities: s.seniorities.filter((x) => x !== 'UNKNOWN'),
      departments: s.departments as PersonaRef['departments'],
    }));
  }
}
