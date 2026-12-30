import { Injectable } from '@nestjs/common';
import {
  ACTIVE_MEETING_STATUSES,
  type CreateMeetingRequest,
  type UpdateMeetingRequest,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { staleVersion } from '../../../platform/http/etag.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { CampaignsInbound } from '../../campaigns/index.js';
import { ReplyEvents } from '../../email-engine/index.js';
import { ConversationsService } from '../../inbox/index.js';
import { LeadStageWriter } from '../../scoring/index.js';
import { editedMeetingTime, meetingTime, type MeetingTimeInput } from '../domain/index.js';
import { meetingNotFound, MeetingQueries } from './meeting.queries.js';

const invalid = (pointer: string, message: string) =>
  new DomainError('VALIDATION_FAILED', message, {
    errors: [{ pointer, code: 'invalid', message }],
  });

/**
 * Meetings logged by hand (PRD MTG-02, ADR-0067, owner decision 2026-12-29). Logging one stops
 * every live sequence of the person, moves the chosen lead to "Meeting booked", counts in the
 * reports and closes the task to answer the reply, all in one transaction. Canceling takes back
 * the stage and the count, but never restarts a sequence.
 */
@Injectable()
export class MeetingsService {
  constructor(
    private readonly queries: MeetingQueries,
    private readonly campaigns: CampaignsInbound,
    private readonly stages: LeadStageWriter,
    private readonly events: ReplyEvents,
    private readonly conversations: ConversationsService,
    private readonly audit: AuditService,
  ) {}

  async create(
    access: WorkspaceAccess,
    body: CreateMeetingRequest,
    meta: RequestMeta,
  ): Promise<{ id: string }> {
    const { workspaceId, userId } = access;
    const now = new Date();
    const time = this.time(body, now);
    const hostUserId = body.hostUserId === undefined ? userId : body.hostUserId;
    return access.db.$transaction(async (tx) => {
      const subject = await this.queries.subject(tx, workspaceId, body);
      const contactId = subject.contact.id;
      const leadId = body.leadId === undefined ? subject.defaultLeadId : body.leadId;
      const lead = leadId ? subject.leads.find((l) => l.id === leadId) : null;
      if (leadId && !lead) throw invalid('/leadId', 'Choose a lead of this contact.');
      await this.checkHost(tx, workspaceId, hostUserId);

      // The enrollments are locked first, like a send claim and a reply do.
      const stopped = await this.campaigns.onMeetingBooked(tx, { workspaceId, contactId, at: now });
      const recipient = await this.recipientOf(tx, workspaceId, {
        contactId,
        leadId,
        conversationId: subject.conversationId,
      });
      const meeting = await tx.meeting.create({
        data: {
          workspaceId,
          contactId,
          leadId,
          campaignId: recipient?.campaignId ?? null,
          conversationId: subject.conversationId,
          hostUserId,
          status: 'BOOKED',
          source: 'MANUAL',
          provider: 'MANUAL',
          startsAt: time.startsAt,
          endsAt: time.endsAt,
          timezone: body.timezone,
          meetingUrl: body.meetingUrl ?? null,
          notes: body.notes || null,
          createdByUserId: userId,
        },
        select: { id: true },
      });
      if (leadId) {
        const from = await this.stages.book(tx, leadId, {
          workspaceId,
          actorUserId: userId,
          meetingId: meeting.id,
        });
        if (from) {
          await tx.meeting.updateMany({
            where: { id: meeting.id, workspaceId },
            data: { previousLeadStage: from },
          });
        }
      }
      await this.events.recordMeeting(tx, {
        workspaceId,
        meetingId: meeting.id,
        contactId,
        recipientId: recipient?.id ?? null,
        at: now,
      });
      if (subject.conversationId) {
        await this.conversations.answered(tx, {
          workspaceId,
          conversationId: subject.conversationId,
          actorUserId: userId,
          at: now,
        });
      }
      await this.audit.record(
        {
          action: 'meeting.created',
          workspaceId,
          actorUserId: userId,
          targetType: 'meeting',
          targetId: meeting.id,
          metadata: { contactId, leadId, stoppedSequences: stopped.length },
        },
        meta,
        tx,
      );
      return meeting;
    });
  }

  async update(
    access: WorkspaceAccess,
    meetingId: string,
    expectedVersion: number,
    body: UpdateMeetingRequest,
    meta: RequestMeta,
  ): Promise<void> {
    const { workspaceId, userId } = access;
    const fallbackTimezone = await this.queries.timezone(workspaceId);
    await access.db.$transaction(async (tx) => {
      const current = await this.active(tx, workspaceId, meetingId, expectedVersion);
      const changesTime =
        body.date !== undefined ||
        body.time !== undefined ||
        body.timezone !== undefined ||
        body.durationMinutes !== undefined;
      const wall = editedMeetingTime(
        {
          startsAt: current.startsAt,
          endsAt: current.endsAt,
          timezone: current.timezone ?? fallbackTimezone,
        },
        body,
      );
      const time = changesTime ? this.time(wall, new Date()) : current;
      const moved = time.startsAt.getTime() !== current.startsAt.getTime();
      if (body.hostUserId !== undefined && body.hostUserId !== current.hostUserId)
        await this.checkHost(tx, workspaceId, body.hostUserId);
      const { count } = await tx.meeting.updateMany({
        where: { id: meetingId, workspaceId, rowVersion: expectedVersion },
        data: {
          ...(changesTime
            ? { startsAt: time.startsAt, endsAt: time.endsAt, timezone: wall.timezone }
            : {}),
          ...(moved ? { status: 'RESCHEDULED' } : {}),
          ...(body.hostUserId !== undefined ? { hostUserId: body.hostUserId } : {}),
          ...(body.meetingUrl !== undefined ? { meetingUrl: body.meetingUrl } : {}),
          ...(body.notes !== undefined ? { notes: body.notes || null } : {}),
          rowVersion: { increment: 1 },
        },
      });
      if (count === 0) throw staleVersion();
      await this.audit.record(
        {
          action: moved ? 'meeting.rescheduled' : 'meeting.updated',
          workspaceId,
          actorUserId: userId,
          targetType: 'meeting',
          targetId: meetingId,
          metadata: { fields: Object.keys(body).join(',') },
        },
        meta,
        tx,
      );
    });
  }

  async cancel(
    access: WorkspaceAccess,
    meetingId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<void> {
    const { workspaceId, userId } = access;
    await access.db.$transaction(async (tx) => {
      const current = await this.active(tx, workspaceId, meetingId, expectedVersion);
      // Serialises two cancels of the same lead, so the last one gives the stage back.
      if (current.leadId) await this.stages.hold(tx, workspaceId, current.leadId);
      const { count } = await tx.meeting.updateMany({
        where: { id: meetingId, workspaceId, rowVersion: expectedVersion },
        data: { status: 'CANCELED', canceledAt: new Date(), rowVersion: { increment: 1 } },
      });
      if (count === 0) throw staleVersion();
      await this.events.removeMeeting(tx, workspaceId, meetingId);
      const from = (
        await tx.meeting.findFirst({
          where: { id: meetingId, workspaceId },
          select: { previousLeadStage: true },
        })
      )?.previousLeadStage;
      if (current.leadId && from) {
        const other = await tx.meeting.findFirst({
          where: {
            workspaceId,
            leadId: current.leadId,
            status: { in: [...ACTIVE_MEETING_STATUSES] },
          },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });
        if (other) {
          // Another meeting is still on: it gives the stage back when it is canceled too.
          await tx.meeting.updateMany({
            where: { id: other.id, workspaceId, previousLeadStage: null },
            data: { previousLeadStage: from },
          });
        } else {
          await this.stages.restore(tx, [{ id: current.leadId, from }], 'MEETING_BOOKED', {
            workspaceId,
            actorUserId: userId,
            meetingId,
          });
        }
      }
      await this.audit.record(
        {
          action: 'meeting.canceled',
          workspaceId,
          actorUserId: userId,
          targetType: 'meeting',
          targetId: meetingId,
          metadata: {},
        },
        meta,
        tx,
      );
    });
  }

  private time(input: MeetingTimeInput, now: Date): { startsAt: Date; endsAt: Date } {
    const time = meetingTime(input, now);
    if (!time.ok) throw invalid(`/${time.field}`, time.message);
    return time;
  }

  private async active(tx: TenantTx, workspaceId: string, id: string, expectedVersion: number) {
    const meeting = await tx.meeting.findFirst({
      where: { id, workspaceId },
      select: {
        status: true,
        rowVersion: true,
        startsAt: true,
        endsAt: true,
        timezone: true,
        hostUserId: true,
        leadId: true,
      },
    });
    if (!meeting) throw meetingNotFound();
    if (meeting.rowVersion !== expectedVersion) throw staleVersion();
    if (!(ACTIVE_MEETING_STATUSES as readonly string[]).includes(meeting.status)) {
      throw new DomainError('CONFLICT', 'This meeting is over or was canceled.');
    }
    return meeting;
  }

  private async checkHost(tx: TenantTx, workspaceId: string, userId: string | null) {
    if (!userId) return;
    const member = await tx.workspaceMember.findFirst({
      where: { workspaceId, userId },
      select: { id: true },
    });
    if (!member) throw invalid('/hostUserId', 'Choose a member of this workspace.');
  }

  /** The enrollment the meeting counts for: the thread's, else the lead's newest. */
  private async recipientOf(
    tx: TenantTx,
    workspaceId: string,
    s: { contactId: string; leadId: string | null; conversationId: string | null },
  ): Promise<{ id: string; campaignId: string } | null> {
    const newest = (where: { conversationId: string } | { leadId: string }) =>
      tx.campaignRecipient.findFirst({
        where: { workspaceId, contactId: s.contactId, ...where },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true, campaignId: true },
      });
    return (
      (s.conversationId ? await newest({ conversationId: s.conversationId }) : null) ??
      (s.leadId ? await newest({ leadId: s.leadId }) : null)
    );
  }
}
