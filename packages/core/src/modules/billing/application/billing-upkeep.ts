import { Inject, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { AuditService } from '../../audit/index.js';
import { READ_ONLY_NOTICE_DAYS, readOnlyNoticeDay, RENEWAL_OVERLAP_MS } from '../domain/index.js';
import { BillingLifecycle } from './billing-lifecycle.js';
import { BillingNotices } from './billing-notices.js';
import {
  BILLING_TX_OPTIONS,
  lockBilling,
  WORKSPACE_BILLING_STORE,
  type WorkspaceBillingStore,
} from './billing-ports.js';
import { Payments } from './payments.js';
import { SubscriptionSync } from './subscription-sync.js';

const DAY = 86_400_000;
const BATCH = 500;
/** A notice more than this late (a long outage) is not sent any more. */
const NOTICE_WINDOW_MS = 3 * DAY;

/**
 * The clock side of billing (ADR-0069): trials that end, notices, monthly credits of yearly
 * plans, and the comparison with the payment provider. Each run can be repeated safely; one
 * workspace that fails never stops the others.
 */
@Injectable()
export class BillingUpkeep {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: Payments,
    private readonly sync: SubscriptionSync,
    private readonly lifecycle: BillingLifecycle,
    private readonly notices: BillingNotices,
    private readonly audit: AuditService,
    @Inject(WORKSPACE_BILLING_STORE) private readonly workspaces: WorkspaceBillingStore,
    @InjectPinoLogger(BillingUpkeep.name) private readonly logger: PinoLogger,
  ) {}

  /** `billing.trial-expiry`, hourly. */
  async trialExpiry(now: Date = new Date()): Promise<{ ended: number }> {
    const due = await this.prisma.workspace.findMany({
      where: { status: 'TRIALING', trialEndsAt: { lte: now }, deletedAt: null },
      orderBy: { trialEndsAt: 'asc' },
      take: BATCH,
      select: { id: true, trialEndsAt: true },
    });
    let ended = 0;
    await this.each(due, async ({ id, trialEndsAt }) => {
      ended += await this.prisma.$transaction(async (tx) => {
        await lockBilling(tx, id);
        const ws = await this.workspaces.lock(tx, id);
        // Paid in the meantime.
        if (ws?.status !== 'TRIALING') return 0;
        await this.workspaces.write(tx, id, {
          ...ws,
          status: 'READ_ONLY',
          readOnlySince: trialEndsAt,
          readOnlyReason: 'TRIAL_ENDED',
        });
        await this.audit.record(
          {
            action: 'billing.trial_ended',
            workspaceId: id,
            targetType: 'workspace',
            targetId: id,
          },
          {},
          tx,
        );
        return 1;
      }, BILLING_TX_OPTIONS);
    });
    await this.sendNotices(now);
    return { ended };
  }

  /** Read-only and unpaid notices that are due. Each is stored once, so this can run any time. */
  private async sendNotices(now: Date): Promise<void> {
    for (const [reason, days] of Object.entries(READ_ONLY_NOTICE_DAYS) as Array<
      [keyof typeof READ_ONLY_NOTICE_DAYS, readonly number[]]
    >) {
      const rows = await this.prisma.workspace.findMany({
        where: {
          status: 'READ_ONLY',
          readOnlyReason: reason,
          deletedAt: null,
          OR: days.map((d) => ({
            readOnlySince: {
              lte: new Date(now.getTime() - d * DAY),
              gt: new Date(now.getTime() - d * DAY - NOTICE_WINDOW_MS),
            },
          })),
        },
        select: { id: true, readOnlySince: true },
      });
      await this.each(rows, async (ws) => {
        const day = readOnlyNoticeDay(reason, ws.readOnlySince!, now);
        if (day !== null) await this.notices.readOnly(ws.id, reason, ws.readOnlySince!, day);
      });
    }
    const unpaid = await this.prisma.subscription.findMany({
      where: {
        workspace: { status: 'PAST_DUE', deletedAt: null },
        gracePeriodEndsAt: { gt: new Date(now.getTime() - NOTICE_WINDOW_MS) },
      },
      select: { workspaceId: true, gracePeriodEndsAt: true },
    });
    await this.each(unpaid, async (s) => {
      const end = s.gracePeriodEndsAt!;
      if (end <= now) await this.notices.sendingPaused(s.workspaceId, end);
      else await this.notices.paymentFailed(s.workspaceId, end);
    });
  }

  /**
   * `billing.period-rollover`, hourly: paid plans without credits for the running month (the
   * later months of a yearly plan, or a missed webhook), and payments nobody confirmed yet.
   */
  async periodRollover(now: Date = new Date()): Promise<{ synced: number }> {
    if (!this.payments.available) return { synced: 0 };
    const rows = await this.prisma.$queryRaw<Array<{ workspace_id: string; external: string }>>`
      SELECT s.workspace_id, s.external_subscription_id AS external
      FROM subscriptions s JOIN workspaces w ON w.id = s.workspace_id
      WHERE s.provider = 'STRIPE' AND s.status = 'ACTIVE' AND w.deleted_at IS NULL
        AND s.external_subscription_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM credit_grants g
          WHERE g.workspace_id = s.workspace_id AND g.source = 'PLAN'
            AND g.expires_at > ${new Date(now.getTime() + RENEWAL_OVERLAP_MS)})
      ORDER BY s.last_synced_at NULLS FIRST LIMIT ${BATCH}`;
    let synced = 0;
    await this.each(
      rows.map((r) => ({ id: r.workspace_id, external: r.external })),
      async (r) => {
        await this.sync.subscription(r.id, r.external, now);
        synced++;
      },
    );
    const open = await this.prisma.billingCheckout.findMany({
      where: {
        status: { in: ['OPEN', 'PROCESSING'] },
        createdAt: {
          lt: new Date(now.getTime() - 10 * 60_000),
          gt: new Date(now.getTime() - 30 * DAY),
        },
      },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
    });
    await this.each(open, async (row) => {
      if (row.externalSessionId) await this.sync.checkout(row, now);
      else {
        // The page was never created (a crash in between).
        await this.prisma.billingCheckout.updateMany({
          where: { id: row.id, status: 'OPEN' },
          data: { status: 'EXPIRED' },
        });
      }
    });
    return { synced };
  }

  /** `billing.reconcile`, nightly: compares every plan with the provider and repairs drift. */
  async reconcile(now: Date = new Date()): Promise<{ checked: number; repaired: number }> {
    const result = { checked: 0, repaired: 0 };
    if (!this.payments.available) return result;
    const select = {
      id: true,
      workspaceId: true,
      externalSubscriptionId: true,
      status: true,
      planKey: true,
      extraSeats: true,
      extraMailboxes: true,
      stoppedForDeletion: true,
      cancelAt: true,
      workspace: { select: { status: true } },
    } as const;
    for (let after: string | undefined; ;) {
      const rows = await this.prisma.subscription.findMany({
        where: {
          provider: 'STRIPE',
          externalSubscriptionId: { not: null },
          status: { not: 'CANCELED' },
          ...(after ? { id: { gt: after } } : {}),
        },
        orderBy: { id: 'asc' },
        take: 100,
        select,
      });
      await this.each(rows, async (row) => {
        result.checked++;
        await this.sync.subscription(row.workspaceId, row.externalSubscriptionId!, now);
        // A hook that failed when the deletion was asked for or undone.
        if (row.workspace.status === 'PENDING_DELETION') {
          if (!row.cancelAt) await this.lifecycle.onDeletionRequested(row.workspaceId);
        } else if (row.stoppedForDeletion) await this.lifecycle.onRestored(row.workspaceId);
        const now_ = await this.prisma.subscription.findUnique({ where: { id: row.id }, select });
        const key = (s: typeof row | null) =>
          s && [s.status, s.planKey, s.extraSeats, s.extraMailboxes].join();
        if (key(now_) !== key(row)) {
          result.repaired++;
          this.logger.error(
            { workspaceId: row.workspaceId, from: row.status, to: now_?.status },
            'billing.drift_repaired',
          );
        }
      });
      if (rows.length < 100) return result;
      after = rows.at(-1)!.id;
    }
  }

  private async each<T extends object>(rows: T[], work: (row: T) => Promise<void>): Promise<void> {
    for (const row of rows) {
      try {
        await work(row);
      } catch (error) {
        const ids = row as { id?: string; workspaceId?: string };
        this.logger.error(
          { err: error, workspaceId: ids.workspaceId ?? ids.id },
          'billing.upkeep_failed',
        );
      }
    }
  }
}
