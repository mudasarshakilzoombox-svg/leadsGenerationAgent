import { Inject, Injectable } from '@nestjs/common';
import {
  POSITIVE_REPLY_CATEGORIES,
  REPLY_REVIEW_THRESHOLD,
  type ReplyAction,
  ReplyActionSchema,
  type TaskType,
} from '@lga/contracts';
import { z } from 'zod';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { UnsubscribeService } from '../../compliance/index.js';
import {
  INBOUND_EFFECTS,
  type InboundEffects,
  oooPausedUntil,
  parseOooReturnDate,
  ReplyEvents,
} from '../../email-engine/index.js';
import { LeadStageWriter } from '../../scoring/index.js';
import type { ReplyActionEffect } from '../domain/index.js';

/** The classified reply and who acts on it. */
export interface ReplySubject {
  workspaceId: string;
  messageId: string;
  conversationId: string;
  contactId: string | null;
  recipientId: string | null;
  /** Subject and body: only the return date is read from it. */
  text: string;
  receivedAt: Date;
  /** The conversation's assignee, else the mailbox owner. */
  assigneeUserId: string | null;
  aiRunId: string | null;
  /** Set when a person chose the category. */
  actorUserId: string | null;
}

export function parseActions(value: unknown): ReplyAction[] {
  const parsed = z.array(ReplyActionSchema).safeParse(value);
  return parsed.success ? parsed.data : [];
}

/**
 * Applies what the action gate decided for a reply, and takes it back when a person changes the
 * category (INB-03, ADR-0065). Always inside the caller's transaction, each write in its owning
 * module. An unsubscribe and a stopped or paused sequence are never taken back.
 */
@Injectable()
export class ReplyActions {
  constructor(
    private readonly unsubscribes: UnsubscribeService,
    @Inject(INBOUND_EFFECTS) private readonly enrollments: InboundEffects,
    private readonly stages: LeadStageWriter,
    private readonly events: ReplyEvents,
  ) {}

  async apply(
    tx: TenantTx,
    s: ReplySubject,
    effects: readonly ReplyActionEffect[],
    now: Date,
  ): Promise<ReplyAction[]> {
    const done = {
      at: now.toISOString(),
      by: s.actorUserId ? ('USER' as const) : ('SYSTEM' as const),
      undoneAt: null,
    };
    const actions: ReplyAction[] = [];
    for (const effect of effects) {
      switch (effect.type) {
        case 'contact.suppress': {
          const outcome = s.contactId ? await this.suppress(tx, s, s.contactId) : 'contact_gone';
          if (outcome !== 'contact_gone') actions.push({ type: 'SUPPRESSED', ...done });
          // Nobody to suppress (an unknown sender): a person looks at it.
          else if (!s.actorUserId) {
            await this.openTask(tx, s, 'REVIEW_CLASSIFICATION', false, now);
            actions.push({ type: 'TASK_CREATED', task: 'REVIEW_CLASSIFICATION', ...done });
          }
          break;
        }
        case 'enrollments.pause': {
          if (!s.contactId) break;
          const until = oooPausedUntil(parseOooReturnDate(s.text, s.receivedAt), s.receivedAt);
          const paused = await this.enrollments.onOutOfOffice(tx, {
            workspaceId: s.workspaceId,
            contactId: s.contactId,
            recipientId: s.recipientId,
            messageId: s.messageId,
            occurredAt: s.receivedAt,
            aiRunId: s.aiRunId,
            until,
          });
          if (paused.length)
            actions.push({ type: 'SEQUENCE_PAUSED', until: until.toISOString(), ...done });
          break;
        }
        case 'lead.stage': {
          const leadIds = (await this.repliedEnrollments(tx, s)).map((r) => r.leadId);
          const leads = await this.stages.move(tx, [...new Set(leadIds)], effect.to, {
            workspaceId: s.workspaceId,
            actorUserId: s.actorUserId,
            messageId: s.messageId,
          });
          if (leads.length) actions.push({ type: 'LEAD_STAGE', to: effect.to, leads, ...done });
          break;
        }
        case 'reply.positive': {
          const recipientIds = (await this.repliedEnrollments(tx, s)).map((r) => r.id);
          await this.events.recordPositive(tx, {
            workspaceId: s.workspaceId,
            recipientIds,
            messageId: s.messageId,
            at: s.receivedAt,
          });
          break;
        }
        case 'task.respond':
          await this.openTask(tx, s, 'RESPOND_TO_REPLY', effect.notify, now);
          actions.push({ type: 'TASK_CREATED', task: 'RESPOND_TO_REPLY', ...done });
          break;
        case 'task.review':
          await this.openTask(tx, s, 'REVIEW_CLASSIFICATION', false, now);
          actions.push({ type: 'TASK_CREATED', task: 'REVIEW_CLASSIFICATION', ...done });
          break;
      }
    }
    return actions;
  }

  /**
   * Takes back what the new effects no longer ask for: the lead stage and the positive event.
   * Returns the action list with those marked as undone.
   */
  async undo(
    tx: TenantTx,
    s: ReplySubject,
    actions: readonly ReplyAction[],
    next: readonly ReplyActionEffect[],
    now: Date,
  ): Promise<ReplyAction[]> {
    if (!next.some((e) => e.type === 'reply.positive')) {
      const recipientIds = await this.events.removePositive(tx, s.workspaceId, s.messageId);
      await this.keepOtherPositive(tx, s, recipientIds);
    }
    const out: ReplyAction[] = [];
    for (const action of actions) {
      const stays =
        action.type !== 'LEAD_STAGE' ||
        action.undoneAt !== null ||
        next.some((e) => e.type === 'lead.stage' && e.to === action.to);
      if (stays) {
        out.push(action);
        continue;
      }
      await this.stages.restore(tx, action.leads, action.to, {
        workspaceId: s.workspaceId,
        actorUserId: s.actorUserId,
        messageId: s.messageId,
      });
      out.push({ ...action, undoneAt: now.toISOString() });
    }
    return out;
  }

  private async suppress(tx: TenantTx, s: ReplySubject, contactId: string) {
    const recipient = s.recipientId
      ? await tx.campaignRecipient.findFirst({
          where: { id: s.recipientId, workspaceId: s.workspaceId },
          select: { campaignId: true },
        })
      : null;
    return this.unsubscribes.applyInTx(tx, {
      workspaceId: s.workspaceId,
      contactId,
      campaignId: recipient?.campaignId ?? null,
      method: s.actorUserId ? 'MANUAL' : 'REPLY_CLASSIFIED',
      tokenKeyId: null,
      messageId: s.messageId,
      aiRunId: s.aiRunId,
      actorUserId: s.actorUserId,
    });
  }

  /** The enrollment of the thread; for a reply on a new thread, the ones it ended (ADR-0063). */
  private repliedEnrollments(
    tx: TenantTx,
    s: ReplySubject,
  ): Promise<{ id: string; leadId: string }[]> {
    if (!s.recipientId && !s.contactId) return Promise.resolve([]);
    return tx.campaignRecipient.findMany({
      where: s.recipientId
        ? { workspaceId: s.workspaceId, id: s.recipientId }
        : {
            workspaceId: s.workspaceId,
            contactId: s.contactId!,
            status: 'REPLIED',
            completedAt: s.receivedAt,
          },
      select: { id: true, leadId: true },
    });
  }

  /** Another reply of the same enrollment is still positive: its event was a duplicate until now. */
  private async keepOtherPositive(
    tx: TenantTx,
    s: ReplySubject,
    recipientIds: readonly string[],
  ): Promise<void> {
    const positive = [...POSITIVE_REPLY_CATEGORIES];
    for (const recipientId of recipientIds) {
      const other = await tx.message.findFirst({
        where: {
          workspaceId: s.workspaceId,
          recipientId,
          direction: 'INBOUND',
          id: { not: s.messageId },
          classification: {
            OR: [
              { overriddenCategory: { in: positive } },
              {
                overriddenCategory: null,
                category: { in: positive },
                confidence: { gte: REPLY_REVIEW_THRESHOLD },
                injectionSuspected: false,
              },
            ],
          },
        },
        orderBy: { receivedAt: 'asc' },
        select: { id: true, receivedAt: true, createdAt: true },
      });
      if (!other) continue;
      await this.events.recordPositive(tx, {
        workspaceId: s.workspaceId,
        recipientIds: [recipientId],
        messageId: other.id,
        at: other.receivedAt ?? other.createdAt,
      });
    }
  }

  /** One open task of a type per conversation; one email per conversation (owner decision). */
  private async openTask(
    tx: TenantTx,
    s: ReplySubject,
    type: TaskType,
    notify: boolean,
    now: Date,
  ): Promise<void> {
    const { workspaceId, conversationId, messageId } = s;
    const told = notify
      ? await tx.task.findFirst({
          where: {
            workspaceId,
            conversationId,
            type,
            OR: [{ notifiedAt: { not: null } }, { notifyRequestedAt: { not: null } }],
          },
          select: { id: true },
        })
      : null;
    const marker = notify && !told ? { notifyRequestedAt: now } : {};
    const { count } = await tx.task.createMany({
      data: [
        {
          workspaceId,
          type,
          conversationId,
          messageId,
          assigneeUserId: s.assigneeUserId,
          ...marker,
        },
      ],
      skipDuplicates: true,
    });
    if (count === 0) {
      await tx.task.updateMany({
        where: { workspaceId, conversationId, type, status: 'OPEN' },
        data: { messageId, ...marker },
      });
    }
  }
}
