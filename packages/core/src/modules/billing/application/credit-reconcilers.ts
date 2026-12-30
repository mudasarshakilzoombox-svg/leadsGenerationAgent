import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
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
