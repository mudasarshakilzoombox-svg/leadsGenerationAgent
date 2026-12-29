import { Injectable } from '@nestjs/common';
import {
  type ReplyBlockReason,
  type ReplyCategory,
  SUGGESTED_REPLY_CATEGORIES,
} from '@lga/contracts';
import { PrismaService } from '../../../database/prisma.service.js';
import { KillSwitches } from '../../../platform/kill-switches/kill-switches.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import { normalizeDomain, SuppressionChecker } from '../../compliance/index.js';
import { evaluateReplyPolicy, paymentGraceOver } from '../../email-engine/index.js';
import { blockReasonOf } from '../domain/index.js';

/** The message a reply answers. */
export interface AnswerableMessage {
  id: string;
  fromEmail: string;
  createdAt: Date;
}

export interface ReplyState {
  /** The newest message from a person (or an automatic answer), never a bounce. */
  answering: AnswerableMessage | null;
  block: ReplyBlockReason | null;
  /** The one automatic suggestion may be asked for (INB-05 AC1). */
  autoSuggest: boolean;
}

/**
 * Whether a conversation can be answered now, and why not: the same rules the OutboundSender
 * applies when the reply leaves (07 §4.2, ADR-0066), so the composer can say it before the person
 * writes. The send checks everything again.
 */
@Injectable()
export class ReplyStateReader {
  constructor(
    private readonly prisma: PrismaService,
    private readonly killSwitches: KillSwitches,
    private readonly suppression: SuppressionChecker,
  ) {}

  async read(
    db: TenantClient,
    workspaceId: string,
    conversationId: string,
    now: Date = new Date(),
  ): Promise<ReplyState | null> {
    const conversation = await db.conversation.findFirst({
      where: { id: conversationId, workspaceId },
      select: {
        status: true,
        contact: { select: { email: true } },
        inboxConnection: { select: { id: true, status: true, deletedAt: true } },
      },
    });
    if (!conversation) return null;
    const last = await db.message.findFirst({
      where: {
        workspaceId,
        conversationId,
        direction: 'INBOUND',
        fromEmail: { not: null },
        OR: [{ inboundKind: null }, { inboundKind: { not: 'BOUNCE' } }],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        fromEmail: true,
        bodyText: true,
        createdAt: true,
        classification: {
          select: { category: true, overriddenCategory: true, injectionSuspected: true },
        },
        _count: {
          select: { suggestions: true, answers: { where: { status: { in: ['QUEUED', 'SENT'] } } } },
        },
      },
    });
    if (!last?.fromEmail) return { answering: null, block: 'NO_INBOUND', autoSuggest: false };
    const answering = { id: last.id, fromEmail: last.fromEmail, createdAt: last.createdAt };
    const block = await this.block(db, workspaceId, {
      to: last.fromEmail,
      contactEmail: conversation.contact?.email ?? null,
      mailbox: conversation.inboxConnection,
      now,
    });
    const c = last.classification;
    const category = c ? (c.overriddenCategory ?? c.category) : null;
    return {
      answering,
      block,
      autoSuggest:
        block === null &&
        conversation.status === 'OPEN' &&
        last.bodyText !== null &&
        category !== null &&
        (SUGGESTED_REPLY_CATEGORIES as readonly ReplyCategory[]).includes(category) &&
        !c!.injectionSuspected &&
        last._count.suggestions === 0 &&
        last._count.answers === 0,
    };
  }

  private async block(
    db: TenantClient,
    workspaceId: string,
    s: {
      to: string;
      contactEmail: string | null;
      mailbox: { id: string; status: string; deletedAt: Date | null };
      now: Date;
    },
  ): Promise<ReplyBlockReason | null> {
    const emails = [...new Set([s.to, ...(s.contactEmail ? [s.contactEmail] : [])])];
    const [workspace, killSwitches, suppressed] = await Promise.all([
      // `workspaces` is not tenant-scoped: read through the system client (ADR-0033).
      this.prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { status: true, sendingStanding: true, trialEndsAt: true },
      }),
      this.killSwitches.sending(workspaceId, s.mailbox.id),
      this.suppression.check(workspaceId, { emails, domains: emails.map(normalizeDomain) }),
    ]);
    if (!workspace) return 'WORKSPACE_BLOCKED';
    const result = evaluateReplyPolicy({
      now: s.now,
      workspace: {
        status: workspace.status,
        standing: workspace.sendingStanding,
        trialEndsAt: workspace.trialEndsAt,
        pastDueGraceOver:
          workspace.status === 'PAST_DUE' ? await paymentGraceOver(db, workspaceId, s.now) : false,
      },
      killSwitches,
      suppressed: suppressed.emails.size > 0 || suppressed.domains.size > 0,
      mailboxConnected: s.mailbox.status === 'CONNECTED' && s.mailbox.deletedAt === null,
    });
    return result.ok ? null : blockReasonOf(result.block);
  }
}
