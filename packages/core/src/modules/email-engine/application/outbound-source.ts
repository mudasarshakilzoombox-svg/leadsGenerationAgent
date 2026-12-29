import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { SendBlock, SendFailureClass, SendSnapshot } from '../domain/index.js';

// The OutboundSource port (ADR-0060). The OutboundSender is generic: it loads the safety-critical
// state itself (workspace, kill switches, suppression, mailbox, allowance) and asks the source
// only for what depends on where the message comes from (a campaign step; an inbox reply through
// ReplySource below), plus what to do after a block, a send or a failure. A source can never skip a check.

/** Token for the one registered source (campaigns), provided in modules.ts. */
export const OUTBOUND_SOURCE = Symbol('OUTBOUND_SOURCE');

/** One send: a recipient's step. Ids only; also the `email.send` job's content. */
export interface OutboundRef {
  workspaceId: string;
  recipientId: string;
  stepId: string;
}

/** Facts from the source, read in the claim transaction after it locked its row. */
export interface OutboundPlan {
  workspaceId: string;
  campaignId: string;
  recipientId: string;
  stepId: string;
  stepOrder: number;
  draftId: string;
  contactId: string;
  mailboxId: string;
  /** The recipient's address (never logged). */
  to: string;
  subject: string;
  bodyText: string;
  threadMode: 'NEW_THREAD' | 'REPLY_IN_THREAD';
  /** SendPolicy inputs only the source knows. */
  facts: Pick<
    SendSnapshot,
    'campaignActive' | 'enrollmentActive' | 'replied' | 'countryPolicy' | 'draft' | 'approval'
  > & {
    email: Omit<SendSnapshot['email'], 'freshDays'>;
    /** Inside the recipient's send window now (SP-10). */
    inWindow: boolean;
  };
}

/** A claimed message, as the finish hooks see it (also from the stuck-send reconciler). */
export interface OutboundRecord {
  workspaceId: string;
  messageId: string;
  recipientId: string;
  stepId: string;
  draftId: string | null;
  conversationId: string;
  mailboxId: string;
}

export interface OutboundFailure {
  /** `NOT_DELIVERED`: the stuck-send reconciler proved it never left (safe to schedule again). */
  class: SendFailureClass | 'NOT_DELIVERED';
  code: string;
}

/**
 * A bounce of a message (SND-06, ADR-0062), decided by the BounceProcessor:
 * - `HARD`: the address is undeliverable (already suppressed); the lead ends;
 * - `SOFT_RETRY`: a first soft bounce for this step; send the same step once more a day later;
 * - `SOFT_FAILED`: the retry bounced too; the lead stops.
 */
export interface OutboundBounce {
  kind: 'HARD' | 'SOFT_RETRY' | 'SOFT_FAILED';
}

/** Work to do after the transaction commits (enqueue, external calls). */
export type AfterCommit = () => Promise<void>;

export interface OutboundSource {
  /**
   * Locks the source row (`FOR UPDATE`) and returns what to send, or null when nothing is due
   * any more (a stale or replayed job).
   */
  load(tx: TenantTx, ref: OutboundRef, now: Date): Promise<OutboundPlan | null>;
  /** SendPolicy blocked the send: apply the source's action (hold, stop, pause). */
  onBlocked(
    tx: TenantTx,
    plan: OutboundPlan,
    block: SendBlock,
    now: Date,
  ): Promise<AfterCommit | null>;
  /** The message left (or is recorded as sent, unconfirmed). Advance the sequence. */
  onSent(tx: TenantTx, record: OutboundRecord, sentAt: Date): Promise<void>;
  /** The message bounced (synchronously at send, or later through a DSN). */
  onBounce(
    tx: TenantTx,
    record: OutboundRecord,
    bounce: OutboundBounce,
    now: Date,
  ): Promise<AfterCommit | null>;
  /** The message did not leave (never called for a hard bounce: see onBounce). */
  onFailed(
    tx: TenantTx,
    record: OutboundRecord,
    failure: OutboundFailure,
    now: Date,
  ): Promise<void>;
}

// --- Replies written by a person in the inbox (INB-04, ADR-0066) ---------------------------------

/** Token for the inbox module's implementation, provided in modules.ts. */
export const REPLY_SOURCE = Symbol('REPLY_SOURCE');

/** One reply. Ids only; also the `email.reply` job's content. */
export interface ReplyRef {
  workspaceId: string;
  replyId: string;
}

export interface ReplyPlan extends ReplyRef {
  conversationId: string;
  contactId: string | null;
  /** The conversation's own mailbox: a reply never leaves from another address. */
  mailboxId: string;
  /** The sender of the answered message (never logged). */
  to: string;
  /** The lead's own address, when it differs from `to`: it must not be suppressed either. */
  contactEmail: string | null;
  subject: string;
  bodyText: string;
  inReplyTo: string;
  references: string[];
  providerThreadId: string | null;
}

export interface ReplyRecord extends ReplyRef {
  messageId: string;
  conversationId: string;
}

export interface ReplySource {
  /** Locks the reply (`FOR UPDATE`) and returns it, or null when it is no longer waiting. */
  load(tx: TenantTx, ref: ReplyRef, now: Date): Promise<ReplyPlan | null>;
  onBlocked(tx: TenantTx, plan: ReplyPlan, block: SendBlock): Promise<void>;
  onSent(tx: TenantTx, record: ReplyRecord, sentAt: Date): Promise<void>;
  /** It did not leave, or bounced (then `code` is `BOUNCED` or `SOFT_BOUNCED`). Never resent. */
  onFailed(tx: TenantTx, record: ReplyRecord, code: string): Promise<void>;
}
