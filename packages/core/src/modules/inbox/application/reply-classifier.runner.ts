import { Injectable } from '@nestjs/common';
import type { ReplyAction, ReplyCategory, ReplyExtracted } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import type { InboundKind, Sentiment } from '../../../generated/prisma/client.js';
import { type ActionGate, AiActionPipeline } from '../../../platform/ai/pipeline.js';
import {
  groundedReferral,
  PREVIOUS_CHAR_CAP,
  REPLY_CHAR_CAP,
  type ReplyClassificationOutput,
  type ReplyClassifyVars,
} from '../../../platform/ai/prompts/reply-classify/v1.js';
import { createTenantClient, type TenantTx } from '../../../tenancy/tenant-client.js';
import {
  decideReplyActions,
  ownWords,
  REPLY_EFFECT_TYPES,
  type ReplyActionEffect,
  unsubscribeRequested,
} from '../domain/index.js';
import { ReplyActions, type ReplySubject } from './reply-actions.js';
import { ReplyNotifier } from './reply-notifier.js';

/** AIC-ACT-CLS (15 §6): the model proposes a category, `decideReplyActions` the effects. */
export const replyActionGate: ActionGate<ReplyClassificationOutput, ReplyActionEffect> = {
  allowed: REPLY_EFFECT_TYPES,
  decide: (output, ctx) =>
    decideReplyActions({
      category: output.category,
      confidence: output.confidence,
      injectionSuspected: ctx.injectionSuspected,
    }),
};

/** The AI provider failed for now: the job retries. */
export class RetryableClassifyError extends Error {
  constructor(readonly code: string) {
    super(`Reply classification failed transiently: ${code}`);
    this.name = 'RetryableClassifyError';
  }
}

const TRANSIENT = new Set(['PROVIDER_ERROR', 'TIMEOUT']);

/** What inbox sync already decided, without AI (07 §7, ADR-0063). */
const BY_KIND: Partial<Record<InboundKind, ReplyCategory>> = {
  OUT_OF_OFFICE: 'OUT_OF_OFFICE',
  BOUNCE: 'BOUNCE',
  UNSUBSCRIBE: 'UNSUBSCRIBE',
};

const messageSelect = {
  id: true,
  conversationId: true,
  contactId: true,
  recipientId: true,
  direction: true,
  inboundKind: true,
  fromEmail: true,
  subject: true,
  bodyText: true,
  receivedAt: true,
  createdAt: true,
  classification: { select: { id: true } },
  conversation: { select: { assignedUserId: true } },
  inboxConnection: { select: { ownerUserId: true } },
} as const;

interface Verdict {
  category: ReplyCategory;
  confidence: number;
  sentiment: Sentiment | null;
  summary: string | null;
  extracted: ReplyExtracted;
  injectionSuspected: boolean;
  aiRunId: string | null;
  effects: ReplyActionEffect[];
}

const byRule = (
  category: ReplyCategory,
  confidence: number,
  effects: ReplyActionEffect[],
): Verdict => ({
  category,
  confidence,
  sentiment: null,
  summary: null,
  extracted: { referral: null, questions: [] },
  injectionSuspected: false,
  aiRunId: null,
  effects,
});

export type ClassifyOutcome = 'classified' | 'already' | 'skipped';

/**
 * `reply.classify` (PRD INB-02, INB-03, ADR-0065): what one inbound message means and what follows
 * from it. The deterministic opt-out comes first and needs no AI. The model runs outside any
 * transaction; then one transaction stores the classification (unique per message) and applies its
 * effects, so a replay changes nothing. Free, and never blocked by credits or standing.
 */
@Injectable()
export class ReplyClassifier {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pipeline: AiActionPipeline,
    private readonly actions: ReplyActions,
    private readonly notifier: ReplyNotifier,
    @InjectPinoLogger(ReplyClassifier.name) private readonly logger: PinoLogger,
  ) {}

  async classify(
    ref: { workspaceId: string; messageId: string },
    /** On the last try a provider failure ends as "Other, needs review" instead of an error. */
    lastTry: boolean,
    now: Date = new Date(),
  ): Promise<ClassifyOutcome> {
    const { workspaceId, messageId } = ref;
    const db = createTenantClient(this.prisma, workspaceId);
    const m = await db.message.findFirst({
      where: { id: messageId, workspaceId },
      select: messageSelect,
    });
    // Not ours to classify, or redacted by an erasure (ADR-0059).
    if (!m || m.direction !== 'INBOUND' || !m.inboundKind || m.bodyText === null) return 'skipped';
    if (m.classification) return 'already';

    const known = BY_KIND[m.inboundKind];
    const verdict = known
      ? byRule(known, 1, [])
      : await this.read(ref, { ...m, bodyText: m.bodyText }, lastTry);

    const receivedAt = m.receivedAt ?? m.createdAt;
    const subject: ReplySubject = {
      workspaceId,
      messageId,
      conversationId: m.conversationId,
      contactId: m.contactId,
      recipientId: m.recipientId,
      text: `${m.subject ?? ''}\n${m.bodyText}`,
      receivedAt,
      assigneeUserId: m.conversation.assignedUserId ?? m.inboxConnection.ownerUserId,
      aiRunId: verdict.aiRunId,
      actorUserId: null,
    };
    const outcome = await db.$transaction(
      async (tx): Promise<ClassifyOutcome> => {
        // The lock makes an erasure of this person wait, or be seen here.
        const locked = await tx.$queryRaw<Array<{ body_text: string | null }>>`
          SELECT body_text FROM messages
          WHERE id = ${messageId}::uuid AND workspace_id = ${workspaceId}::uuid
          FOR UPDATE`;
        if (!locked[0] || locked[0].body_text === null) return 'skipped';
        const { count } = await tx.replyClassification.createMany({
          data: [
            {
              workspaceId,
              messageId,
              category: verdict.category,
              confidence: verdict.confidence.toFixed(3),
              sentiment: verdict.sentiment,
              summary: verdict.summary,
              extracted: verdict.extracted,
              aiRunId: verdict.aiRunId,
              injectionSuspected: verdict.injectionSuspected,
            },
          ],
          skipDuplicates: true,
        });
        if (count === 0) return 'already';
        const actions = [
          ...(await this.syncActions(tx, subject, m.inboundKind!)),
          ...(await this.actions.apply(tx, subject, verdict.effects, now)),
        ];
        if (actions.length) {
          await tx.replyClassification.updateMany({
            where: { workspaceId, messageId },
            data: { actions },
          });
        }
        return 'classified';
      },
      { timeout: 20_000 },
    );
    if (outcome === 'classified') {
      this.logger.info(
        {
          workspaceId,
          messageId,
          category: verdict.category,
          effects: verdict.effects.map((e) => e.type),
          injectionSuspected: verdict.injectionSuspected,
          aiRunId: verdict.aiRunId,
        },
        'reply.classified',
      );
      await this.notifier.flush({ workspaceId, conversationId: m.conversationId });
    }
    return outcome;
  }

  /** A person's message or an automatic one: the opt-out rule, then the model. */
  private async read(
    ref: { workspaceId: string; messageId: string },
    m: {
      conversationId: string;
      subject: string | null;
      bodyText: string;
      fromEmail: string | null;
      receivedAt: Date | null;
      createdAt: Date;
    },
    lastTry: boolean,
  ): Promise<Verdict> {
    const { workspaceId, messageId } = ref;
    const db = createTenantClient(this.prisma, workspaceId);
    const previous = await db.message.findFirst({
      where: {
        workspaceId,
        conversationId: m.conversationId,
        direction: 'OUTBOUND',
        createdAt: { lt: m.createdAt },
      },
      orderBy: { createdAt: 'desc' },
      select: { bodyText: true },
    });
    const words = ownWords(m.bodyText, previous?.bodyText ?? null);
    if (unsubscribeRequested(words)) {
      return byRule('UNSUBSCRIBE', 1, [{ type: 'contact.suppress' }]);
    }
    // Nothing of their own in it (an image, an empty answer): a person looks.
    if (!words) return byRule('OTHER', 0, [{ type: 'task.review' }]);

    const context: ReplyClassifyVars = {
      subject: m.subject?.slice(0, 500) ?? null,
      senderDomain: m.fromEmail?.split('@')[1]?.slice(0, 253) ?? null,
      reply: words.slice(0, REPLY_CHAR_CAP),
      // Links carry the unsubscribe token and say nothing about the reply.
      previousMessage:
        previous?.bodyText?.replace(/https?:\/\/\S+/g, '[link]').slice(0, PREVIOUS_CHAR_CAP) ??
        null,
    };
    const result = await this.pipeline.run<ReplyClassificationOutput, ReplyActionEffect>({
      task: 'reply.classify',
      context,
      scope: { workspaceId, actorUserId: null, entity: { type: 'message', id: messageId } },
      gate: replyActionGate,
    });
    if (!result.ok || !result.output) {
      if (TRANSIENT.has(result.status) && !lastTry) throw new RetryableClassifyError(result.status);
      return {
        ...byRule('OTHER', 0, [{ type: 'task.review' }]),
        injectionSuspected: result.injectionSuspected,
        aiRunId: result.aiRunId,
      };
    }
    const out = result.output;
    return {
      category: out.category,
      confidence: out.confidence,
      sentiment: out.sentiment,
      summary: out.summary.trim(),
      extracted: { referral: groundedReferral(context, out), questions: out.questions },
      injectionSuspected: result.injectionSuspected,
      aiRunId: result.aiRunId,
      effects: result.effects,
    };
  }

  /** What inbox sync did in the transaction that stored the message, for the timeline. */
  private async syncActions(
    tx: TenantTx,
    s: ReplySubject,
    kind: InboundKind,
  ): Promise<ReplyAction[]> {
    const done = { at: s.receivedAt.toISOString(), by: 'SYSTEM' as const, undoneAt: null };
    if (kind === 'BOUNCE') return [{ type: 'BOUNCE_RECORDED', ...done }];
    if (!s.contactId) return [];
    const { workspaceId, contactId } = s;
    if (kind === 'REPLY') {
      const ended = await tx.campaignRecipient.findFirst({
        where: {
          workspaceId,
          contactId,
          completedAt: s.receivedAt,
          OR: [{ status: 'REPLIED' }, { stopReason: 'replied' }],
        },
        select: { id: true },
      });
      return ended ? [{ type: 'SEQUENCE_STOPPED', ...done }] : [];
    }
    if (kind === 'OUT_OF_OFFICE') {
      const paused = await tx.campaignRecipient.findFirst({
        where: { workspaceId, contactId, status: 'PAUSED', pausedUntil: { gt: s.receivedAt } },
        select: { pausedUntil: true },
      });
      return paused?.pausedUntil
        ? [{ type: 'SEQUENCE_PAUSED', until: paused.pausedUntil.toISOString(), ...done }]
        : [];
    }
    if (kind === 'UNSUBSCRIBE') {
      const row = await tx.unsubscribe.findFirst({
        where: { workspaceId, contactId },
        select: { id: true },
      });
      return row ? [{ type: 'SUPPRESSED', ...done }] : [];
    }
    return [];
  }
}
