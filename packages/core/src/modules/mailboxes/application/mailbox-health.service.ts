import { Inject, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { MailboxCredentials } from '../../integrations/index.js';
import {
  BOUNCE_PAUSE,
  isAuthError,
  isOAuthMailProvider,
  type MailboxEvent,
} from '../domain/index.js';
import {
  type MailboxCheck,
  MAILBOX_PROVIDER,
  type MailboxProvider,
} from '../infrastructure/mailbox-provider.js';
import { MailboxStatusWriter, type StatusRow } from './mailbox-status.js';
import { DomainDnsChecker } from './domain-dns-checker.js';
import { MailboxTokens } from './mailbox-tokens.js';

export type HealthCheckOutcome = 'checked' | 'skipped';

const statusRowSelect = {
  id: true,
  workspaceId: true,
  ownerUserId: true,
  providerConnectionId: true,
  status: true,
  statusReason: true,
  health: true,
} as const;

/**
 * Mailbox health in the worker (PRD MBX-06, ADR-0053, ADR-0054; SMTP/IMAP and OAuth mailboxes), system context with explicit workspace
 * scoping: the daily login check, the 7-day bounce rate and the end of throttle pauses. Changes
 * go through the status machine; automatic ones email the mailbox owner and the workspace Owner.
 */
@Injectable()
export class MailboxHealthService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(MAILBOX_PROVIDER) private readonly provider: MailboxProvider,
    private readonly credentials: MailboxCredentials,
    private readonly status: MailboxStatusWriter,
    private readonly dns: DomainDnsChecker,
    private readonly tokens: MailboxTokens,
    @InjectPinoLogger(MailboxHealthService.name) private readonly logger: PinoLogger,
  ) {}

  /** `mailbox.health-check`: log in again, then look at the bounce rate. */
  async check(workspaceId: string, mailboxId: string): Promise<HealthCheckOutcome> {
    const row = await this.prisma.inboxConnection.findFirst({
      where: { id: mailboxId, workspaceId, deletedAt: null },
      select: { ...statusRowSelect, provider: true },
    });
    if (!row?.providerConnectionId) return 'skipped';
    if (row.status !== 'CONNECTED' && row.status !== 'ERROR') return 'skipped';
    const db = createTenantClient(this.prisma, workspaceId);
    let health: MailboxCheck;
    if (isOAuthMailProvider(row.provider)) {
      // Microsoft Graph or Gmail: a fresh token, the account and the inbox (ADR-0054).
      health = await this.tokens.check(db, row, { interactive: false, actorUserId: null });
    } else {
      const opened = await this.credentials.open(db, workspaceId, row.providerConnectionId);
      if (!opened) return 'skipped';
      health = await this.provider.verifyConnection({
        workspaceId,
        mailboxId,
        settings: {
          smtp: opened.config.smtp,
          imap: opened.config.imap,
          username: opened.config.username,
          password: opened.password,
        },
      });
    }
    const bounces = await this.bounces7d(workspaceId, mailboxId);
    const now = new Date().toISOString();
    // A provider asking us to slow down (429) is not a failed check: no status change.
    const loginEvent: MailboxEvent | null = health.ok
      ? { type: 'CHECK_OK' }
      : health.code === 'PROVIDER_BUSY'
        ? null
        : isAuthError(health.code)
          ? { type: 'AUTH_FAILED' }
          : { type: 'CONNECTION_FAILED' };

    const notify = await db.$transaction(async (tx) => {
      if (!isOAuthMailProvider(row.provider)) {
        // OAuth connections record their own health through the provider wrapper.
        await this.credentials.recordTest(
          tx,
          workspaceId,
          row.providerConnectionId!,
          health.ok ? null : health.code,
        );
      }
      const login = await this.status.apply(tx, row, loginEvent, {
        actorUserId: null,
        health: {
          checkedAt: now,
          lastErrorCode: health.ok ? null : health.code,
          sent7d: bounces.sent,
          hardBounces7d: bounces.hard,
        },
      });
      const after: StatusRow = login.transition
        ? {
            ...row,
            status: login.transition.status,
            statusReason: login.transition.statusReason,
            health: login.health,
          }
        : { ...row, health: login.health };
      const bounce = await this.status.apply(
        tx,
        after,
        { type: 'BOUNCES', sent: bounces.sent, hardBounces: bounces.hard },
        { actorUserId: null },
      );
      return [...new Set([...login.notify, ...bounce.notify])];
    });
    await this.status.notify(workspaceId, mailboxId, notify);
    this.logger.info(
      { workspaceId, mailboxId, ok: health.ok, code: health.ok ? null : health.code },
      'mailbox.health_checked',
    );
    return 'checked';
  }

  /** Throttle pauses end after 24 hours (07 §4.3); manual pauses never end on their own. */
  async resumeExpiredThrottles(limit: number): Promise<{ examined: number; acted: number }> {
    const rows = await this.prisma.inboxConnection.findMany({
      where: { deletedAt: null, status: 'PAUSED', statusReason: 'THROTTLED' },
      select: statusRowSelect,
      take: limit,
      orderBy: { updatedAt: 'asc' },
    });
    let acted = 0;
    const now = new Date();
    for (const row of rows) {
      const db = createTenantClient(this.prisma, row.workspaceId);
      const applied = await db.$transaction((tx) =>
        this.status.apply(tx, row, { type: 'THROTTLE_EXPIRED', now }, { actorUserId: null }),
      );
      if (applied.transition) acted += 1;
    }
    return { examined: rows.length, acted };
  }

  /** `domain.dns-check` in the worker. */
  async checkDomain(workspaceId: string, sendingDomainId: string): Promise<HealthCheckOutcome> {
    const db = createTenantClient(this.prisma, workspaceId);
    const outcome = await this.dns.check(db, workspaceId, sendingDomainId);
    return outcome ? 'checked' : 'skipped';
  }

  /**
   * Sends and hard bounces from this mailbox over 7 days (MBX-06 AC2). The send engine (P3.4)
   * writes SENT and BOUNCED events with `metadata.bounceType` HARD or SOFT; until then both are 0.
   */
  private async bounces7d(
    workspaceId: string,
    mailboxId: string,
  ): Promise<{ sent: number; hard: number }> {
    const since = new Date(Date.now() - BOUNCE_PAUSE.windowDays * 86_400_000);
    const where = { workspaceId, inboxConnectionId: mailboxId, occurredAt: { gte: since } };
    const [sent, bounced, soft] = await Promise.all([
      this.prisma.messageEvent.count({ where: { ...where, type: 'SENT' } }),
      this.prisma.messageEvent.count({ where: { ...where, type: 'BOUNCED' } }),
      this.prisma.messageEvent.count({
        where: { ...where, type: 'BOUNCED', metadata: { path: ['bounceType'], equals: 'SOFT' } },
      }),
    ]);
    return { sent, hard: bounced - soft };
  }
}
