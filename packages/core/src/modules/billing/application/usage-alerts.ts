import { Injectable } from '@nestjs/common';
import { CONTACTS_WARN_PERCENT, type NotificationType, usageLevel } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { Notifier } from '../../notifications/index.js';
import {
  creditLevel,
  type EmailMeter,
  emailMeter,
  startOfUtcDay,
  usagePeriod,
} from '../domain/index.js';
import { EmailAllowance } from './email-allowance.js';
import { EntitlementService } from './entitlement.service.js';

const BATCH = 500;

/** Workspaces that can still use something: read-only and closed ones are not told about limits. */
const LIVE = ['TRIALING', 'ACTIVE', 'PAST_DUE'] as const;

type UsageNotice = Extract<NotificationType, `usage.${string}`>;

/**
 * Tells the Owner before a limit stops them (PRD §8.3, BIL-03 AC4, ADR-0070): credits at 80% and
 * at zero, emails at 80% and when campaigns stopped, contacts at 90%. Each notice is sent once per
 * period and limit, so a bigger plan or a new month starts fresh. Warnings only: nothing here
 * allows or refuses anything.
 */
@Injectable()
export class UsageAlerts {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementService,
    private readonly allowance: EmailAllowance,
    private readonly notifier: Notifier,
    @InjectPinoLogger(UsageAlerts.name) private readonly logger: PinoLogger,
  ) {}

  /** `billing.usage-alerts`, hourly. */
  async run(now: Date = new Date()): Promise<{ examined: number; credits: number; usage: number }> {
    const credits = await this.credits();
    let examined = 0;
    let usage = 0;
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const page = await this.page(after, now);
      for (const row of page) {
        try {
          usage += await this.usageOf(row, now);
        } catch (err) {
          // One workspace must not keep the others from being told; the next hour tries again.
          this.logger.error({ workspaceId: row.id, err }, 'billing.usage_alert_failed');
        }
      }
      examined += page.length;
      if (page.length < BATCH) return { examined, credits, usage };
      after = page.at(-1)!.id;
    }
  }

  /**
   * Called when a campaign was paused because the emails are used up (owner decision 2026-12-30:
   * in the app and by email, right away). Call it after commit; it never throws.
   */
  async emailsReached(workspaceId: string, now: Date = new Date()): Promise<void> {
    try {
      const [limits, usage, owner] = await Promise.all([
        this.entitlements.fresh(workspaceId),
        this.allowance.usage(createTenantClient(this.prisma, workspaceId), workspaceId, now),
        this.prisma.workspaceMember.findFirst({
          where: { workspaceId, roleKey: 'OWNER' },
          select: { userId: true },
        }),
      ]);
      const meter = emailMeter(
        { perMonth: limits.emailsPerMonth, total: limits.emailsTotal },
        usage,
        now,
      );
      if (owner && meter.limit !== null)
        await this.emailNotice(workspaceId, owner.userId, 'usage.emails_reached', meter);
    } catch (err) {
      // The hourly pass sends it later.
      this.logger.error({ workspaceId, err }, 'billing.usage_alert_failed');
    }
  }

  private async usageOf(row: UsageRow, now: Date): Promise<number> {
    const limits = await this.entitlements.get(row.id);
    let told = 0;

    const emails = emailMeter(
      { perMonth: limits.emailsPerMonth, total: limits.emailsTotal },
      { month: row.month, total: row.total },
      now,
    );
    if (row.stopped && usageLevel(emails) === 'full') {
      told += await this.emailNotice(row.id, row.owner_id, 'usage.emails_reached', emails);
    } else if (usageLevel(emails) === 'high') {
      const reached = await this.prisma.notification.count({
        where: { workspaceId: row.id, dedupeKey: `usage.emails_reached:${occurrence(emails)}` },
      });
      if (reached === 0) {
        told += await this.emailNotice(row.id, row.owner_id, 'usage.emails_low', emails);
      }
    }

    const contacts = { used: row.contacts, limit: limits.contactsStored };
    if (usageLevel(contacts, CONTACTS_WARN_PERCENT) !== 'ok') {
      told += await this.tell(row.id, row.owner_id, 'usage.contacts_high', {
        used: contacts.used,
        limit: contacts.limit!,
        period: usagePeriod(now),
      });
    }
    return told;
  }

  private emailNotice(
    workspaceId: string,
    ownerId: string,
    type: UsageNotice,
    meter: EmailMeter,
  ): Promise<number> {
    return this.tell(workspaceId, ownerId, type, { ...meter, limit: meter.limit! });
  }

  /** 1 when the notice is stored now or was before. */
  private async tell(
    workspaceId: string,
    ownerId: string,
    type: UsageNotice,
    refs: { used: number; limit: number; period: string },
  ): Promise<number> {
    const stored = await this.notifier.notify({
      workspaceId,
      type,
      userIds: [ownerId],
      refs,
      occurrence: occurrence(refs),
    });
    return stored ? 1 : 0;
  }

  private page(after: string, now: Date): Promise<UsageRow[]> {
    const period = usagePeriod(startOfUtcDay(now));
    return this.prisma.$queryRaw<UsageRow[]>`
      SELECT w.id, m.user_id AS owner_id, coalesce(e.month, 0)::int AS month,
        coalesce(e.total, 0)::int AS total, c.n AS contacts,
        EXISTS (
          SELECT 1 FROM campaigns p WHERE p.workspace_id = w.id AND p.deleted_at IS NULL
            AND p.status = 'PAUSED' AND p.paused_reason = 'EMAIL_LIMIT_REACHED') AS stopped
      FROM (
        SELECT id FROM workspaces
        WHERE id > ${after}::uuid AND deleted_at IS NULL
          AND status::text = ANY(${[...LIVE]})
        ORDER BY id LIMIT ${BATCH}
      ) w
      JOIN workspace_members m ON m.workspace_id = w.id AND m.role_key = 'OWNER'
      LEFT JOIN LATERAL (
        SELECT sum(l.quantity) AS total, sum(l.quantity) FILTER (WHERE l.period = ${period}) AS month
        FROM usage_ledger l
        WHERE l.workspace_id = w.id AND l.metric = 'EMAIL_SENT'
          AND l.status IN ('RESERVED', 'SETTLED')
      ) e ON true
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS n FROM contacts ct
        WHERE ct.workspace_id = w.id AND ct.deleted_at IS NULL
      ) c
      ORDER BY w.id`;
  }

  /** "Once" is per latest unexpired grant: new credits start a new period (ADR-0067). */
  private async credits(): Promise<number> {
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
        AND w.deleted_at IS NULL AND w.status::text = ANY(${[...LIVE]})
      JOIN workspace_members m ON m.workspace_id = w.id AND m.role_key = 'OWNER'
      WHERE b.granted > 0 AND (b.available < 1000 OR b.available * 5 <= b.granted)
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
          WHERE n.workspace_id = w.id
            AND n.dedupe_key = (CASE WHEN b.available < 1000 THEN 'credits.empty:'
              ELSE 'credits.low:' END) || b.grant_id::text)
      LIMIT ${BATCH}`;
    let told = 0;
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
      if (stored) told++;
    }
    return told;
  }
}

interface UsageRow {
  id: string;
  owner_id: string;
  month: number;
  total: number;
  contacts: number;
  /** A campaign is paused because the emails are used up. */
  stopped: boolean;
}

function occurrence(refs: { period: string; limit: number | null }): string {
  return `${refs.period}:${refs.limit}`;
}
