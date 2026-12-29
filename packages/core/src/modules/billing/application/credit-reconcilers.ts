import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { Notifier } from '../../notifications/index.js';
import { creditLevel } from '../domain/thresholds.js';
import { CreditsService } from './credits.service.js';

/** Reservations held longer than this are released (ADR-0018). */
export const STALE_RESERVATION_MS = 60 * 60 * 1000;
const BATCH = 500;

/**
 * A crash between reserve and settle leaves credits held. Releases CREDITS reservations that
 * have not moved for an hour (reason RECONCILER_TIMEOUT). A late settle of such a row is a
 * no-op, so the customer is never charged after the fact. System context; ids only in logs.
 */
@Injectable()
export class CreditReservationsStaleReconciler implements Reconciler {
  readonly key = 'credit-reservations-stale';
  readonly description = 'Release credit reservations held for more than an hour';

  constructor(
    private readonly prisma: PrismaService,
    private readonly credits: CreditsService,
  ) {}

  async run(): Promise<ReconcileResult> {
    const cutoff = new Date(Date.now() - STALE_RESERVATION_MS);
    const rows = await this.prisma.usageLedger.findMany({
      where: {
        status: 'RESERVED',
        metric: 'CREDITS',
        createdAt: { lt: cutoff },
        updatedAt: { lt: cutoff },
      },
      select: { id: true, workspaceId: true },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
    });
    for (const row of rows)
      await this.credits.release(row.workspaceId, row.id, 'RECONCILER_TIMEOUT');
    return { examined: rows.length, acted: rows.length };
  }
}

/**
 * Trial grants are created with the workspace. This backfills workspaces that started their
 * trial before the ledger existed (or any that missed it): one TRIAL grant, until trial end.
 */
@Injectable()
export class CreditTrialGrantMissingReconciler implements Reconciler {
  readonly key = 'credit-trial-grant-missing';
  readonly description = 'Give trialing workspaces without a trial grant their trial credits';

  constructor(
    private readonly prisma: PrismaService,
    private readonly credits: CreditsService,
    @InjectPinoLogger(CreditTrialGrantMissingReconciler.name)
    private readonly logger: PinoLogger,
  ) {}

  async run(): Promise<ReconcileResult> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; trial_ends_at: Date }>>`
      SELECT w.id, w.trial_ends_at FROM workspaces w
      WHERE w.status = 'TRIALING' AND w.trial_ends_at > now()
        AND NOT EXISTS (
          SELECT 1 FROM credit_grants g WHERE g.workspace_id = w.id AND g.source = 'TRIAL')
      ORDER BY w.created_at LIMIT ${BATCH}`;
    let acted = 0;
    for (const row of rows) {
      try {
        await this.prisma.$transaction((tx) =>
          this.credits.grantTrial(tx, row.id, row.trial_ends_at),
        );
        acted += 1;
      } catch (error) {
        // A concurrent grant wins through the one-trial-per-workspace unique index.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
          continue;
        this.logger.error({ workspaceId: row.id, err: error }, 'credits.trial_grant_failed');
      }
    }
    return { examined: rows.length, acted };
  }
}

/**
 * Tells the Owner once when 80% of the credits are used and once when none are left (BIL-03 AC4,
 * NOT-01 AC1, ADR-0067). "Once" is per latest unexpired grant: new credits start a new period.
 * Emails for these come with Phase 5 billing.
 */
@Injectable()
export class CreditNoticesReconciler implements Reconciler {
  readonly key = 'credit-notices';
  readonly description = 'Notify Owners whose credits run low or are used up';

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifier: Notifier,
  ) {}

  async run(): Promise<ReconcileResult> {
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; grant_id: string; owner_id: string; granted: bigint; available: bigint }>
    >`
      WITH balance AS (
        SELECT g.workspace_id,
          sum(g.granted_millicredits)::bigint AS granted,
          greatest(sum(g.remaining_millicredits)::bigint - coalesce((
            SELECT sum(l.quantity) FROM usage_ledger l
            WHERE l.workspace_id = g.workspace_id AND l.metric = 'CREDITS' AND l.status = 'RESERVED'
          ), 0)::bigint, 0) AS available,
          (array_agg(g.id ORDER BY g.created_at DESC, g.id DESC))[1] AS grant_id
        FROM credit_grants g WHERE g.expires_at > now() GROUP BY g.workspace_id
      )
      SELECT w.id, b.grant_id, m.user_id AS owner_id, b.granted, b.available
      FROM balance b
      JOIN workspaces w ON w.id = b.workspace_id
        AND w.deleted_at IS NULL AND w.status NOT IN ('CLOSED', 'PENDING_DELETION')
      JOIN workspace_members m ON m.workspace_id = w.id AND m.role_key = 'OWNER'
      WHERE b.granted > 0 AND (b.available < 1000 OR b.available * 5 <= b.granted)
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
          WHERE n.workspace_id = w.id
            AND n.dedupe_key = (CASE WHEN b.available < 1000 THEN 'credits.empty:'
              ELSE 'credits.low:' END) || b.grant_id::text)
      LIMIT ${BATCH}`;
    let acted = 0;
    for (const row of rows) {
      const { level } = creditLevel({
        availableMillicredits: row.available,
        grantedMillicredits: row.granted,
      });
      if (level === 'ok') continue;
      const stored = await this.notifier.notify({
        workspaceId: row.id,
        type: level === 'empty' ? 'credits.empty' : 'credits.low',
        userIds: [row.owner_id],
        occurrence: row.grant_id,
      });
      if (stored) acted++;
    }
    return { examined: rows.length, acted };
  }
}
