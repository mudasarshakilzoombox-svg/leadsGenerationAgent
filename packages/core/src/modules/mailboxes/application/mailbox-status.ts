import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { Notifier } from '../../notifications/index.js';
import { mailboxStatusAfter, type MailboxEvent, type MailboxTransition } from '../domain/index.js';
import { parseHealth, stateOf, type StoredHealth } from './mailbox-mapper.js';

type Client = Pick<TenantTx, 'inboxConnection' | 'auditLog' | 'workspaceMember'>;

export interface StatusRow {
  id: string;
  workspaceId: string;
  ownerUserId: string | null;
  status: 'CONNECTED' | 'PAUSED' | 'ERROR' | 'DISCONNECTED';
  statusReason: string | null;
  health: unknown;
}

export interface AppliedTransition {
  transition: MailboxTransition | null;
  health: StoredHealth;
  /** Users to email after commit (`mailbox.attention`), deduplicated. */
  notify: string[];
}

/**
 * Applies the mailbox status machine to a row (ADR-0053): writes status, reason and health,
 * audits the change and lists who to email. The caller emails after its transaction commits.
 * The update is guarded by the status it read, so a concurrent change wins cleanly.
 */
@Injectable()
export class MailboxStatusWriter {
  constructor(
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
    private readonly notifier: Notifier,
  ) {}

  async apply(
    db: Client,
    row: StatusRow,
    /** null: no status change, only the health fields (e.g. the provider asked us to slow down). */
    event: MailboxEvent | null,
    opts: {
      actorUserId: string | null;
      meta?: RequestMeta;
      /** Extra health fields to store with the change (check time, last error, counters). */
      health?: Partial<StoredHealth>;
    },
  ): Promise<AppliedTransition> {
    const transition = event ? mailboxStatusAfter(stateOf(row), event) : null;
    const health: StoredHealth = { ...parseHealth(row.health), ...opts.health };
    if (transition) health.pausedUntil = transition.pausedUntil?.toISOString() ?? null;
    if (!transition && !opts.health) return { transition: null, health, notify: [] };

    const updated = await db.inboxConnection.updateMany({
      where: { id: row.id, workspaceId: row.workspaceId, status: row.status, deletedAt: null },
      data: {
        ...(transition ? { status: transition.status, statusReason: transition.statusReason } : {}),
        health: health as unknown as Prisma.InputJsonValue,
      },
    });
    if (updated.count === 0 || !transition) return { transition: null, health, notify: [] };

    await this.audit.record(
      {
        action: 'mailbox.status_changed',
        workspaceId: row.workspaceId,
        actorUserId: opts.actorUserId,
        targetType: 'inbox_connection',
        targetId: row.id,
        metadata: {
          from: row.status,
          to: transition.status,
          reason: transition.statusReason,
          automatic: opts.actorUserId === null,
        },
      },
      opts.meta ?? {},
      db,
    );
    if (!transition.notify) return { transition, health, notify: [] };
    const owner = await db.workspaceMember.findFirst({
      where: { workspaceId: row.workspaceId, roleKey: 'OWNER' },
      select: { userId: true },
    });
    const notify = [...new Set([row.ownerUserId, owner?.userId].filter((u): u is string => !!u))];
    return { transition, health, notify };
  }

  /** Tells the users to notify (`mailbox.attention`, ids only). Call after commit. */
  async notify(
    workspaceId: string,
    mailboxId: string,
    userIds: string[],
    requestId?: string,
  ): Promise<void> {
    if (userIds.length === 0) return;
    const mailbox = await this.prisma.inboxConnection.findFirst({
      where: { id: mailboxId, workspaceId },
      select: { statusReason: true },
    });
    await this.notifier.notify({
      workspaceId,
      type: 'mailbox.attention',
      userIds,
      refs: { mailboxId, ...(mailbox?.statusReason ? { code: mailbox.statusReason } : {}) },
      requestId,
    });
  }
}
