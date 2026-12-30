// Campaign report, deliverability and usage (PRD ANA-02 to ANA-04, ADR-0068).
import { Injectable } from '@nestjs/common';
import {
  type CampaignReport,
  type Deliverability,
  INBOX_STATUSES,
  MAILBOX_STATUS_REASONS,
  METRIC_KEYS,
  RANGE_DAYS,
  type RangeKey,
  hardBounceRate,
  type Usage,
} from '@lga/contracts';
import { z } from 'zod';
import { DomainError } from '../../errors/domain-error.js';
import type { WorkspaceAccess } from '../../tenancy/workspace-access.service.js';
import { AccountQueries } from '../account/index.js';
import {
  addCounts,
  type DailyCounts,
  dayRanges,
  eachDay,
  EventStats,
  NO_COUNTS,
  NO_PEOPLE,
} from '../analytics/index.js';
import { PlanLimitPolicy } from '../billing/index.js';
import { AnalyticsCache } from './analytics-cache.js';
import { figures, toEventCounts, toKpis, toSeries } from './figures.js';
import { creditsByAction, sumDays } from './insights.queries.js';

const PAUSES = 100;

/** `mailbox.status_changed` audit metadata; anything unexpected is left out. */
const StatusChangeSchema = z.object({
  to: z.enum(INBOX_STATUSES),
  reason: z.enum(MAILBOX_STATUS_REASONS).nullable().catch(null),
  automatic: z.boolean().catch(false),
});

const bounceFigures = (c: DailyCounts) => ({
  sent: c.sent,
  hardBounced: c.hardBounced,
  softBounced: c.softBounced,
  rejected: c.rejected,
  failed: c.failed,
  hardBounceRate: hardBounceRate(c),
});

@Injectable()
export class ReportQueries {
  constructor(
    private readonly stats: EventStats,
    private readonly cache: AnalyticsCache,
    private readonly account: AccountQueries,
    private readonly limits: PlanLimitPolicy,
  ) {}

  /** ANA-02: one campaign overall, per day, per step and per mailbox. */
  async campaign(
    access: WorkspaceAccess,
    campaignId: string,
    range: RangeKey,
  ): Promise<CampaignReport> {
    // Read first and never cached: a foreign or deleted campaign is a 404 every time.
    const c = await access.db.campaign.findFirst({
      where: { id: campaignId, deletedAt: null },
      select: {
        id: true,
        name: true,
        status: true,
        steps: {
          orderBy: { stepOrder: 'asc' },
          select: { id: true, stepOrder: true, intent: true },
        },
        mailboxes: { select: { inboxConnectionId: true } },
      },
    });
    if (!c) throw new DomainError('NOT_FOUND', 'Campaign not found.');
    const numbers = await this.cache.remember(
      access.workspaceId,
      'campaign',
      { range, campaign: campaignId },
      async () => {
        const w = await this.stats.window(access.workspaceId);
        const { current, previous } = dayRanges(RANGE_DAYS[range], w.timezone, new Date());
        const scope = { campaignIds: [campaignId] };
        const [byDay, now, before, steps, stepPeople, mailboxes, mailboxPeople] = await Promise.all(
          [
            this.stats.counts(w, { from: previous.from, to: current.to }, 'day', scope),
            this.stats.people(w, current, 'all', scope),
            this.stats.people(w, previous, 'all', scope),
            this.stats.steps(w, current, scope.campaignIds),
            this.stats.people(w, current, 'step', scope),
            this.stats.counts(w, current, 'mailbox', scope),
            this.stats.people(w, current, 'mailbox', scope),
          ],
        );
        return {
          range,
          from: current.from,
          to: current.to,
          timezone: w.timezone,
          kpis: toKpis(
            {
              counts: toEventCounts(sumDays(byDay, current), now.get('all') ?? NO_PEOPLE),
              newLeads: 0,
            },
            {
              counts: toEventCounts(sumDays(byDay, previous), before.get('all') ?? NO_PEOPLE),
              newLeads: 0,
            },
            METRIC_KEYS.filter((k) => k !== 'newLeads'),
          ),
          series: toSeries(byDay, current),
          steps: Object.fromEntries(
            [...steps].map(([id, counts]) => [id, figures(counts, stepPeople.get(id))]),
          ),
          mailboxes: Object.fromEntries(
            [...mailboxes].map(([id, counts]) => [id, figures(counts, mailboxPeople.get(id))]),
          ),
        };
      },
    );
    const mailboxIds = [
      ...new Set([
        ...c.mailboxes.map((m) => m.inboxConnectionId),
        ...Object.keys(numbers.mailboxes),
      ]),
    ];
    // Disconnected mailboxes stay in the report: they sent some of these emails.
    const mailboxes = await access.db.inboxConnection.findMany({
      where: { id: { in: mailboxIds } },
      select: { id: true, emailAddress: true },
      orderBy: { emailAddress: 'asc' },
    });
    return {
      ...numbers,
      campaign: { id: c.id, name: c.name, status: c.status },
      steps: c.steps.map((s) => ({ ...s, ...(numbers.steps[s.id] ?? figures()) })),
      mailboxes: mailboxes.map((m) => ({ ...m, ...(numbers.mailboxes[m.id] ?? figures()) })),
    };
  }

  /** ANA-03: bounces per mailbox and sending domain, DNS records and when mailboxes stopped. */
  async deliverability(access: WorkspaceAccess, range: RangeKey): Promise<Deliverability> {
    return this.cache.remember(access.workspaceId, 'deliverability', { range }, async () => {
      const w = await this.stats.window(access.workspaceId);
      const { current } = dayRanges(RANGE_DAYS[range], w.timezone, new Date());
      const [byMailboxDay, mailboxes, domains, audit] = await Promise.all([
        this.stats.counts(w, current, 'mailboxDay'),
        access.db.inboxConnection.findMany({
          select: {
            id: true,
            emailAddress: true,
            status: true,
            statusReason: true,
            dailyLimit: true,
            sendingDomainId: true,
            deletedAt: true,
          },
          orderBy: { createdAt: 'asc' },
        }),
        access.db.sendingDomain.findMany({
          select: {
            id: true,
            domain: true,
            spfStatus: true,
            dkimStatus: true,
            dmarcStatus: true,
            mxStatus: true,
            lastCheckedAt: true,
          },
          orderBy: { domain: 'asc' },
        }),
        access.db.auditLog.findMany({
          where: {
            workspaceId: access.workspaceId,
            action: 'mailbox.status_changed',
            targetType: 'inbox_connection',
            createdAt: await this.stats.bounds(w, current),
            NOT: { metadata: { path: ['to'], equals: 'CONNECTED' } },
          },
          orderBy: { createdAt: 'desc' },
          take: PAUSES,
          select: { id: true, targetId: true, metadata: true, createdAt: true },
        }),
      ]);
      const days = eachDay(current.from, current.to);
      const of = (mailboxId: string, day: string) =>
        byMailboxDay.get(`${mailboxId}/${day}`) ?? NO_COUNTS;
      const totals = new Map(
        mailboxes.map((m) => [m.id, days.reduce((s, d) => addCounts(s, of(m.id, d)), NO_COUNTS)]),
      );
      const address = new Map(mailboxes.map((m) => [m.id, m.emailAddress]));
      return {
        range,
        from: current.from,
        to: current.to,
        timezone: w.timezone,
        series: days.map((date) => {
          const all = mailboxes.reduce((s, m) => addCounts(s, of(m.id, date)), NO_COUNTS);
          return { date, sent: all.sent, hardBounced: all.hardBounced };
        }),
        mailboxes: mailboxes
          .filter((m) => m.deletedAt === null)
          .map((m) => ({
            id: m.id,
            emailAddress: m.emailAddress,
            status: m.status,
            statusReason: StatusChangeSchema.shape.reason.parse(m.statusReason),
            dailyLimit: m.dailyLimit,
            ...bounceFigures(totals.get(m.id)!),
            series: days.map((date) => {
              const { sent, hardBounced } = of(m.id, date);
              return { date, sent, hardBounced };
            }),
          })),
        domains: domains.map((d) => {
          const own = mailboxes.filter((m) => m.sendingDomainId === d.id);
          return {
            id: d.id,
            domain: d.domain,
            mailboxes: own.filter((m) => m.deletedAt === null).length,
            spf: d.spfStatus,
            dkim: d.dkimStatus,
            dmarc: d.dmarcStatus,
            mx: d.mxStatus,
            lastCheckedAt: d.lastCheckedAt?.toISOString() ?? null,
            ...bounceFigures(own.reduce((s, m) => addCounts(s, totals.get(m.id)!), NO_COUNTS)),
          };
        }),
        pauses: audit.flatMap((a) => {
          const change = StatusChangeSchema.safeParse(a.metadata);
          const emailAddress = a.targetId ? address.get(a.targetId) : undefined;
          if (!change.success || !a.targetId || !emailAddress) return [];
          return [
            {
              id: a.id,
              at: a.createdAt.toISOString(),
              mailboxId: a.targetId,
              emailAddress,
              status: change.data.to,
              reason: change.data.reason,
              automatic: change.data.automatic,
            },
          ];
        }),
      };
    });
  }

  /** ANA-04: credits by type in the range, and use against the plan now. */
  async usage(access: WorkspaceAccess, range: RangeKey): Promise<Usage> {
    return this.cache.remember(access.workspaceId, 'usage', { range }, async () => {
      const w = await this.stats.window(access.workspaceId);
      const { current } = dayRanges(RANGE_DAYS[range], w.timezone, new Date());
      const [rows, billing, mailboxes, mailboxLimit] = await Promise.all([
        this.stats.credits(w, current),
        this.account.billing(access),
        access.db.inboxConnection.count({ where: { deletedAt: null } }),
        this.limits.limitFor(access.workspaceId, 'mailboxes'),
      ]);
      const credits = (list: typeof rows) => list.reduce((s, r) => s + r.millicredits, 0) / 1000;
      return {
        range,
        from: current.from,
        to: current.to,
        timezone: w.timezone,
        credits: {
          used: credits(rows),
          remaining: billing.usage.credits.remaining,
          byAction: creditsByAction(rows),
          series: eachDay(current.from, current.to).map((date) => ({
            date,
            value: credits(rows.filter((r) => r.day === date)),
          })),
        },
        limits: {
          emails: billing.usage.emails,
          mailboxes: { used: mailboxes, limit: mailboxLimit },
          seats: billing.usage.seats,
        },
      };
    });
  }
}
