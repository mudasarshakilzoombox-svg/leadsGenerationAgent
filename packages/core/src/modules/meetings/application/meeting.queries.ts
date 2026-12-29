import { Injectable } from '@nestjs/common';
import {
  ACTIVE_MEETING_STATUSES,
  type MeetingForm,
  type MeetingFormQuery,
  type MeetingItem,
} from '@lga/contracts';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';

const select = {
  id: true,
  status: true,
  source: true,
  provider: true,
  startsAt: true,
  endsAt: true,
  timezone: true,
  meetingUrl: true,
  notes: true,
  hostUserId: true,
  conversationId: true,
  rowVersion: true,
  contact: { select: { id: true, fullName: true, email: true } },
  campaign: { select: { id: true, name: true } },
  host: { select: { name: true, email: true } },
} satisfies Prisma.MeetingSelect;

type Row = Prisma.MeetingGetPayload<{ select: typeof select }>;

const toItem = ({ host, ...m }: Row): MeetingItem => ({
  ...m,
  startsAt: m.startsAt.toISOString(),
  endsAt: m.endsAt.toISOString(),
  hostName: host ? (host.name ?? host.email) : null,
});

/** The person a meeting is with, and the campaign lead behind it. */
export interface MeetingSubject {
  contact: { id: string; fullName: string | null; email: string | null };
  conversationId: string | null;
  leads: Array<{ id: string; icpName: string; stage: string }>;
  defaultLeadId: string | null;
}

/** Meetings and what the "Log meeting" dialog needs (MTG-02, ADR-0067). */
@Injectable()
export class MeetingQueries {
  constructor(private readonly prisma: PrismaService) {}

  /** `workspaces` is not tenant-scoped: read through the system client (ADR-0033). */
  async timezone(workspaceId: string): Promise<string> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { defaultTimezone: true },
    });
    return workspace?.defaultTimezone ?? 'UTC';
  }

  /** Canceled meetings are listed with the past ones: nobody has to go there any more. */
  async list(
    access: WorkspaceAccess,
    when: 'upcoming' | 'past',
  ): Promise<{ data: MeetingItem[]; nextCursor: null }> {
    const now = new Date();
    const rows = await access.db.meeting.findMany({
      where: {
        workspaceId: access.workspaceId,
        ...(when === 'upcoming'
          ? { endsAt: { gte: now }, status: { not: 'CANCELED' } }
          : { OR: [{ endsAt: { lt: now } }, { status: 'CANCELED' }] }),
      },
      orderBy: [{ startsAt: when === 'upcoming' ? 'asc' : 'desc' }, { id: 'asc' }],
      take: 100,
      select,
    });
    return { data: rows.map(toItem), nextCursor: null };
  }

  async item(access: WorkspaceAccess, id: string): Promise<MeetingItem> {
    const row = await access.db.meeting.findFirst({
      where: { id, workspaceId: access.workspaceId },
      select,
    });
    if (!row) throw meetingNotFound();
    return toItem(row);
  }

  async form(access: WorkspaceAccess, query: MeetingFormQuery): Promise<MeetingForm> {
    const { db, workspaceId } = access;
    const s = await this.subject(db, workspaceId, query);
    const [live, members, timezone, meetings] = await Promise.all([
      db.campaignRecipient.findMany({
        where: {
          workspaceId,
          contactId: s.contact.id,
          status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] },
        },
        orderBy: { createdAt: 'desc' },
        select: { campaign: { select: { id: true, name: true } } },
      }),
      db.workspaceMember.findMany({
        where: { workspaceId, user: { deletedAt: null } },
        orderBy: { createdAt: 'asc' },
        select: { userId: true, user: { select: { name: true, email: true } } },
      }),
      this.timezone(workspaceId),
      db.meeting.findMany({
        where: {
          workspaceId,
          contactId: s.contact.id,
          status: { in: [...ACTIVE_MEETING_STATUSES] },
          endsAt: { gte: new Date() },
        },
        orderBy: { startsAt: 'asc' },
        take: 10,
        select,
      }),
    ]);
    return {
      contact: s.contact,
      leads: s.leads,
      defaultLeadId: s.defaultLeadId,
      sequences: live.map((r) => ({ campaignId: r.campaign.id, name: r.campaign.name })),
      hosts: members.map((m) => ({ userId: m.userId, name: m.user.name ?? m.user.email })),
      timezone,
      meetings: meetings.map(toItem),
    };
  }

  /**
   * Who the meeting is with. The lead suggested is the one of the thread's campaign, then the one
   * of the newest enrollment, then the newest lead; never a disqualified one.
   */
  async subject(
    db: Pick<TenantTx, 'conversation' | 'contact' | 'lead' | 'campaignRecipient'>,
    workspaceId: string,
    ref: { conversationId?: string | undefined; contactId?: string | undefined },
  ): Promise<MeetingSubject> {
    let contactId = ref.contactId;
    if (ref.conversationId) {
      const conversation = await db.conversation.findFirst({
        where: { id: ref.conversationId, workspaceId },
        select: { contactId: true },
      });
      if (!conversation) throw new DomainError('NOT_FOUND', 'Conversation not found.');
      if (!conversation.contactId) {
        throw new DomainError('UNPROCESSABLE', 'This conversation is not linked to a contact.');
      }
      contactId = conversation.contactId;
    }
    const contact = contactId
      ? await db.contact.findFirst({
          where: { id: contactId, workspaceId, deletedAt: null },
          select: { id: true, fullName: true, email: true },
        })
      : null;
    if (!contact) throw new DomainError('NOT_FOUND', 'Contact not found.');
    const [leads, enrollments] = await Promise.all([
      db.lead.findMany({
        where: { workspaceId, contactId: contact.id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true, stage: true, icp: { select: { name: true } } },
      }),
      db.campaignRecipient.findMany({
        where: { workspaceId, contactId: contact.id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { leadId: true, conversationId: true },
      }),
    ]);
    const open = new Set(leads.filter((l) => l.stage !== 'DISQUALIFIED').map((l) => l.id));
    const ofThread = ref.conversationId
      ? enrollments.filter((e) => e.conversationId === ref.conversationId)
      : [];
    const suggested = [...ofThread, ...enrollments].map((e) => e.leadId).find((id) => open.has(id));
    return {
      contact,
      conversationId: ref.conversationId ?? null,
      leads: leads.map((l) => ({ id: l.id, icpName: l.icp.name, stage: l.stage })),
      defaultLeadId: suggested ?? leads.find((l) => open.has(l.id))?.id ?? null,
    };
  }
}

export const meetingNotFound = () => new DomainError('NOT_FOUND', 'Meeting not found.');
