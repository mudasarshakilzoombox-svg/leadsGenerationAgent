import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { effectiveDailyLimit, parseRampUp } from '../domain/index.js';

// Send-side bookkeeping on `inbox_connections` (ADR-0060), owned here: the row lock that
// serialises a mailbox's sends and slots, the next free slot the scheduler reserves, and the
// last send time. The scheduler (campaigns) and the OutboundSender (email-engine) call these
// inside their own transactions.

type Tx = Pick<TenantTx, 'inboxConnection' | '$queryRaw'>;

export interface SendingMailboxRow {
  id: string;
  workspaceId: string;
  ownerUserId: string | null;
  provider: 'SMTP_IMAP' | 'MICROSOFT' | 'GOOGLE';
  providerConnectionId: string | null;
  emailAddress: string;
  displayName: string | null;
  signatureText: string | null;
  status: 'CONNECTED' | 'PAUSED' | 'ERROR' | 'DISCONNECTED';
  statusReason: string | null;
  health: unknown;
  minIntervalSeconds: number;
  nextFreeSlotAt: Date | null;
  smtpSavesSent: boolean | null;
  /** Today's effective limit (ramp-up applied). */
  dailyCap: number;
  deleted: boolean;
}

const SELECT = {
  id: true,
  workspaceId: true,
  ownerUserId: true,
  provider: true,
  providerConnectionId: true,
  emailAddress: true,
  displayName: true,
  signatureText: true,
  status: true,
  statusReason: true,
  health: true,
  dailyLimit: true,
  rampUp: true,
  minIntervalSeconds: true,
  nextFreeSlotAt: true,
  smtpSavesSent: true,
  deletedAt: true,
} as const;

/**
 * Locks the mailbox row for the rest of the transaction and reads it. Sends and slot
 * reservations of one mailbox are serialised by this lock, so its daily cap holds under
 * concurrency. Lock order everywhere: recipient row first, then the mailbox.
 */
export async function lockSendingMailbox(
  tx: Tx,
  workspaceId: string,
  mailboxId: string,
  now: Date,
): Promise<SendingMailboxRow | null> {
  await tx.$queryRaw`SELECT id FROM inbox_connections WHERE id = ${mailboxId}::uuid AND workspace_id = ${workspaceId}::uuid FOR UPDATE`;
  const row = await tx.inboxConnection.findFirst({
    where: { id: mailboxId, workspaceId },
    select: SELECT,
  });
  if (!row) return null;
  const { dailyLimit, rampUp, deletedAt, ...rest } = row;
  return {
    ...rest,
    dailyCap: effectiveDailyLimit(dailyLimit, parseRampUp(rampUp), now).limit,
    deleted: deletedAt !== null,
  };
}

/** The scheduler reserved a slot; the next one starts at `nextFreeSlotAt`. */
export async function reserveMailboxSlot(
  tx: Tx,
  workspaceId: string,
  mailboxId: string,
  nextFreeSlotAt: Date,
): Promise<void> {
  await tx.inboxConnection.updateMany({
    where: { id: mailboxId, workspaceId },
    data: { nextFreeSlotAt },
  });
}

export async function recordMailboxSent(
  tx: Tx,
  workspaceId: string,
  mailboxId: string,
  sentAt: Date,
): Promise<void> {
  await tx.inboxConnection.updateMany({
    where: {
      id: mailboxId,
      workspaceId,
      OR: [{ lastSentAt: null }, { lastSentAt: { lt: sentAt } }],
    },
    data: { lastSentAt: sentAt },
  });
}
