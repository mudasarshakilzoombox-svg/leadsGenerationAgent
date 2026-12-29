import { Inject, Injectable } from '@nestjs/common';
import { PhysicalAddressSchema } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import { type BaseServerEnv, linksOrigin } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { uuidv7 } from '../../../database/uuidv7.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { KillSwitches } from '../../../platform/kill-switches/kill-switches.js';
import { UnsubscribeTokens } from '../../../security/signed-token.js';
import {
  createTenantClient,
  type TenantClient,
  type TenantTx,
} from '../../../tenancy/tenant-client.js';
import { emailAllowanceKey, EmailAllowance } from '../../billing/index.js';
import { startOfUtcDay } from '../../billing/domain/index.js';
import { normalizeDomain, SuppressionChecker } from '../../compliance/index.js';
import {
  lockSendingMailbox,
  MailboxStatusWriter,
  recordMailboxSent,
  type SendingMailboxRow,
  standingDailyCap,
} from '../../mailboxes/index.js';
import { MailboxSender, type SendingMailbox } from '../../mailboxes/sending.js';
import {
  type AllowedSend,
  classifySendFailure,
  decideStuckSend,
  evaluateReplyPolicy,
  evaluateSendPolicy,
  lgaRef,
  outboundMessageId,
  type SendBlock,
  type SendSnapshot,
  STUCK_SEND_AFTER_MS,
} from '../domain/index.js';
import { BounceProcessor } from './bounce-processor.js';
import { MimeBuilder, type MimeFooter, MimeHeaderError } from './mime-builder.js';
import {
  type AfterCommit,
  OUTBOUND_SOURCE,
  type OutboundFailure,
  type OutboundPlan,
  type OutboundRecord,
  type OutboundRef,
  type OutboundSource,
  REPLY_SOURCE,
  type ReplyRef,
  type ReplySource,
} from './outbound-source.js';

/** ENR-02: a verification result is good for 60 days. */
const FRESH_DAYS = 60;

export type SendOutcome = 'skipped' | 'duplicate' | 'blocked' | 'sent' | 'failed' | 'uncertain';

type Env = Pick<
  BaseServerEnv,
  'OUTREACH_SENDING' | 'INTEGRATIONS_MODE' | 'LINKS_ORIGIN' | 'APP_ORIGIN' | 'EMAIL_HASH_PEPPER'
>;

/** A claimed message, ready to compose: the same for a campaign step and an inbox reply. */
interface Claim {
  workspaceId: string;
  messageId: string;
  to: string;
  bodyText: string;
  mailbox: SendingMailboxRow;
  /** Null for a person's reply (no footer, no List-Unsubscribe). */
  footer: MimeFooter | null;
  subject: string;
  inReplyTo: string | null;
  references: string[];
  providerThreadId: string | null;
  rfcMessageId: string;
  allowed: AllowedSend;
}

type Finish =
  | {
      kind: 'SENT';
      sentAt: Date;
      providerMessageId: string | null;
      providerThreadId: string | null;
      unconfirmed: boolean;
    }
  | { kind: 'FAILED'; failure: OutboundFailure };

/**
 * The only path to a mailbox send (AGENTS.md rule 11, SND-02, SND-03, ADR-0023, ADR-0060):
 *
 * 1. claim transaction: the source locks its row; SendPolicy runs on state read fresh from
 *    PostgreSQL; a block applies the source's action; an allowed send reserves the allowance and
 *    inserts the message as SENDING with its pre-generated Message-ID. The partial unique index
 *    `messages_exactly_once_key` makes a second claim of the same step impossible;
 * 2. MIME composed, one provider attempt (never retried inside);
 * 3. finish transaction: SENT or FAILED, events, allowance settled or released, mailbox status.
 *
 * `sendReply` is the same path for a reply written by a person in the inbox (INB-04, ADR-0066),
 * with the shorter `evaluateReplyPolicy` and no allowance, footer or campaign events.
 *
 * An uncertain outcome (the message may have left) stays SENDING; `email-send-stuck` decides and
 * never resends when delivery is uncertain.
 */
@Injectable()
export class OutboundSender {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(OUTBOUND_SOURCE) private readonly source: OutboundSource,
    @Inject(REPLY_SOURCE) private readonly replies: ReplySource,
    private readonly mailboxes: MailboxSender,
    private readonly mime: MimeBuilder,
    private readonly allowance: EmailAllowance,
    private readonly suppression: SuppressionChecker,
    private readonly mailboxStatus: MailboxStatusWriter,
    private readonly unsubscribe: UnsubscribeTokens,
    private readonly killSwitches: KillSwitches,
    private readonly bounces: BounceProcessor,
    @Inject(APP_CONFIG) private readonly env: Env,
    @InjectPinoLogger(OutboundSender.name) private readonly logger: PinoLogger,
  ) {}

  async send(ref: OutboundRef, now: Date = new Date()): Promise<SendOutcome> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const messageId = uuidv7(now.getTime());
    let claimed: Claim | { outcome: SendOutcome; after: AfterCommit | null };
    try {
      claimed = await db.$transaction((tx) => this.claim(tx, ref, messageId, now));
    } catch (error) {
      // The exactly-once index caught a concurrent claim of the same step.
      if (isUniqueViolation(error)) return 'duplicate';
      throw error;
    }
    if ('outcome' in claimed) {
      if (claimed.after) await claimed.after();
      return claimed.outcome;
    }
    return this.deliver(db, claimed.allowed, claimed, now);
  }

  /** Sends one reply written in the inbox, once. */
  async sendReply(ref: ReplyRef, now: Date = new Date()): Promise<SendOutcome> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const messageId = uuidv7(now.getTime());
    let claimed: Claim | { outcome: SendOutcome };
    try {
      claimed = await db.$transaction((tx) => this.claimReply(tx, ref, messageId, now));
    } catch (error) {
      if (isUniqueViolation(error)) return 'duplicate';
      throw error;
    }
    if ('outcome' in claimed) return claimed.outcome;
    return this.deliver(db, claimed.allowed, claimed, now);
  }

  /** `email-send-stuck`: settles one message left in SENDING (ADR-0023 §5). Never resends. */
  async resolveStuck(
    message: {
      id: string;
      workspaceId: string;
      createdAt: Date;
      rfcMessageId: string;
    },
    now: Date = new Date(),
  ): Promise<'SENT' | 'FAILED' | 'UNCONFIRMED' | 'RETRY_LATER' | 'GONE'> {
    const db = createTenantClient(this.prisma, message.workspaceId);
    const row = await db.message.findFirst({
      where: { id: message.id, workspaceId: message.workspaceId, status: 'SENDING' },
      select: { inboxConnectionId: true, updatedAt: true },
    });
    if (!row) return 'GONE';
    const box = await db.inboxConnection.findFirst({
      where: { id: row.inboxConnectionId, workspaceId: message.workspaceId },
      select: { id: true, provider: true, providerConnectionId: true, smtpSavesSent: true },
    });
    const mailbox: SendingMailbox | null = box
      ? { ...box, workspaceId: message.workspaceId }
      : null;
    const lookup = mailbox
      ? await this.mailboxes.findSent(db, mailbox, message.rfcMessageId)
      : 'UNKNOWN';
    const decision = decideStuckSend({
      lookup,
      reliableSentCopies: mailbox ? this.mailboxes.reliableSentCopies(mailbox) : false,
      ageMs: now.getTime() - message.createdAt.getTime(),
    });
    if (decision === 'RETRY_LATER') {
      // Moves it to the back of the sweep order.
      await db.message.updateMany({
        where: { id: message.id, workspaceId: message.workspaceId, status: 'SENDING' },
        data: { errorCode: 'SENT_LOOKUP_PENDING' },
      });
      return decision;
    }
    const finish: Finish =
      decision === 'FAILED'
        ? { kind: 'FAILED', failure: { class: 'NOT_DELIVERED', code: 'NOT_IN_SENT' } }
        : {
            kind: 'SENT',
            sentAt: now,
            providerMessageId: null,
            providerThreadId: null,
            unconfirmed: decision === 'UNCONFIRMED',
          };
    await this.finish(db, message.workspaceId, message.id, finish, now);
    this.logger.info(
      { workspaceId: message.workspaceId, messageId: message.id, decision, lookup },
      'email.send_stuck_resolved',
    );
    return decision;
  }

  // -----------------------------------------------------------------------------------------

  private async claim(
    tx: TenantTx,
    ref: OutboundRef,
    messageId: string,
    now: Date,
  ): Promise<Claim | { outcome: SendOutcome; after: AfterCommit | null }> {
    const plan = await this.source.load(tx, ref, now);
    if (!plan) return { outcome: 'skipped', after: null };
    const workspaceId = ref.workspaceId;

    // Exactly once: the source row is locked, so this check and the insert below cannot race
    // with another claim of the same step; the unique index is the last line.
    const live = await tx.message.findFirst({
      where: {
        workspaceId,
        recipientId: plan.recipientId,
        stepId: plan.stepId,
        direction: 'OUTBOUND',
        status: { not: 'FAILED' },
      },
      select: { id: true },
    });
    if (live) return { outcome: 'duplicate', after: null };

    // `workspaces` is not tenant-scoped: read through the system client (ADR-0033).
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        name: true,
        legalName: true,
        planKey: true,
        status: true,
        sendingStanding: true,
        trialEndsAt: true,
        physicalAddress: true,
        privacyNoticeUrl: true,
      },
    });
    const mailbox = await lockSendingMailbox(tx, workspaceId, plan.mailboxId, now);
    if (!workspace || !mailbox) return { outcome: 'skipped', after: null };

    const pastDueGraceOver =
      workspace.status === 'PAST_DUE' ? await paymentGraceOver(tx, workspaceId, now) : false;
    const sentToday = await tx.message.count({
      where: {
        workspaceId,
        inboxConnectionId: mailbox.id,
        direction: 'OUTBOUND',
        status: { not: 'FAILED' },
        createdAt: { gte: startOfUtcDay(now) },
      },
    });
    const suppression = await this.suppression.check(workspaceId, {
      emails: [plan.to],
      domains: [normalizeDomain(plan.to)],
    });
    const address = PhysicalAddressSchema.safeParse(workspace.physicalAddress);
    // SP-02: read fresh, so a switch set a moment ago stops this send (SA-03, ADR-0062).
    const killSwitches = await this.killSwitches.sending(workspaceId, mailbox.id, { fresh: true });

    const snapshot = (allowance: SendSnapshot['allowance']): SendSnapshot => ({
      now,
      workspace: {
        status: workspace.status,
        standing: workspace.sendingStanding,
        trialEndsAt: workspace.trialEndsAt,
        pastDueGraceOver,
      },
      killSwitches,
      campaignActive: plan.facts.campaignActive,
      enrollmentActive: plan.facts.enrollmentActive,
      replied: plan.facts.replied,
      suppressed: suppression.emails.size > 0 || suppression.domains.size > 0,
      email: { ...plan.facts.email, freshDays: FRESH_DAYS },
      countryPolicy: plan.facts.countryPolicy,
      draft: plan.facts.draft,
      footer: {
        physicalAddress: address.success,
        privacyNoticeUrl: !!workspace.privacyNoticeUrl?.trim(),
      },
      mailbox: {
        connected: mailbox.status === 'CONNECTED' && !mailbox.deleted,
        sentToday,
        // SA-02: a RESTRICTED workspace sends at most half of each mailbox's cap.
        dailyCap: standingDailyCap(mailbox.dailyCap, workspace.sendingStanding),
        inWindow: plan.facts.inWindow,
      },
      allowance,
      trialing: workspace.status === 'TRIALING',
      approval: plan.facts.approval,
    });

    const allowanceKey = emailAllowanceKey(messageId);
    let result = evaluateSendPolicy(
      snapshot(await this.allowance.check(tx, workspaceId, workspace.planKey, now)),
    );
    if (result.ok) {
      // The reservation re-checks under the workspace's allowance lock (concurrent workers).
      const reserved = await this.allowance.reserve(tx, {
        workspaceId,
        planKey: workspace.planKey,
        key: allowanceKey,
        messageId,
        now,
      });
      if (!reserved.ok) result = evaluateSendPolicy(snapshot(reserved));
    }
    if (!result.ok) {
      this.logBlock(ref, result.block);
      const after = await this.source.onBlocked(tx, plan, result.block, now);
      return { outcome: 'blocked', after };
    }

    const thread = await this.thread(tx, workspaceId, plan, mailbox.id);
    const rfcMessageId = outboundMessageId({
      messageId,
      recipientId: plan.recipientId,
      stepId: plan.stepId,
      senderAddress: mailbox.emailAddress,
    });
    await tx.message.create({
      data: {
        id: messageId,
        workspaceId,
        conversationId: thread.conversationId,
        inboxConnectionId: mailbox.id,
        recipientId: plan.recipientId,
        stepId: plan.stepId,
        draftId: plan.draftId,
        contactId: plan.contactId,
        direction: 'OUTBOUND',
        status: 'SENDING',
        rfcMessageId,
        inReplyTo: thread.inReplyTo,
        references: thread.references,
        fromEmail: mailbox.emailAddress,
        toEmails: [plan.to],
        subject: thread.subject,
        snippet: plan.bodyText.slice(0, 200),
        bodyText: plan.bodyText,
      },
    });

    const unsubscribeUrl = `${linksOrigin(this.env)}/u/${this.unsubscribe.issue({
      workspaceId,
      contactId: plan.contactId,
      campaignId: plan.campaignId,
    })}`;
    const footer: MimeFooter = {
      unsubscribeUrl,
      senderName: workspace.legalName?.trim() || workspace.name,
      addressLines: address.success ? addressLines(address.data) : [],
      privacyNoticeUrl: workspace.privacyNoticeUrl ?? '',
    };
    return {
      workspaceId,
      messageId,
      to: plan.to,
      bodyText: plan.bodyText,
      mailbox,
      footer,
      subject: thread.subject,
      inReplyTo: thread.inReplyTo,
      references: thread.references,
      providerThreadId: thread.providerThreadId,
      rfcMessageId,
      allowed: result.allowed,
    };
  }

  /** The claim transaction of a reply: the same steps, with the reply checks only. */
  private async claimReply(
    tx: TenantTx,
    ref: ReplyRef,
    messageId: string,
    now: Date,
  ): Promise<Claim | { outcome: SendOutcome }> {
    const plan = await this.replies.load(tx, ref, now);
    if (!plan) return { outcome: 'skipped' };
    const { workspaceId } = ref;
    // Exactly once: the reply row is locked; `messages_reply_once_key` is the last line.
    const live = await tx.message.findFirst({
      where: {
        workspaceId,
        replyId: plan.replyId,
        direction: 'OUTBOUND',
        status: { not: 'FAILED' },
      },
      select: { id: true },
    });
    if (live) return { outcome: 'duplicate' };

    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { status: true, sendingStanding: true, trialEndsAt: true },
    });
    const mailbox = await lockSendingMailbox(tx, workspaceId, plan.mailboxId, now);
    if (!workspace || !mailbox) return { outcome: 'skipped' };
    // The person answered and the lead can be two people: neither may be suppressed (SP-05).
    const emails = [...new Set([plan.to, ...(plan.contactEmail ? [plan.contactEmail] : [])])];
    const suppression = await this.suppression.check(workspaceId, {
      emails,
      domains: emails.map(normalizeDomain),
    });
    const result = evaluateReplyPolicy({
      now,
      workspace: {
        status: workspace.status,
        standing: workspace.sendingStanding,
        trialEndsAt: workspace.trialEndsAt,
        pastDueGraceOver:
          workspace.status === 'PAST_DUE' ? await paymentGraceOver(tx, workspaceId, now) : false,
      },
      killSwitches: await this.killSwitches.sending(workspaceId, mailbox.id, { fresh: true }),
      suppressed: suppression.emails.size > 0 || suppression.domains.size > 0,
      mailboxConnected: mailbox.status === 'CONNECTED' && !mailbox.deleted,
    });
    if (!result.ok) {
      this.logBlock(ref, result.block);
      await this.replies.onBlocked(tx, plan, result.block);
      return { outcome: 'blocked' };
    }

    const rfcMessageId = outboundMessageId({
      messageId,
      recipientId: plan.conversationId,
      stepId: plan.replyId,
      senderAddress: mailbox.emailAddress,
    });
    const subject = replySubject(plan.subject);
    await tx.message.create({
      data: {
        id: messageId,
        workspaceId,
        conversationId: plan.conversationId,
        inboxConnectionId: mailbox.id,
        replyId: plan.replyId,
        contactId: plan.contactId,
        direction: 'OUTBOUND',
        status: 'SENDING',
        rfcMessageId,
        inReplyTo: plan.inReplyTo,
        references: plan.references,
        fromEmail: mailbox.emailAddress,
        toEmails: [plan.to],
        subject,
        snippet: plan.bodyText.slice(0, 200),
        bodyText: plan.bodyText,
      },
    });
    return {
      workspaceId,
      messageId,
      to: plan.to,
      bodyText: plan.bodyText,
      mailbox,
      footer: null,
      subject,
      inReplyTo: plan.inReplyTo,
      references: plan.references,
      providerThreadId: plan.providerThreadId,
      rfcMessageId,
      allowed: result.allowed,
    };
  }

  /** Steps 2-3: compose and send once; only reachable with a SendPolicy pass. */
  private async deliver(
    db: TenantClient,
    allowed: AllowedSend,
    claim: Claim,
    now: Date,
  ): Promise<SendOutcome> {
    const { mailbox } = claim;
    const record = { workspaceId: claim.workspaceId, messageId: claim.messageId };
    let raw: Buffer;
    try {
      raw = await this.mime.build({
        rfcMessageId: claim.rfcMessageId,
        from: { name: mailbox.displayName, address: mailbox.emailAddress },
        to: claim.to,
        subject: claim.subject,
        bodyText: claim.bodyText,
        signatureText: mailbox.signatureText,
        footer: claim.footer,
        inReplyTo: claim.inReplyTo,
        references: claim.references,
        lgaRef: lgaRef(this.env.EMAIL_HASH_PEPPER, record.messageId),
        date: allowed.evaluatedAt,
      });
    } catch (error) {
      const code =
        error instanceof MimeHeaderError
          ? `MIME_INVALID_${error.field.toUpperCase()}`
          : 'MIME_FAILED';
      await this.finish(
        db,
        record.workspaceId,
        record.messageId,
        {
          kind: 'FAILED',
          failure: { class: 'PERMANENT', code },
        },
        now,
      );
      return 'failed';
    }

    const sending: SendingMailbox = {
      id: mailbox.id,
      workspaceId: record.workspaceId,
      provider: mailbox.provider,
      providerConnectionId: mailbox.providerConnectionId,
      smtpSavesSent: mailbox.smtpSavesSent,
    };
    const message = {
      raw,
      envelope: { from: mailbox.emailAddress, to: claim.to },
      rfcMessageId: claim.rfcMessageId,
      threadId: claim.providerThreadId,
    };
    const result = await this.mailboxes.send(db, sending, message);
    const sentAt = new Date();

    if (result.ok) {
      await this.finish(
        db,
        record.workspaceId,
        record.messageId,
        {
          kind: 'SENT',
          sentAt,
          providerMessageId: result.providerMessageId,
          providerThreadId: result.providerThreadId,
          unconfirmed: false,
        },
        sentAt,
      );
      if (!this.mailboxes.reliableSentCopies(sending)) {
        await this.mailboxes.appendToSent(db, sending, message);
      }
      this.logger.info(
        { workspaceId: record.workspaceId, messageId: record.messageId, mailboxId: mailbox.id },
        'email.sent',
      );
      return 'sent';
    }

    const failure = classifySendFailure(result.failure);
    if (failure.class === 'UNCERTAIN') {
      // May have left: never retried here; email-send-stuck looks it up.
      await db.message.updateMany({
        where: { id: record.messageId, workspaceId: record.workspaceId, status: 'SENDING' },
        data: { errorCode: failure.code },
      });
      this.logger.warn(
        { workspaceId: record.workspaceId, messageId: record.messageId, code: failure.code },
        'email.send_uncertain',
      );
      return 'uncertain';
    }
    await this.finish(
      db,
      record.workspaceId,
      record.messageId,
      { kind: 'FAILED', failure },
      sentAt,
    );
    this.logger.warn(
      {
        workspaceId: record.workspaceId,
        messageId: record.messageId,
        class: failure.class,
        code: failure.code,
      },
      'email.send_failed',
    );
    return 'failed';
  }

  /** The finish transaction, shared by the send path and the stuck-send reconciler. */
  private async finish(
    db: TenantClient,
    workspaceId: string,
    messageId: string,
    finish: Finish,
    now: Date,
  ): Promise<void> {
    const notify: Array<{ mailboxId: string; userIds: string[] }> = [];
    let after: AfterCommit | null = null;
    await db.$transaction(async (tx) => {
      const message = await tx.message.findFirst({
        where: { id: messageId, workspaceId, status: 'SENDING' },
        select: {
          id: true,
          recipientId: true,
          stepId: true,
          draftId: true,
          replyId: true,
          contactId: true,
          conversationId: true,
          inboxConnectionId: true,
          toEmails: true,
          recipient: { select: { campaignId: true } },
        },
      });
      // Already finished (a concurrent reconciler run): nothing to do.
      if (!message) return;
      const isStep = message.recipientId !== null && message.stepId !== null;
      if (!isStep && !message.replyId) return;
      // Lock the mailbox row before anything references it: the event insert below takes a
      // key-share lock through its foreign key, and upgrading that to the mailbox update later
      // deadlocks with a claim queued for the same row.
      await lockSendingMailbox(tx, workspaceId, message.inboxConnectionId, now);
      const reply = message.replyId
        ? {
            workspaceId,
            messageId,
            replyId: message.replyId,
            conversationId: message.conversationId,
          }
        : null;
      const record: OutboundRecord | null =
        !reply && message.recipientId && message.stepId
          ? {
              workspaceId,
              messageId,
              recipientId: message.recipientId,
              stepId: message.stepId,
              draftId: message.draftId,
              conversationId: message.conversationId,
              mailboxId: message.inboxConnectionId,
            }
          : null;
      const eventBase = {
        workspaceId,
        messageId,
        campaignId: message.recipient?.campaignId ?? null,
        stepId: message.stepId,
        recipientId: message.recipientId,
        inboxConnectionId: message.inboxConnectionId,
        contactId: message.contactId,
        occurredAt: now,
      };
      const allowanceKey = emailAllowanceKey(messageId);

      if (finish.kind === 'SENT') {
        const updated = await tx.message.updateMany({
          where: { id: messageId, workspaceId, status: 'SENDING' },
          data: {
            status: 'SENT',
            sentAt: finish.sentAt,
            providerMessageId: finish.providerMessageId,
            deliveryUnconfirmed: finish.unconfirmed,
            errorCode: null,
          },
        });
        if (updated.count === 0) return;
        await tx.conversation.updateMany({
          where: { id: message.conversationId, workspaceId },
          data: { lastMessageAt: finish.sentAt },
        });
        if (finish.providerThreadId) {
          await tx.conversation.updateMany({
            where: { id: message.conversationId, workspaceId, providerThreadId: null },
            data: { providerThreadId: finish.providerThreadId },
          });
        }
        if (reply) {
          // No SENT event and no allowance: reports and limits are about campaign email.
          await recordMailboxSent(tx, workspaceId, message.inboxConnectionId, finish.sentAt);
          await this.replies.onSent(tx, reply, finish.sentAt);
          return;
        }
        await tx.messageEvent.createMany({
          data: [
            {
              ...eventBase,
              occurredAt: finish.sentAt,
              type: 'SENT',
              dedupeKey: `sent_${messageId}`,
              metadata: finish.unconfirmed ? { deliveryUnconfirmed: true } : {},
            },
          ],
          skipDuplicates: true,
        });
        await this.allowance.settle(tx, workspaceId, allowanceKey);
        await recordMailboxSent(tx, workspaceId, message.inboxConnectionId, finish.sentAt);
        if (record) await this.source.onSent(tx, record, finish.sentAt);
        return;
      }

      const { failure } = finish;
      const hardBounce = failure.class === 'HARD_BOUNCE';
      const updated = await tx.message.updateMany({
        where: { id: messageId, workspaceId, status: 'SENDING' },
        data: {
          status: 'FAILED',
          errorCode: failure.code.slice(0, 64),
          ...(hardBounce ? { bounceType: 'HARD' as const } : {}),
        },
      });
      if (updated.count === 0) return;
      if (!reply) await this.allowance.release(tx, workspaceId, allowanceKey, failure.code);
      if (hardBounce) {
        // SND-06: suppression, contact INVALID, the lead ended, the bounce threshold checked.
        after = await this.bounces.applyHard(
          tx,
          workspaceId,
          {
            ...message,
            status: 'FAILED',
            campaignId: message.recipient?.campaignId ?? null,
          },
          { code: failure.code, synchronous: true },
          now,
        );
        return;
      }
      if (!reply) {
        await tx.messageEvent.createMany({
          data: [
            {
              ...eventBase,
              type: 'FAILED',
              dedupeKey: `failed_${messageId}`,
              metadata: { class: failure.class, code: failure.code },
            },
          ],
          skipDuplicates: true,
        });
      }
      if (failure.class === 'AUTH' || failure.class === 'THROTTLE') {
        const box = await tx.inboxConnection.findFirst({
          where: { id: message.inboxConnectionId, workspaceId },
          select: {
            id: true,
            workspaceId: true,
            ownerUserId: true,
            status: true,
            statusReason: true,
            health: true,
          },
        });
        if (box) {
          const applied = await this.mailboxStatus.apply(
            tx,
            box,
            failure.class === 'AUTH' ? { type: 'AUTH_FAILED' } : { type: 'THROTTLED', now },
            {
              actorUserId: null,
              ...(failure.class === 'AUTH'
                ? { health: { lastErrorCode: 'AUTH_FAILED' as const } }
                : {}),
            },
          );
          if (applied.notify.length) notify.push({ mailboxId: box.id, userIds: applied.notify });
        }
      }
      if (reply) await this.replies.onFailed(tx, reply, replyFailureCode(failure));
      else if (record) await this.source.onFailed(tx, record, failure, now);
    });
    for (const n of notify) {
      await this.mailboxStatus.notify(workspaceId, n.mailboxId, n.userIds);
    }
    if (after) await (after as AfterCommit)();
  }

  /**
   * The conversation and threading headers. A REPLY_IN_THREAD step continues the thread of the
   * lead's last sent message from the same mailbox ("Re: <thread subject>"); otherwise, and as a
   * fallback, a new thread (reusing the conversation of a failed earlier attempt of the step).
   */
  private async thread(tx: TenantTx, workspaceId: string, plan: OutboundPlan, mailboxId: string) {
    if (plan.threadMode === 'REPLY_IN_THREAD') {
      const sent = await tx.message.findMany({
        where: {
          workspaceId,
          recipientId: plan.recipientId,
          direction: 'OUTBOUND',
          status: 'SENT',
          inboxConnectionId: mailboxId,
        },
        orderBy: { createdAt: 'asc' },
        select: { conversationId: true, rfcMessageId: true, subject: true },
      });
      const last = sent.at(-1);
      if (last) {
        const conversation = await tx.conversation.findFirst({
          where: { id: last.conversationId, workspaceId },
          select: { id: true, subject: true, providerThreadId: true },
        });
        if (conversation) {
          const inThread = sent.filter((m) => m.conversationId === conversation.id);
          return {
            conversationId: conversation.id,
            subject: replySubject(conversation.subject ?? last.subject ?? plan.subject),
            inReplyTo: last.rfcMessageId,
            references: inThread.map((m) => m.rfcMessageId).slice(-10),
            providerThreadId: conversation.providerThreadId,
          };
        }
      }
    }
    const retry = await tx.message.findFirst({
      where: {
        workspaceId,
        recipientId: plan.recipientId,
        stepId: plan.stepId,
        direction: 'OUTBOUND',
        status: 'FAILED',
        inboxConnectionId: mailboxId,
      },
      orderBy: { createdAt: 'desc' },
      select: { conversationId: true },
    });
    const conversationId =
      retry?.conversationId ??
      (
        await tx.conversation.create({
          data: {
            workspaceId,
            inboxConnectionId: mailboxId,
            contactId: plan.contactId,
            subject: plan.subject,
          },
          select: { id: true },
        })
      ).id;
    return {
      conversationId,
      subject: plan.subject,
      inReplyTo: null,
      references: [] as string[],
      providerThreadId: null,
    };
  }

  private logBlock(ref: OutboundRef | ReplyRef, block: SendBlock): void {
    this.logger.info(
      {
        ...ref,
        check: block.check,
        reason: block.reason,
        detail: block.detail,
      },
      'email.send_blocked',
    );
  }
}

/** Whether a PAST_DUE workspace has used up its grace period. */
export async function paymentGraceOver(
  db: Pick<TenantTx, 'subscription'>,
  workspaceId: string,
  now: Date,
): Promise<boolean> {
  const sub = await db.subscription.findFirst({
    where: { workspaceId },
    select: { gracePeriodEndsAt: true },
  });
  // No grace recorded: treat it as over (never send on an unknown billing state).
  return !sub?.gracePeriodEndsAt || sub.gracePeriodEndsAt <= now;
}

/** How long a SENDING row waits before email-send-stuck looks it up. */
export const STUCK_SEND_SWEEP_AFTER_MS = STUCK_SEND_AFTER_MS;

/** The stable code shown to the person who wrote the reply. */
function replyFailureCode(failure: OutboundFailure): string {
  if (failure.class === 'AUTH') return 'MAILBOX_NOT_CONNECTED';
  if (failure.class === 'THROTTLE') return 'MAILBOX_LIMIT';
  return failure.class === 'NOT_DELIVERED' ? 'NOT_DELIVERED' : 'SEND_FAILED';
}

export function replySubject(subject: string): string {
  const s = subject.trim();
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

function addressLines(a: {
  line1: string;
  line2?: string | undefined;
  city: string;
  region?: string | undefined;
  postalCode?: string | undefined;
  country: string;
}): string[] {
  const cityLine = [a.city, a.region].filter(Boolean).join(', ');
  return [
    a.line1,
    ...(a.line2 ? [a.line2] : []),
    [cityLine, a.postalCode].filter(Boolean).join(' '),
    a.country,
  ];
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
