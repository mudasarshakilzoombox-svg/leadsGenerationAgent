import {
  type Mailbox,
  type MailboxErrorCode,
  MAILBOX_ERROR_CODES,
  MAILBOX_STATUS_REASONS,
  type MailboxHealth,
  type MailboxStatusReason,
} from '@lga/contracts';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { MailboxServerConfig } from '../../integrations/index.js';
import {
  addressDomain,
  bounceRate,
  effectiveDailyLimit,
  type MailboxState,
  parseRampUp,
} from '../domain/index.js';

/** Never the credentials: those stay in provider_connections (ADR-0053). */
export const mailboxSelect = {
  id: true,
  workspaceId: true,
  ownerUserId: true,
  providerConnectionId: true,
  sendingDomainId: true,
  provider: true,
  emailAddress: true,
  displayName: true,
  signatureText: true,
  status: true,
  statusReason: true,
  dailyLimit: true,
  minIntervalSeconds: true,
  rampUp: true,
  lastSyncedAt: true,
  syncErrorCode: true,
  health: true,
  createdAt: true,
  owner: { select: { id: true, name: true } },
  sendingDomain: { select: { domain: true } },
} satisfies Prisma.InboxConnectionSelect;

export type MailboxRow = Prisma.InboxConnectionGetPayload<{ select: typeof mailboxSelect }>;

/** `inbox_connections.health` (DATABASE_DESIGN §5.4). */
export interface StoredHealth {
  checkedAt: string | null;
  lastErrorCode: MailboxErrorCode | null;
  sent7d: number;
  hardBounces7d: number;
  pausedUntil: string | null;
}

export function parseHealth(value: unknown): StoredHealth {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === 'string' ? x : null);
  const int = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  const code = str(v.lastErrorCode);
  return {
    checkedAt: str(v.checkedAt),
    lastErrorCode:
      code && (MAILBOX_ERROR_CODES as readonly string[]).includes(code)
        ? (code as MailboxErrorCode)
        : null,
    sent7d: int(v.sent7d),
    hardBounces7d: int(v.hardBounces7d),
    pausedUntil: str(v.pausedUntil),
  };
}

export function reasonOf(value: string | null): MailboxStatusReason | null {
  return value && (MAILBOX_STATUS_REASONS as readonly string[]).includes(value)
    ? (value as MailboxStatusReason)
    : null;
}

export function stateOf(row: {
  status: MailboxRow['status'];
  statusReason: string | null;
  health: unknown;
}): MailboxState {
  const pausedUntil = parseHealth(row.health).pausedUntil;
  return {
    status: row.status,
    statusReason: reasonOf(row.statusReason),
    pausedUntil: pausedUntil ? new Date(pausedUntil) : null,
  };
}

export function toHealth(stored: StoredHealth): MailboxHealth {
  return {
    checkedAt: stored.checkedAt,
    lastErrorCode: stored.lastErrorCode,
    sent7d: stored.sent7d,
    hardBounces7d: stored.hardBounces7d,
    bounceRate7d: bounceRate(stored.sent7d, stored.hardBounces7d),
    pausedUntil: stored.pausedUntil,
  };
}

export function toMailbox(
  row: MailboxRow,
  config: MailboxServerConfig | null,
  canManage: boolean,
  now: Date,
): Mailbox {
  const ramp = effectiveDailyLimit(row.dailyLimit, parseRampUp(row.rampUp), now);
  return {
    id: row.id,
    provider: row.provider,
    preset: config?.preset ?? null,
    emailAddress: row.emailAddress,
    displayName: row.displayName,
    signatureText: row.signatureText,
    status: row.status,
    statusReason: reasonOf(row.statusReason),
    dailyLimit: row.dailyLimit,
    effectiveDailyLimit: ramp.limit,
    rampingUp: ramp.rampingUp,
    minIntervalSeconds: row.minIntervalSeconds,
    // Sending arrives in P3.4; until then nothing is sent.
    sentToday: 0,
    health: toHealth(parseHealth(row.health)),
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
    syncErrorCode: row.syncErrorCode,
    smtp: config?.smtp ?? null,
    imap: config?.imap ?? null,
    username: config?.username ?? null,
    owner: row.owner ? { id: row.owner.id, name: row.owner.name } : null,
    sendingDomainId: row.sendingDomainId,
    domain: row.sendingDomain?.domain ?? addressDomain(row.emailAddress),
    canManage,
    createdAt: row.createdAt.toISOString(),
  };
}
