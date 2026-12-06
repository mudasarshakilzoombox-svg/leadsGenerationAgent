import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { MailboxJobs } from '../infrastructure/mailbox-jobs.js';
import { MailboxHealthService } from './mailbox-health.service.js';

// Daily mailbox upkeep through the 5-minute reconciler sweep (06 §9, ADR-0053): each mailbox and
// each sending domain is checked again 24 hours after its last check, which spreads the work
// over the day instead of a 04:00 burst. Jobs are deduplicated per item and day.

const PER_SWEEP = 100;
const DAY_MS = 86_400_000;

const today = () => new Date().toISOString().slice(0, 10);

/** `mailbox-health-due`: a `mailbox.health-check` for mailboxes last checked over 24 h ago. */
@Injectable()
export class MailboxHealthDueReconciler implements Reconciler {
  readonly key = 'mailbox-health-due';
  readonly description = 'Queue the daily login and bounce check of connected mailboxes';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: MailboxJobs,
  ) {}

  async run(): Promise<ReconcileResult> {
    const before = new Date(Date.now() - DAY_MS).toISOString();
    const rows = await this.prisma.$queryRaw<Array<{ id: string; workspace_id: string }>>`
      SELECT m.id, m.workspace_id
        FROM inbox_connections m
        JOIN workspaces w ON w.id = m.workspace_id AND w.deleted_at IS NULL
       WHERE m.deleted_at IS NULL
         AND m.provider = 'SMTP_IMAP'
         AND m.status IN ('CONNECTED', 'ERROR')
         AND coalesce(m.health->>'checkedAt', '') < ${before}
       ORDER BY coalesce(m.health->>'checkedAt', '')
       LIMIT ${PER_SWEEP}`;
    const day = today();
    let acted = 0;
    for (const row of rows) {
      const ref = { workspaceId: row.workspace_id, actorUserId: null, requestId: 'reconciler' };
      if (await this.jobs.enqueueHealthCheck(ref, row.id, day)) acted += 1;
    }
    return { examined: rows.length, acted };
  }
}

/** `sending-domain-dns-due`: a `domain.dns-check` for domains in use, daily (MBX-04 AC2). */
@Injectable()
export class SendingDomainDnsDueReconciler implements Reconciler {
  readonly key = 'sending-domain-dns-due';
  readonly description = 'Queue the daily DNS check of sending domains with a mailbox';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: MailboxJobs,
  ) {}

  async run(): Promise<ReconcileResult> {
    const before = new Date(Date.now() - DAY_MS);
    const rows = await this.prisma.$queryRaw<Array<{ id: string; workspace_id: string }>>`
      SELECT d.id, d.workspace_id
        FROM sending_domains d
        JOIN workspaces w ON w.id = d.workspace_id AND w.deleted_at IS NULL
       WHERE (d.last_checked_at IS NULL OR d.last_checked_at < ${before})
         AND EXISTS (SELECT 1 FROM inbox_connections m
                      WHERE m.workspace_id = d.workspace_id
                        AND m.sending_domain_id = d.id
                        AND m.deleted_at IS NULL)
       ORDER BY d.last_checked_at NULLS FIRST
       LIMIT ${PER_SWEEP}`;
    const day = today();
    let acted = 0;
    for (const row of rows) {
      const ref = { workspaceId: row.workspace_id, actorUserId: null, requestId: 'reconciler' };
      if (await this.jobs.enqueueDnsCheck(ref, row.id, day)) acted += 1;
    }
    return { examined: rows.length, acted };
  }
}

/** `mailbox-throttle-resume`: throttle pauses whose 24 hours are over resume (07 §4.3). */
@Injectable()
export class MailboxThrottleResumeReconciler implements Reconciler {
  readonly key = 'mailbox-throttle-resume';
  readonly description = 'Resume mailboxes whose 24-hour throttle pause has ended';

  constructor(private readonly health: MailboxHealthService) {}

  run(): Promise<ReconcileResult> {
    return this.health.resumeExpiredThrottles(PER_SWEEP);
  }
}
