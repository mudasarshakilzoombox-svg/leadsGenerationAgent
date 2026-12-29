// Read models for campaigns, inbox conversations and meetings (Phase 3-4 records, read-only).
import { Inject, Injectable } from '@nestjs/common';
import {
  POSITIVE_REPLY_CATEGORIES,
  type ReplyCategory,
  ReplyExtractedSchema,
  ReplyFailureCodeSchema,
  SUGGESTED_REPLY_CATEGORIES,
} from '@lga/contracts';
import { z } from 'zod';
import type {
  ReplyClassificationView,
  ConversationFilter,
  ConversationQuery,
  CampaignDetail,
  CampaignItem,
  ConversationDetail,
  ConversationItem,
  ListQuery,
  MeetingItem,
  Projects,
  SentItem,
  Sequences,
} from '@lga/contracts';
import { APP_CONFIG } from '../../config/config.module.js';
import type { ApiEnv } from '../../config/env.js';
import { DomainError } from '../../errors/domain-error.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { afterDesc, decodeCursor, pageOf } from '../../platform/pagination/cursor.js';
import {
  type CampaignScopeFilter,
  resolveCampaignScope,
} from '../../platform/tenancy/campaign-scope.js';
import type { WorkspaceAccess } from '../../tenancy/workspace-access.service.js';
import {
  ConversationsService,
  notSnoozed,
  parseActions,
  ReplyStateReader,
} from '../inbox/index.js';
import type { PageResult } from '../prospects/index.js';

const campaignSelect = {
  id: true,
  name: true,
  status: true,
  autonomyLevel: true,
  pausedReason: true,
  rowVersion: true,
  createdByUserId: true,
  launchedAt: true,
  createdAt: true,
  businessProfile: { select: { name: true } },
  icp: { select: { name: true } },
  _count: { select: { recipients: true } },
} satisfies Prisma.CampaignSelect;

type CampaignRow = Prisma.CampaignGetPayload<{ select: typeof campaignSelect }>;

const conversationSelect = {
  id: true,
  subject: true,
  status: true,
  isUnread: true,
  lastMessageAt: true,
  snoozedUntil: true,
  assignedUser: { select: { id: true, name: true, email: true } },
  contact: { select: { id: true, fullName: true, email: true } },
  inboxConnection: { select: { id: true, emailAddress: true } },
  messages: {
    // A reply that failed is in the thread as "not sent", never as a message.
    where: { NOT: { replyId: { not: null }, status: { not: 'SENT' as const } } },
    orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
    // Enough to find the newest classified reply behind our own answer.
    take: 5,
    select: {
      snippet: true,
      classification: { select: { category: true, overriddenCategory: true } },
    },
  },
  tasks: { where: { status: 'OPEN' as const }, select: { id: true, type: true, messageId: true } },
} satisfies Prisma.ConversationSelect;

type ConversationRow = Prisma.ConversationGetPayload<{ select: typeof conversationSelect }>;

function toConversation(c: ConversationRow): ConversationItem {
  const last = c.messages[0];
  const classified = c.messages.find((m) => m.classification)?.classification;
  return {
    id: c.id,
    subject: c.subject,
    status: c.status,
    isUnread: c.isUnread,
    lastMessageAt: c.lastMessageAt.toISOString(),
    snippet: last?.snippet ?? null,
    category: classified ? (classified.overriddenCategory ?? classified.category) : null,
    needsReview: c.tasks.some((t) => t.type === 'REVIEW_CLASSIFICATION'),
    respondTaskId: c.tasks.find((t) => t.type === 'RESPOND_TO_REPLY')?.id ?? null,
    assignee: c.assignedUser
      ? { userId: c.assignedUser.id, name: c.assignedUser.name ?? c.assignedUser.email }
      : null,
    snoozedUntil: c.snoozedUntil?.toISOString() ?? null,
    contact: c.contact,
    mailbox: c.inboxConnection,
  };
}

const POSITIVE = [...POSITIVE_REPLY_CATEGORIES];

/** The inbox filters (INB-02): a person's choice of category wins over the classifier's. */
const inCategory = (categories: ReplyCategory[]): Prisma.ReplyClassificationWhereInput => ({
  OR: [
    { overriddenCategory: { in: categories } },
    { overriddenCategory: null, category: { in: categories } },
  ],
});

/** The filters that show snoozed conversations too. */
const WITH_SNOOZED: readonly ConversationFilter[] = ['all', 'snoozed', 'done'];

const CONVERSATION_FILTER: Record<ConversationFilter, Prisma.ConversationWhereInput> = {
  // INB-01 AC2: an unanswered Interested, Meeting request or Question, or a category to check.
  needs_attention: {
    status: { not: 'CLOSED' },
    tasks: {
      some: {
        status: 'OPEN',
        OR: [
          { type: 'REVIEW_CLASSIFICATION' },
          {
            type: 'RESPOND_TO_REPLY',
            message: { classification: inCategory([...SUGGESTED_REPLY_CATEGORIES]) },
          },
        ],
      },
    },
  },
  all: {},
  other: { contactId: null },
  // Narrowed to the future in `conversations`.
  snoozed: { snoozedUntil: { not: null } },
  done: { status: 'CLOSED' },
  unread: { isUnread: true },
  needs_reply: { tasks: { some: { status: 'OPEN', type: 'RESPOND_TO_REPLY' } } },
  needs_review: { tasks: { some: { status: 'OPEN', type: 'REVIEW_CLASSIFICATION' } } },
  interested: { messages: { some: { classification: inCategory(POSITIVE) } } },
};

const AttachmentsSchema = z
  .array(z.object({ name: z.string(), contentType: z.string(), size: z.number().int() }))
  .catch([]);

/** The sanitiser parked image addresses here (07 §7.4); showing them is the reader's choice. */
const HIDDEN_IMAGE = /\sdata-lga-src=/g;

const classificationSelect = {
  category: true,
  overriddenCategory: true,
  overriddenAt: true,
  confidence: true,
  sentiment: true,
  summary: true,
  extracted: true,
  aiRunId: true,
  injectionSuspected: true,
  actions: true,
} satisfies Prisma.ReplyClassificationSelect;

function toClassification(
  c: Prisma.ReplyClassificationGetPayload<{ select: typeof classificationSelect }>,
  needsReview: boolean,
): ReplyClassificationView {
  const extracted = ReplyExtractedSchema.safeParse(c.extracted);
  return {
    category: c.overriddenCategory ?? c.category,
    originalCategory:
      c.overriddenCategory && c.overriddenCategory !== c.category ? c.category : null,
    confidence: Number(c.confidence),
    source: c.aiRunId ? 'AI' : 'RULE',
    sentiment: c.sentiment,
    summary: c.summary,
    extracted: extracted.success ? extracted.data : { referral: null, questions: [] },
    needsReview,
    injectionSuspected: c.injectionSuspected,
    overriddenAt: c.overriddenAt?.toISOString() ?? null,
    actions: parseActions(c.actions),
  };
}

const notFound = (what: string) => new DomainError('NOT_FOUND', `${what} not found.`);

/** SND-08: the upcoming-sends list covers the next 24 hours, at most 50 rows. */
const UPCOMING_WINDOW_MS = 24 * 60 * 60_000;
const UPCOMING_LIMIT = 50;

@Injectable()
export class OutreachQueries {
  constructor(
    @Inject(APP_CONFIG) private readonly env: ApiEnv,
    private readonly inbox: ConversationsService,
    private readonly replyState: ReplyStateReader,
  ) {}

  private async eventTotals(access: WorkspaceAccess, campaignIds: string[]) {
    if (campaignIds.length === 0)
      return new Map<string, { sent: number; replies: number; meetings: number }>();
    const rows = await access.db.messageEvent.groupBy({
      by: ['campaignId', 'type'],
      where: {
        campaignId: { in: campaignIds },
        type: { in: ['SENT', 'REPLIED', 'MEETING_BOOKED'] },
      },
      _count: { _all: true },
    });
    const totals = new Map<string, { sent: number; replies: number; meetings: number }>();
    for (const r of rows) {
      if (!r.campaignId) continue;
      const t = totals.get(r.campaignId) ?? { sent: 0, replies: 0, meetings: 0 };
      if (r.type === 'SENT') t.sent += r._count._all;
      if (r.type === 'REPLIED') t.replies += r._count._all;
      if (r.type === 'MEETING_BOOKED') t.meetings += r._count._all;
      totals.set(r.campaignId, t);
    }
    return totals;
  }

  private toCampaign(
    c: CampaignRow,
    t: { sent: number; replies: number; meetings: number } | undefined,
  ): CampaignItem {
    return {
      id: c.id,
      name: c.name,
      status: c.status,
      autonomyLevel: c.autonomyLevel,
      businessProfileName: c.businessProfile.name,
      icpName: c.icp.name,
      recipients: c._count.recipients,
      sent: t?.sent ?? 0,
      replies: t?.replies ?? 0,
      meetings: t?.meetings ?? 0,
      pausedReason: c.status === 'PAUSED' ? c.pausedReason : null,
      rowVersion: c.rowVersion,
      createdByUserId: c.createdByUserId,
      launchedAt: c.launchedAt?.toISOString() ?? null,
      createdAt: c.createdAt.toISOString(),
    };
  }

  /** Projects (business profiles) with their campaigns, for the app sidebar (ADR-0036). */
  async projects(access: WorkspaceAccess): Promise<Projects> {
    const unread = this.inbox.unreadCount(access);
    const rows = await access.db.businessProfile.findMany({
      where: { deletedAt: null, archivedAt: null },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: 100,
      select: {
        id: true,
        name: true,
        domain: true,
        status: true,
        campaigns: {
          // Archived campaigns stay in "All campaigns" but leave the sidebar (ADR-0057 §9).
          where: { deletedAt: null, status: { not: 'ARCHIVED' } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 50,
          select: { id: true, name: true, status: true },
        },
      },
    });
    return { data: rows, unreadReplies: await unread };
  }

  /** Sent outreach emails, newest first, optionally narrowed to a project or campaign. */
  async sent(
    access: WorkspaceAccess,
    query: ListQuery & CampaignScopeFilter,
  ): Promise<PageResult<SentItem>> {
    const campaignIds = await resolveCampaignScope(access, query);
    const position = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const rows = await access.db.message.findMany({
      where: {
        AND: [
          // Campaign email: a person's replies are in the inbox (ADR-0066).
          { direction: 'OUTBOUND', status: 'SENT', replyId: null },
          afterDesc('createdAt', position),
          campaignIds ? { step: { campaignId: { in: campaignIds } } } : {},
          query.q
            ? {
                OR: [
                  { subject: { contains: query.q, mode: 'insensitive' } },
                  { contact: { fullName: { contains: query.q, mode: 'insensitive' } } },
                ],
              }
            : {},
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: {
        id: true,
        conversationId: true,
        subject: true,
        toEmails: true,
        sentAt: true,
        createdAt: true,
        deliveryUnconfirmed: true,
        contact: { select: { id: true, fullName: true, email: true } },
        inboxConnection: { select: { id: true, emailAddress: true } },
        step: {
          select: { stepOrder: true, campaign: { select: { id: true, name: true } } },
        },
      },
    });
    const page = pageOf(rows, query.limit, (r) => r.createdAt, this.env.SESSION_PEPPER);
    return {
      data: page.rows.map((m) => ({
        id: m.id,
        conversationId: m.conversationId,
        subject: m.subject,
        toEmails: m.toEmails,
        contact: m.contact,
        campaign: m.step?.campaign ?? null,
        stepOrder: m.step?.stepOrder ?? null,
        mailbox: m.inboxConnection,
        sentAt: (m.sentAt ?? m.createdAt).toISOString(),
        deliveryUnconfirmed: m.deliveryUnconfirmed,
      })),
      nextCursor: page.nextCursor,
    };
  }

  /** Each campaign's step plan for a project. Subjects only: bodies stay out of this read model. */
  async sequences(
    access: WorkspaceAccess,
    filter: { project?: string | undefined },
  ): Promise<Sequences> {
    await resolveCampaignScope(access, filter);
    const campaigns = await access.db.campaign.findMany({
      where: { deletedAt: null, ...(filter.project ? { businessProfileId: filter.project } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 50,
      select: {
        id: true,
        name: true,
        status: true,
        steps: {
          orderBy: { stepOrder: 'asc' },
          select: {
            id: true,
            stepOrder: true,
            type: true,
            delayDays: true,
            intent: true,
            subjectTemplate: true,
          },
        },
      },
    });
    return {
      data: campaigns.map(({ steps, ...campaign }) => ({
        campaign,
        steps: steps.map(({ subjectTemplate, ...step }) => ({ ...step, subject: subjectTemplate })),
      })),
    };
  }

  async campaigns(
    access: WorkspaceAccess,
    query: ListQuery & { status?: string | undefined; project?: string | undefined },
  ): Promise<PageResult<CampaignItem>> {
    if (query.project) await resolveCampaignScope(access, { project: query.project });
    const position = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const rows = await access.db.campaign.findMany({
      where: {
        AND: [
          { deletedAt: null },
          query.project ? { businessProfileId: query.project } : {},
          afterDesc('createdAt', position),
          query.status ? { status: query.status as CampaignRow['status'] } : {},
          query.q ? { name: { contains: query.q, mode: 'insensitive' } } : {},
        ],
      },
      select: campaignSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const page = pageOf(rows, query.limit, (r) => r.createdAt, this.env.SESSION_PEPPER);
    const totals = await this.eventTotals(
      access,
      page.rows.map((r) => r.id),
    );
    return {
      data: page.rows.map((r) => this.toCampaign(r, totals.get(r.id))),
      nextCursor: page.nextCursor,
    };
  }

  async campaign(access: WorkspaceAccess, campaignId: string): Promise<CampaignDetail> {
    const c = await access.db.campaign.findFirst({
      where: { id: campaignId, deletedAt: null },
      select: {
        ...campaignSelect,
        steps: {
          orderBy: { stepOrder: 'asc' },
          select: { id: true, stepOrder: true, intent: true, delayDays: true, threadMode: true },
        },
        approvals: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { status: true, decidedAt: true },
        },
        mailboxes: { select: { inboxConnection: { select: { id: true, emailAddress: true } } } },
      },
    });
    if (!c) throw notFound('Campaign');
    const now = Date.now();
    const horizon = new Date(now + UPCOMING_WINDOW_MS);
    const live = { in: ['PENDING', 'ACTIVE', 'PAUSED'] as ('PENDING' | 'ACTIVE' | 'PAUSED')[] };
    const [totals, recipientRows, stepRows, hardBounces, waiting, upcomingRows] = await Promise.all(
      [
        this.eventTotals(access, [c.id]),
        access.db.campaignRecipient.groupBy({
          by: ['status'],
          where: { campaignId: c.id },
          _count: { _all: true },
        }),
        access.db.messageEvent.groupBy({
          by: ['stepId', 'type'],
          where: { campaignId: c.id, type: { in: ['SENT', 'REPLIED', 'UNSUBSCRIBED'] } },
          _count: { _all: true },
        }),
        access.db.messageEvent.groupBy({
          by: ['stepId'],
          where: {
            campaignId: c.id,
            type: 'BOUNCED',
            metadata: { path: ['bounceType'], equals: 'HARD' },
          },
          _count: { _all: true },
        }),
        access.db.campaignRecipient.groupBy({
          by: ['currentStepOrder'],
          where: { campaignId: c.id, status: live },
          _count: { _all: true },
        }),
        access.db.campaignRecipient.findMany({
          where: {
            campaignId: c.id,
            status: 'ACTIVE',
            OR: [
              { scheduledSendAt: { lte: horizon } },
              { scheduledSendAt: null, nextActionAt: { lte: horizon } },
            ],
          },
          orderBy: [{ scheduledSendAt: { sort: 'asc', nulls: 'last' } }, { nextActionAt: 'asc' }],
          take: UPCOMING_LIMIT,
          select: {
            id: true,
            currentStepOrder: true,
            scheduledSendAt: true,
            nextActionAt: true,
            contact: { select: { fullName: true, company: { select: { name: true } } } },
            inboxConnection: { select: { emailAddress: true } },
          },
        }),
      ],
    );
    const perStep = new Map<
      string,
      { sent: number; replies: number; unsubscribed: number; bounced: number }
    >();
    const stepOf = (stepId: string) => {
      const s = perStep.get(stepId) ?? { sent: 0, replies: 0, unsubscribed: 0, bounced: 0 };
      perStep.set(stepId, s);
      return s;
    };
    for (const r of stepRows) {
      if (!r.stepId) continue;
      const s = stepOf(r.stepId);
      if (r.type === 'SENT') s.sent += r._count._all;
      else if (r.type === 'REPLIED') s.replies += r._count._all;
      else s.unsubscribed += r._count._all;
    }
    for (const r of hardBounces) if (r.stepId) stepOf(r.stepId).bounced += r._count._all;
    // A live lead at `currentStepOrder` n waits for step n + 1.
    const waitingFor = new Map(waiting.map((w) => [w.currentStepOrder + 1, w._count._all]));
    const upcoming = upcomingRows
      .map((r) => {
        const at = r.scheduledSendAt ?? r.nextActionAt;
        return at
          ? {
              recipientId: r.id,
              contactName: r.contact.fullName,
              company: r.contact.company?.name ?? null,
              stepOrder: r.currentStepOrder + 1,
              sender: r.inboxConnection?.emailAddress ?? null,
              // A lead already overdue shows as due now.
              at: new Date(Math.max(at.getTime(), now)).toISOString(),
              estimated: r.scheduledSendAt === null,
            }
          : null;
      })
      .filter((u) => u !== null)
      .sort((a, b) => a.at.localeCompare(b.at));
    const approval = c.approvals[0];
    return {
      ...this.toCampaign(c, totals.get(c.id)),
      steps: c.steps.map((s) => ({
        ...s,
        sent: perStep.get(s.id)?.sent ?? 0,
        replies: perStep.get(s.id)?.replies ?? 0,
        scheduled: waitingFor.get(s.stepOrder) ?? 0,
        bounced: perStep.get(s.id)?.bounced ?? 0,
        unsubscribed: perStep.get(s.id)?.unsubscribed ?? 0,
      })),
      upcoming,
      recipientStatus: Object.fromEntries(recipientRows.map((r) => [r.status, r._count._all])),
      approval: approval
        ? { status: approval.status, decidedAt: approval.decidedAt?.toISOString() ?? null }
        : null,
      mailboxes: c.mailboxes.map((m) => m.inboxConnection),
    };
  }

  async conversations(
    access: WorkspaceAccess,
    query: ConversationQuery,
  ): Promise<PageResult<ConversationItem>> {
    const now = new Date();
    const campaign: Prisma.CampaignRecipientWhereInput = {
      ...(query.campaign ? { campaignId: query.campaign } : {}),
      ...(query.project ? { campaign: { businessProfileId: query.project } } : {}),
    };
    const assignee = query.assignee === 'me' ? access.userId : query.assignee;
    const position = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const rows = await access.db.conversation.findMany({
      where: {
        AND: [
          afterDesc('lastMessageAt', position),
          CONVERSATION_FILTER[query.filter],
          WITH_SNOOZED.includes(query.filter) ? {} : notSnoozed(now),
          query.filter === 'snoozed' ? { snoozedUntil: { gt: now } } : {},
          query.category
            ? { messages: { some: { classification: inCategory([query.category]) } } }
            : {},
          query.mailbox ? { inboxConnectionId: query.mailbox } : {},
          assignee ? { assignedUserId: assignee === 'none' ? null : assignee } : {},
          query.campaign || query.project ? { messages: { some: { recipient: campaign } } } : {},
          query.q
            ? {
                OR: [
                  { subject: { contains: query.q, mode: 'insensitive' } },
                  { contact: { fullName: { contains: query.q, mode: 'insensitive' } } },
                ],
              }
            : {},
        ],
      },
      select: conversationSelect,
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const page = pageOf(rows, query.limit, (r) => r.lastMessageAt, this.env.SESSION_PEPPER);
    return { data: page.rows.map(toConversation), nextCursor: page.nextCursor };
  }

  /** One thread (INB-01 AC1). `images` puts remote image addresses back into the HTML bodies. */
  async conversation(
    access: WorkspaceAccess,
    conversationId: string,
    options: { images?: boolean } = {},
  ): Promise<ConversationDetail> {
    const { workspaceId } = access;
    const [c, state, replies] = await Promise.all([
      access.db.conversation.findUnique({
        where: { id: conversationId },
        select: {
          ...conversationSelect,
          contact: {
            select: {
              id: true,
              fullName: true,
              email: true,
              title: true,
              company: { select: { name: true } },
            },
          },
          messages: {
            where: conversationSelect.messages.where,
            // The newest 200 of a very long thread.
            orderBy: conversationSelect.messages.orderBy,
            take: 200,
            select: {
              id: true,
              direction: true,
              fromEmail: true,
              toEmails: true,
              subject: true,
              snippet: true,
              bodyText: true,
              bodyHtmlSanitized: true,
              attachments: true,
              sentAt: true,
              receivedAt: true,
              createdAt: true,
              replyId: true,
              classification: { select: classificationSelect },
              recipient: {
                select: {
                  status: true,
                  currentStepOrder: true,
                  campaign: { select: { id: true, name: true, status: true } },
                  lead: { select: { tier: true, score: true, stage: true } },
                },
              },
            },
          },
        },
      }),
      this.replyState.read(access.db, workspaceId, conversationId),
      access.db.conversationReply.findMany({
        where: { workspaceId, conversationId },
        orderBy: { createdAt: 'desc' },
        // At least one per message shown.
        take: 205,
        select: {
          id: true,
          status: true,
          reasonCode: true,
          bodyText: true,
          createdAt: true,
          author: { select: { name: true, email: true } },
        },
      }),
    ]);
    if (!c || !state) throw notFound('Conversation');
    const recipient = c.messages.find((m) => m.recipient)?.recipient ?? null;
    const replyById = new Map(replies.map((r) => [r.id, r]));
    // One that was sent and then bounced is shown on its message.
    const shown = new Set(c.messages.map((m) => m.replyId));
    const pending = replies.filter((r) => r.status !== 'SENT' && !shown.has(r.id)).slice(0, 5);
    const { title, company, ...contact } = c.contact ?? { title: null, company: null };
    return {
      ...toConversation({
        ...c,
        contact: c.contact ? (contact as ConversationItem['contact']) : null,
      }),
      messages: [...c.messages].reverse().map((m) => {
        const reply = m.replyId ? replyById.get(m.replyId) : undefined;
        return {
          id: m.id,
          direction: m.direction,
          fromEmail: m.fromEmail,
          toEmails: m.toEmails,
          subject: m.subject,
          bodyText: m.bodyText,
          bodyHtml:
            m.bodyHtmlSanitized && options.images
              ? m.bodyHtmlSanitized.replace(HIDDEN_IMAGE, ' src=')
              : m.bodyHtmlSanitized,
          hasHiddenImages:
            !options.images && (m.bodyHtmlSanitized?.includes('data-lga-src=') ?? false),
          attachments: AttachmentsSchema.parse(m.attachments ?? []),
          sentBy: reply?.author?.name ?? reply?.author?.email ?? null,
          failure:
            reply?.status === 'FAILED' ? ReplyFailureCodeSchema.parse(reply.reasonCode) : null,
          at: (m.sentAt ?? m.receivedAt ?? m.createdAt).toISOString(),
          classification: m.classification
            ? toClassification(
                m.classification,
                c.tasks.some((t) => t.type === 'REVIEW_CLASSIFICATION' && t.messageId === m.id),
              )
            : null,
        };
      }),
      pendingReplies: pending.map((r) => ({
        id: r.id,
        status: r.status,
        reasonCode: r.reasonCode ? ReplyFailureCodeSchema.parse(r.reasonCode) : null,
        bodyText: r.bodyText,
        authorName: r.author?.name ?? r.author?.email ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
      replyTo: state.answering
        ? { messageId: state.answering.id, email: state.answering.fromEmail }
        : null,
      replyBlock: state.block,
      autoSuggest: state.autoSuggest && access.can('inbox.reply'),
      context:
        recipient || c.contact
          ? {
              campaign: recipient?.campaign ?? null,
              stepOrder: recipient?.currentStepOrder ?? null,
              recipientStatus: recipient?.status ?? null,
              title,
              company: company?.name ?? null,
              tier: recipient?.lead.tier ?? null,
              score: recipient?.lead.score ?? null,
              stage: recipient?.lead.stage ?? null,
            }
          : null,
    };
  }

  async meetings(
    access: WorkspaceAccess,
    when: 'upcoming' | 'past',
  ): Promise<{ data: MeetingItem[]; nextCursor: null }> {
    const now = new Date();
    const rows = await access.db.meeting.findMany({
      where: when === 'upcoming' ? { endsAt: { gte: now } } : { endsAt: { lt: now } },
      orderBy: { startsAt: when === 'upcoming' ? 'asc' : 'desc' },
      take: 100,
      select: {
        id: true,
        status: true,
        source: true,
        provider: true,
        startsAt: true,
        endsAt: true,
        timezone: true,
        meetingUrl: true,
        contact: { select: { id: true, fullName: true, email: true } },
        campaign: { select: { id: true, name: true } },
        host: { select: { name: true } },
      },
    });
    return {
      data: rows.map(({ host, ...m }) => ({
        ...m,
        startsAt: m.startsAt.toISOString(),
        endsAt: m.endsAt.toISOString(),
        hostName: host?.name ?? null,
      })),
      nextCursor: null,
    };
  }
}
