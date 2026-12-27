import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { VerificationJobs } from '../infrastructure/verification-jobs.js';
import { VerificationService } from './verification.service.js';

const MINUTE_MS = 60 * 1000;
/** Workspaces handled per sweep (the rest wait 5 minutes). */
const WORKSPACES_PER_SWEEP = 50;
/** A request still pending after this long has lost its job: enqueue again. */
const STALE_AFTER_MS = 30 * MINUTE_MS;
/** A request pending this long is given up (contacts stay as they are). */
const GIVE_UP_AFTER_MS = 6 * 60 * MINUTE_MS;
/** `email_verifications` rows are kept 12 months (DATABASE_DESIGN §7). */
const RETENTION_MS = 365 * 24 * 60 * MINUTE_MS;
const DELETE_BATCH = 1_000;

/**
 * `verification-auto` (06 §9, ENR-02 AC1): contacts still UNVERIFIED 30 minutes after they were
 * added, in workspaces with auto-verify on, are queued, up to what each balance can pay for. A
 * backstop for the discovery, import and new-email events.
 */
@Injectable()
export class VerificationAutoReconciler implements Reconciler {
  readonly key = 'verification-auto';
  readonly description = 'Queue unverified contacts for automatic verification';

  constructor(
    private readonly prisma: PrismaService,
    private readonly verification: VerificationService,
  ) {}

  async run(): Promise<ReconcileResult> {
    const olderThan = new Date(Date.now() - STALE_AFTER_MS);
    const rows = await this.prisma.$queryRaw<Array<{ workspace_id: string }>>`
      SELECT DISTINCT c.workspace_id
      FROM contacts c
      JOIN workspaces w ON w.id = c.workspace_id AND w.deleted_at IS NULL
      WHERE c.email_status = 'UNVERIFIED' AND c.email IS NOT NULL AND c.deleted_at IS NULL
        AND c.status = 'ACTIVE' AND c.verification_requested_at IS NULL
        AND c.created_at < ${olderThan}
        AND COALESCE((w.settings ->> 'autoVerify')::boolean, true)
      LIMIT ${WORKSPACES_PER_SWEEP}`;
    let acted = 0;
    for (const row of rows) {
      acted += await this.verification.autoSweep(row.workspace_id, null, { olderThan });
    }
    return { examined: rows.length, acted };
  }
}

/**
 * `verification-requests-stale` (ADR-0050): a pending marker older than 30 minutes means its job
 * was lost (Valkey restart, enqueue failure): enqueue a new job for the workspace. After 6 hours
 * the request is given up and the markers cleared.
 */
@Injectable()
export class VerificationRequestsStaleReconciler implements Reconciler {
  readonly key = 'verification-requests-stale';
  readonly description = 'Re-enqueue or give up verification requests that stopped moving';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: VerificationJobs,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    const cleared = await this.prisma.contact.updateMany({
      where: { verificationRequestedAt: { lt: new Date(now - GIVE_UP_AFTER_MS) } },
      data: { verificationRequestedAt: null },
    });
    const stale = await this.prisma.contact.findMany({
      where: { verificationRequestedAt: { lt: new Date(now - STALE_AFTER_MS) } },
      select: { workspaceId: true },
      distinct: ['workspaceId'],
      take: WORKSPACES_PER_SWEEP,
    });
    let acted = cleared.count;
    for (const { workspaceId } of stale) {
      if (await this.jobs.enqueue({ workspaceId, actorUserId: null, requestId: 'reconciler' })) {
        acted += 1;
      }
    }
    return { examined: stale.length + cleared.count, acted };
  }
}

/** `email-verifications-retention` (DATABASE_DESIGN §7): checks older than 12 months go. */
@Injectable()
export class EmailVerificationsRetentionReconciler implements Reconciler {
  readonly key = 'email-verifications-retention';
  readonly description = 'Delete email verification checks older than 12 months';

  constructor(private readonly prisma: PrismaService) {}

  async run(): Promise<ReconcileResult> {
    const cutoff = new Date(Date.now() - RETENTION_MS);
    const old = await this.prisma.emailVerification.findMany({
      where: { checkedAt: { lt: cutoff } },
      select: { id: true },
      take: DELETE_BATCH,
    });
    if (old.length === 0) return { examined: 0, acted: 0 };
    const { count } = await this.prisma.emailVerification.deleteMany({
      where: { id: { in: old.map((r) => r.id) } },
    });
    return { examined: old.length, acted: count };
  }
}
