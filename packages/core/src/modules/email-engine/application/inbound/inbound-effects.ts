import type { TenantTx } from '../../../../tenancy/tenant-client.js';

// The InboundEffects port (PRD SND-04, ADR-0063). Inbox sync (email-engine) decides what an
// inbound message is; the module that owns the enrollments applies what that means for them.
// Campaigns implements it (campaigns depends on email-engine, never the other way round). Both
// effects run in the transaction that stores the message, so a stored reply has always stopped
// its sequence: a replay of the same message is a duplicate and changes nothing.

/** Token for the one implementation (campaigns), provided in modules.ts. */
export const INBOUND_EFFECTS = Symbol('INBOUND_EFFECTS');

export interface InboundSubject {
  workspaceId: string;
  /** The person the message is from (the sender, or the contact of the matched thread). */
  contactId: string;
  /** The enrollment of the matched thread, when the message matched one. */
  recipientId: string | null;
  /** The stored inbound message. */
  messageId: string;
  occurredAt: Date;
  /** Set when the reply classifier asked for the effect (AIC-AUD-03, ADR-0065). */
  aiRunId?: string | null;
}

export interface ReplyEffect {
  /** Enrollments that ended as REPLIED (contacted by us): one analytics event each. */
  replied: { recipientId: string; campaignId: string }[];
  /** Other live enrollments of the contact, stopped because they replied (owner decision 2). */
  stopped: string[];
}

export interface InboundEffects {
  /**
   * A person answered (deterministic, before any AI: 07 §7.3). Every live enrollment of the
   * contact in the workspace ends: REPLIED where we emailed them, STOPPED (`replied`) otherwise.
   */
  onReply(tx: TenantTx, subject: InboundSubject): Promise<ReplyEffect>;
  /**
   * An out-of-office notice (SND-04 AC2): the contact's active enrollments pause until `until`
   * (already clamped), then the scheduler resumes them. Returns the paused enrollment ids.
   */
  onOutOfOffice(tx: TenantTx, subject: InboundSubject & { until: Date }): Promise<string[]>;
}
